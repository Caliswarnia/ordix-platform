// Billing for agencies through Stripe (022): a monthly subscription priced per active client.
//
//   STRIPE_SECRET_KEY    a restricted key (Customers, Checkout Sessions, Customer portal, Subscriptions: write; Prices: read)
//   STRIPE_WEBHOOK_SECRET  the signing secret of the endpoint https://<app>/stripe/webhook
//   STRIPE_PRICE_ID      the per-client monthly price (price_…)
//
// Without these, billing is off and every agency works as before. Card details never reach Ordix: the owner pays in
// Stripe Checkout and manages the card, invoices and cancellation in Stripe's customer portal. Stripe tells Ordix
// what changed through signed webhooks; each event is handled once, and older events never overwrite newer ones.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import { BRAND } from './brand.ts';

type Member = SignedIn & { workspace: Workspace };
export interface StripeConfig { secretKey: string; webhookSecret: string; priceId: string }
export type BillingFetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) =>
  Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

const API = 'https://api.stripe.com/v1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const LAPSED_MESSAGE = 'Your agency’s ' + BRAND + ' subscription has lapsed, so ' + BRAND + ' is read-only for now (nothing is deleted). The agency owner can renew it under Billing.';

/** Stripe's form encoding: { a: { b: 1 }, c: [ { d: 2 } ] } -> a[b]=1&c[0][d]=2 */
export function form(o: Record<string, unknown>, prefix = ''): string {
  const out: string[] = [];
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') { const s = form(v as Record<string, unknown>, key); if (s) out.push(s); }
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out.join('&');
}

/** Checks a Stripe-Signature header (t=…,v1=…) against the raw body; 5 minutes of clock tolerance. */
export function verifySignature(raw: string, header: string, secret: string, nowSec = Math.floor(Date.now() / 1000)): boolean {
  const parts = header.split(',').map(p => p.trim().split('='));
  const t = Number(parts.find(p => p[0] === 't')?.[1]);
  if (!Number.isFinite(t) || Math.abs(nowSec - t) > 300) return false;
  const want = createHmac('sha256', secret).update(`${t}.${raw}`).digest();
  return parts.filter(p => p[0] === 'v1' && /^[0-9a-f]{64}$/.test(p[1] ?? '')).some(p => timingSafeEqual(Buffer.from(p[1], 'hex'), want));
}

export function createBilling(o: { db: DbConfig; stripe?: StripeConfig; fetchFn?: BillingFetch; publicUrl: string; now?: () => number }) {
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const tx = <T>(actor: string, sql: string, vars: Record<string, string> = {}) =>
    q<T>(`BEGIN; SELECT set_config('app.actor', :'__actor', true) \\g /dev/null\n${sql}\nCOMMIT;`, { ...vars, __actor: actor });
  const doFetch = o.fetchFn ?? (fetch as unknown as BillingFetch);
  const now = o.now ?? Date.now;
  const enabled = Boolean(o.stripe);
  q(`UPDATE billing_config SET enforced = :'e'::boolean, updated_at = now() WHERE enforced IS DISTINCT FROM :'e'::boolean;`, { e: String(enabled) });

  async function stripe<T>(method: 'GET' | 'POST', path: string, params: Record<string, unknown> = {}, idem?: string): Promise<T> {
    if (!o.stripe) throw new AuthError(409, 'Billing isn’t set up on this ' + BRAND + ' server');
    const body = form(params);
    const r = await doFetch(API + path + (method === 'GET' && body ? '?' + body : ''), {
      method, body: method === 'POST' ? body : undefined,
      headers: { authorization: `Bearer ${o.stripe.secretKey}`, 'content-type': 'application/x-www-form-urlencoded', ...(idem ? { 'idempotency-key': idem } : {}) } });
    const text = await r.text();
    let d: any = {}; try { d = JSON.parse(text); } catch { /* not JSON */ }
    if (!r.ok) throw new AuthError(502, `Stripe: ${d?.error?.message ?? `error ${r.status}`}`);
    return d as T;
  }

  /** The agency owner only; everyone else gets "not found". */
  function owner(m: Member): string {
    if (!m.workspace.isOwner || m.workspace.clientId) throw new AuthError(404, 'Not found');
    return as<string>(m, `SELECT to_json(current_agency_id());`);
  }

  interface Row { plan: string; compReason: string | null; trialEndsAt: string | null; customer: string | null; subscription: string | null; item: string | null;
    status: string; quantity: number | null; periodEnd: string | null; cancelAtPeriodEnd: boolean; graceUntil: string | null; standing: string; clients: number; name: string }
  const row = (agency: string) => q<Row>(`SELECT json_build_object('plan', b.plan, 'compReason', b.comp_reason, 'trialEndsAt', b.trial_ends_at, 'customer', b.stripe_customer,
      'subscription', b.stripe_subscription, 'item', b.stripe_item, 'status', b.status, 'quantity', b.quantity, 'periodEnd', b.current_period_end,
      'cancelAtPeriodEnd', b.cancel_at_period_end, 'graceUntil', b.grace_until, 'standing', agency_billing_standing(a.id), 'name', a.name,
      'clients', (SELECT count(*) FROM clients c WHERE c.agency_id = a.id AND c.archived_at IS NULL))
    FROM agencies a JOIN agency_billing b ON b.agency_id = a.id WHERE a.id = :'a'::uuid;`, { a: agency });

  let priceCache: { at: number; v: unknown } | null = null;
  async function price() {
    if (!o.stripe) return null;
    if (priceCache && now() - priceCache.at < 3600_000) return priceCache.v;
    try {
      const p = await stripe<{ unit_amount: number | null; currency: string; recurring?: { interval: string } }>('GET', `/prices/${encodeURIComponent(o.stripe.priceId)}`);
      priceCache = { at: now(), v: { amount: p.unit_amount, currency: p.currency, interval: p.recurring?.interval ?? 'month' } };
    } catch { return null; }
    return priceCache.v;
  }

  /** What every member's screen needs: whether the agency may act, and a notice when the trial or a payment needs attention. */
  function standing(m: Member): { mayAct: boolean; standing: string; trialEndsAt: string | null; graceUntil: string | null } {
    return as(m, `SELECT json_build_object('mayAct', agency_may_act(current_agency_id()), 'standing', agency_billing_standing(current_agency_id()),
      'trialEndsAt', (SELECT trial_ends_at FROM agency_billing WHERE agency_id = current_agency_id()),
      'graceUntil', (SELECT grace_until FROM agency_billing WHERE agency_id = current_agency_id()));`);   // the owner only (row-level security)
  }
  const mayAct = (m: Member) => !enabled || as<boolean>(m, `SELECT to_json(agency_may_act(current_agency_id()));`);

  async function overview(m: Member) {
    const r = row(owner(m));
    return { enabled, plan: r.plan, compReason: r.compReason, standing: r.standing, status: r.status, trialEndsAt: r.trialEndsAt, periodEnd: r.periodEnd,
      cancelAtPeriodEnd: r.cancelAtPeriodEnd, graceUntil: r.graceUntil, quantity: r.quantity, activeClients: r.clients,
      hasSubscription: Boolean(r.subscription) && !['canceled', 'incomplete_expired'].includes(r.status), canManage: Boolean(r.customer), price: await price() };
  }

  /** A Stripe Checkout page for the subscription (the owner pays there; Ordix never sees the card). */
  async function checkout(m: Member): Promise<{ url: string }> {
    const agency = owner(m);
    if (!o.stripe) throw new AuthError(409, 'Billing isn’t set up on this ' + BRAND + ' server');
    const r = row(agency);
    if (r.plan === 'comped') throw new AuthError(409, 'Your agency doesn’t pay for ' + BRAND);
    if (r.subscription && !['canceled', 'incomplete_expired'].includes(r.status)) throw new AuthError(409, 'Your agency already has a subscription; manage it in the billing portal');
    let customer = r.customer;
    if (!customer) {
      customer = (await stripe<{ id: string }>('POST', '/customers', { name: r.name, email: m.email, metadata: { agency_id: agency } }, `ordix-customer-${agency}`)).id;
      if (!/^cus_[A-Za-z0-9]+$/.test(customer)) throw new AuthError(502, 'Stripe returned an unexpected customer');
      tx(m.email, `UPDATE agency_billing SET stripe_customer = :'c', updated_at = now() WHERE agency_id = :'a'::uuid AND stripe_customer IS NULL;`, { a: agency, c: customer });
    }
    // Days left in the trial carry over (Stripe needs a trial end at least 48 hours away).
    const trialEnd = r.trialEndsAt ? Math.floor(Date.parse(r.trialEndsAt) / 1000) : 0;
    const s = await stripe<{ url: string }>('POST', '/checkout/sessions', {
      mode: 'subscription', customer, client_reference_id: agency,
      line_items: [{ price: o.stripe.priceId, quantity: Math.max(1, r.clients) }],
      subscription_data: { metadata: { agency_id: agency }, ...(trialEnd > now() / 1000 + 48 * 3600 ? { trial_end: trialEnd } : {}) },
      success_url: `${o.publicUrl}/?billing=done`, cancel_url: `${o.publicUrl}/?billing=1`,
    });
    return { url: s.url };
  }

  /** Stripe's customer portal: card, invoices, cancel. */
  async function portal(m: Member): Promise<{ url: string }> {
    const r = row(owner(m));
    if (!r.customer) throw new AuthError(409, 'Start a subscription first');
    return { url: (await stripe<{ url: string }>('POST', '/billing_portal/sessions', { customer: r.customer, return_url: `${o.publicUrl}/?billing=1` })).url };
  }

  /** Keeps the subscription's quantity equal to the agency's active clients (at least 1), prorated. */
  async function syncQuantity(agency: string): Promise<boolean> {
    if (!o.stripe) return false;
    const r = row(agency);
    const want = Math.max(1, r.clients);
    if (r.plan !== 'subscription' || !r.item || !['active', 'trialing', 'past_due'].includes(r.status) || r.quantity === want) return false;
    await stripe('POST', `/subscription_items/${encodeURIComponent(r.item)}`, { quantity: want, proration_behavior: 'create_prorations' });
    tx('system:billing', `UPDATE agency_billing SET quantity = :'n'::int, updated_at = now() WHERE agency_id = :'a'::uuid;`, { a: agency, n: String(want) });
    return true;
  }
  async function syncAll(): Promise<number> {
    const ids = q<string[]>(`SELECT coalesce(json_agg(agency_id), '[]') FROM agency_billing WHERE plan = 'subscription' AND stripe_item IS NOT NULL AND status IN ('active', 'trialing', 'past_due');`);
    let n = 0;
    for (const id of ids) { try { if (await syncQuantity(id)) n++; } catch (e) { console.error(e); } }
    return n;
  }
  const afterClientAdded = (m: Member) => { if (enabled) syncQuantity(as<string>(m, `SELECT to_json(current_agency_id());`)).catch(e => console.error(e)); };

  /** POST /stripe/webhook: signed by Stripe. Returns what happened (for logs and tests). */
  function webhook(raw: string, signature: string): { handled: string } {
    if (!o.stripe) throw new AuthError(404, 'Not found');
    if (!verifySignature(raw, signature, o.stripe.webhookSecret, Math.floor(now() / 1000))) throw new AuthError(400, 'Bad signature');
    let ev: any; try { ev = JSON.parse(raw); } catch { throw new AuthError(400, 'Body must be JSON'); }
    const id = String(ev?.id ?? ''), type = String(ev?.type ?? ''), obj = ev?.data?.object ?? {};
    if (!/^evt_[A-Za-z0-9]+$/.test(id)) throw new AuthError(400, 'Not a Stripe event');
    const at = String(Number(ev.created) || Math.floor(now() / 1000));
    const meta = String(obj?.metadata?.agency_id ?? obj?.client_reference_id ?? '');
    const v: Record<string, string> = { id, type, at, ag: UUID.test(meta) ? meta : '', cus: /^cus_[A-Za-z0-9]+$/.test(String(obj.customer ?? '')) ? String(obj.customer) : '' };
    // The agency: from Ordix's own metadata on the subscription or session, else by the Stripe customer.
    const agency = `(SELECT b.agency_id FROM agency_billing b WHERE (b.agency_id = nullif(:'ag', '')::uuid AND (b.stripe_customer IS NULL OR b.stripe_customer = nullif(:'cus', '')))
                      OR (nullif(:'ag', '') IS NULL AND b.stripe_customer = nullif(:'cus', '')) LIMIT 1)`;
    const record = `WITH e AS (INSERT INTO stripe_events (id, type, agency_id) VALUES (:'id', :'type', ${agency}) ON CONFLICT (id) DO NOTHING RETURNING agency_id)`;
    let sql: string;
    if (type === 'checkout.session.completed' && obj.mode === 'subscription') {
      v.sub = /^sub_[A-Za-z0-9]+$/.test(String(obj.subscription ?? '')) ? String(obj.subscription) : '';
      sql = `${record} UPDATE agency_billing b SET stripe_customer = coalesce(b.stripe_customer, nullif(:'cus', '')), stripe_subscription = coalesce(nullif(:'sub', ''), b.stripe_subscription), updated_at = now()
        FROM e WHERE b.agency_id = e.agency_id RETURNING to_json(b.agency_id);`;
    } else if (/^customer\.subscription\.(created|updated|deleted)$/.test(type)) {
      const item = obj.items?.data?.[0] ?? {};
      const end = Number(obj.current_period_end ?? item.current_period_end) || 0;
      Object.assign(v, { sub: /^sub_[A-Za-z0-9]+$/.test(String(obj.id)) ? String(obj.id) : '', item: /^si_[A-Za-z0-9]+$/.test(String(item.id ?? '')) ? String(item.id) : '',
        status: type.endsWith('deleted') ? 'canceled' : String(obj.status ?? ''), qty: String(Number(item.quantity) || 0), end: String(end), cancel: String(obj.cancel_at_period_end === true) });
      if (!['trialing', 'active', 'past_due', 'unpaid', 'canceled', 'incomplete', 'incomplete_expired', 'paused'].includes(v.status)) throw new AuthError(400, 'Unknown subscription status');
      // A different, older subscription ending doesn't cancel a newer one.
      sql = `${record} UPDATE agency_billing b SET stripe_customer = coalesce(b.stripe_customer, nullif(:'cus', '')), stripe_subscription = nullif(:'sub', ''), stripe_item = nullif(:'item', ''),
          status = :'status', quantity = :'qty'::int, current_period_end = CASE WHEN :'end'::bigint > 0 THEN to_timestamp(:'end'::bigint) END, cancel_at_period_end = :'cancel'::boolean,
          grace_until = CASE WHEN :'status' = 'past_due' THEN coalesce(b.grace_until, now() + interval '7 days') END,
          last_event_at = to_timestamp(:'at'::bigint), updated_at = now()
        FROM e WHERE b.agency_id = e.agency_id AND (b.last_event_at IS NULL OR b.last_event_at <= to_timestamp(:'at'::bigint))
          AND NOT (:'status' = 'canceled' AND b.stripe_subscription IS NOT NULL AND b.stripe_subscription <> :'sub' AND b.status IN ('active', 'trialing', 'past_due'))
        RETURNING to_json(b.agency_id);`;
    } else if (type === 'invoice.payment_failed') {
      sql = `${record} UPDATE agency_billing b SET grace_until = coalesce(b.grace_until, now() + interval '7 days'), updated_at = now()
        FROM e WHERE b.agency_id = e.agency_id RETURNING to_json(b.agency_id);`;
    } else if (type === 'invoice.paid') {
      sql = `${record} UPDATE agency_billing b SET grace_until = NULL, updated_at = now() FROM e WHERE b.agency_id = e.agency_id RETURNING to_json(b.agency_id);`;
    } else return { handled: 'ignored' };
    const done = tx<string | null>('stripe:webhook', sql, v);
    return { handled: done ? type : 'skipped' };
  }

  return { enabled, standing, mayAct, overview, checkout, portal, syncQuantity, syncAll, afterClientAdded, webhook };
}
export type Billing = ReturnType<typeof createBilling>;
