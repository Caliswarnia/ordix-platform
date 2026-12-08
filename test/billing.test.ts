// Billing (022): owner-only, Stripe Checkout and portal, signed webhooks handled once and in order, the per-client
// quantity, the payment grace period, read-only when lapsed (stopping things still works), free (comped) agencies.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHmac } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAppServer } from '../src/server.ts';
import { LocalEncryptedStore } from '../src/secrets.ts';
import { createAgency } from '../src/access.ts';
import { issueTemporaryPassword, totp, fromBase32 } from '../src/auth.ts';
import { form, verifySignature } from '../src/billing.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('billing');
const STRIPE = { secretKey: 'rk_test_ordix', webhookSecret: 'whsec_test_secret', priceId: 'price_perclient' };
let server: Server, base = '';
function client() {
  let cookie = '';
  return async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-requested-with': 'ordix', cookie }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    return { status: r.status, data: (r.headers.get('content-type') ?? '').includes('json') ? await r.json() as any : await r.text() };
  };
}
const personId = (email: string) => query<string>(cfg, `SELECT to_json(id) FROM people WHERE email = '${email}';`);
async function onboard(email: string) {
  const temp = issueTemporaryPassword(cfg, personId(email), { resetMfa: false }, 't').temporaryPassword;
  const call = client();
  const r = await call('POST', '/auth/sign-in', { email, password: temp });
  psql(cfg, `UPDATE person_sign_in SET last_totp_step = NULL WHERE person_id = '${personId(email)}';`);
  await call('POST', '/auth/verify', { challenge: r.data.challenge, code: totp(fromBase32(r.data.secret), Math.floor(Date.now() / 30000)) });
  await call('POST', '/auth/password', { current: temp, next: `${email}-passphrase` });
  return call;
}

// A fake Stripe.
const calls: { m: string; path: string; body: URLSearchParams; idem?: string; auth?: string }[] = [];
let customers = 0;
const billingFetch = async (url: string, init: any = {}) => {
  const u = new URL(url), m = init.method ?? 'GET', body = new URLSearchParams(init.body ?? u.search.slice(1));
  calls.push({ m, path: u.pathname, body, idem: init.headers['idempotency-key'], auth: init.headers.authorization });
  const ok = (d: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(d) });
  if (init.headers.authorization !== `Bearer ${STRIPE.secretKey}`) return { ok: false, status: 401, text: async () => '{"error":{"message":"Invalid API Key"}}' };
  if (u.pathname === '/v1/prices/price_perclient') return ok({ id: 'price_perclient', unit_amount: 4900, currency: 'usd', recurring: { interval: 'month' } });
  if (u.pathname === '/v1/customers' && m === 'POST') return ok({ id: `cus_Test${++customers}` });
  if (u.pathname === '/v1/checkout/sessions' && m === 'POST') return ok({ id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' });
  if (u.pathname === '/v1/billing_portal/sessions' && m === 'POST') return ok({ url: 'https://billing.stripe.com/p/session/test_1' });
  if (u.pathname.startsWith('/v1/subscription_items/') && m === 'POST') return ok({ id: u.pathname.split('/').pop(), quantity: Number(body.get('quantity')) });
  return { ok: false, status: 404, text: async () => '{"error":{"message":"No such resource"}}' };
};

let n = 0;
const event = (type: string, object: Record<string, unknown>, created = Math.floor(Date.now() / 1000)) => ({ id: `evt_${type.replace(/\W/g, '')}${++n}`, type, created, data: { object } });
async function send(ev: unknown, secret = STRIPE.webhookSecret, t = Math.floor(Date.now() / 1000)) {
  const raw = JSON.stringify(ev);
  const sig = `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}`;
  const r = await fetch(base + '/stripe/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': sig }, body: raw });
  return { status: r.status, data: await r.json() as any };
}
const sub = (agency: string, status: string, extra: Record<string, unknown> = {}) => ({ id: 'sub_Test1', object: 'subscription', customer: 'cus_Test1', status,
  metadata: { agency_id: agency }, cancel_at_period_end: false, items: { data: [{ id: 'si_Test1', quantity: 1, current_period_end: 1900000000 }] }, ...extra });

let owner: Awaited<ReturnType<typeof onboard>>, sam: Awaited<ReturnType<typeof onboard>>, free: Awaited<ReturnType<typeof onboard>>, agency = '';
before(async () => {
  agency = createAgency(cfg, { name: 'Copperline Marketing', slug: 'copperline', ownerEmail: 'kim@copperline.example', ownerName: 'Kim Lee' }, 't').agencyId;
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  psql(cfg, `UPDATE agency_billing SET plan = 'comped', comp_reason = 'Owner''s own agency' WHERE agency_id = (SELECT id FROM agencies WHERE slug = 'ordix');`);
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'e'.repeat(64)), stripe: STRIPE, billingFetch: billingFetch as any });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('kim@copperline.example');
  free = await onboard('owner@ordix.example');
  await owner('POST', '/api/team', { fullName: 'Sam Patel', email: 'sam@copperline.example', template: 'account_manager' });
  sam = await onboard('sam@copperline.example');
});
after(() => { server.close(); drop(); });

test('helpers: Stripe form encoding and signature checks', () => {
  assert.equal(form({ a: 'x y', line_items: [{ price: 'p', quantity: 2 }], m: { agency_id: 'z' }, skip: undefined }), 'a=x%20y&line_items%5B0%5D%5Bprice%5D=p&line_items%5B0%5D%5Bquantity%5D=2&m%5Bagency_id%5D=z');
  const sig = (t: number, body: string, s = 'whsec_x') => `t=${t},v1=${createHmac('sha256', s).update(`${t}.${body}`).digest('hex')}`;
  assert.ok(verifySignature('{}', sig(1000, '{}'), 'whsec_x', 1100));
  assert.ok(!verifySignature('{}', sig(1000, '{}'), 'whsec_x', 1400), 'too old');
  assert.ok(!verifySignature('{"a":1}', sig(1000, '{}'), 'whsec_x', 1000), 'body changed');
  assert.ok(!verifySignature('{}', sig(1000, '{}', 'whsec_other'), 'whsec_x', 1000), 'wrong secret');
  assert.ok(!verifySignature('{}', 't=1000,v1=zz', 'whsec_x', 1000));
});

test('new agencies start a 14-day trial; only the owner sees billing', async () => {
  const b = (await owner('GET', '/api/billing')).data;
  assert.equal(b.enabled, true); assert.equal(b.plan, 'subscription'); assert.equal(b.standing, 'trial');
  assert.ok(Math.abs(Date.parse(b.trialEndsAt) - Date.now() - 14 * 864e5) < 60_000);
  assert.deepEqual(b.price, { amount: 4900, currency: 'usd', interval: 'month' });
  assert.equal((await sam('GET', '/api/billing')).status, 404);
  assert.equal((await sam('POST', '/api/billing/checkout')).status, 404);
  const s = (await sam('GET', '/api/session')).data.billing;
  assert.equal(s.mayAct, true); assert.equal(s.trialEndsAt, null, 'staff don’t see billing dates');
  assert.equal((await free('GET', '/api/billing')).data.plan, 'comped');
  assert.equal((await free('POST', '/api/billing/checkout')).status, 409);
});

test('checkout: one Stripe customer, quantity from active clients, trial days carried over; portal', async () => {
  await owner('POST', '/api/clients', { name: 'Echelon Staffing Solutions', domain: 'echelon.example' });
  const r = await owner('POST', '/api/billing/checkout');
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.url, 'https://checkout.stripe.com/c/pay/cs_test_1');
  const cs = calls.find(c => c.path === '/v1/checkout/sessions')!;
  assert.equal(cs.body.get('mode'), 'subscription');
  assert.equal(cs.body.get('customer'), 'cus_Test1');
  assert.equal(cs.body.get('client_reference_id'), agency);
  assert.equal(cs.body.get('line_items[0][price]'), 'price_perclient');
  assert.equal(cs.body.get('line_items[0][quantity]'), '1');
  assert.equal(cs.body.get('subscription_data[metadata][agency_id]'), agency);
  assert.ok(Number(cs.body.get('subscription_data[trial_end]')) > Date.now() / 1000 + 13 * 86400);
  assert.equal(cs.body.get('success_url'), 'http://127.0.0.1:8800/?billing=done');
  await owner('POST', '/api/billing/checkout');
  assert.equal(calls.filter(c => c.path === '/v1/customers').length, 1, 'the customer is reused');
  assert.equal(calls.find(c => c.path === '/v1/customers')!.idem, `ordix-customer-${agency}`);
  assert.equal((await owner('POST', '/api/billing/portal')).data.url, 'https://billing.stripe.com/p/session/test_1');
});

test('webhooks: signed, handled once, older events never overwrite newer ones', async () => {
  assert.equal((await send(event('customer.subscription.updated', sub(agency, 'active')), 'whsec_wrong')).status, 400);
  assert.equal((await owner('GET', '/api/billing')).data.status, 'none');
  assert.equal((await send(event('checkout.session.completed', { mode: 'subscription', client_reference_id: agency, customer: 'cus_Test1', subscription: 'sub_Test1' }))).data.handled, 'checkout.session.completed');
  const created = event('customer.subscription.created', sub(agency, 'trialing'));
  assert.equal((await send(created)).data.handled, 'customer.subscription.created');
  assert.equal((await send(created)).data.handled, 'skipped', 'the same event twice');
  const t = Math.floor(Date.now() / 1000);
  assert.equal((await send(event('customer.subscription.updated', sub(agency, 'active'), t + 5))).data.handled, 'customer.subscription.updated');
  assert.equal((await send(event('customer.subscription.updated', sub(agency, 'trialing'), t - 60))).data.handled, 'skipped', 'an older event');
  const b = (await owner('GET', '/api/billing')).data;
  assert.equal(b.status, 'active'); assert.equal(b.standing, 'active'); assert.equal(b.hasSubscription, true); assert.equal(b.quantity, 1);
  assert.equal(new Date(b.periodEnd).getTime(), 1900000000 * 1000);
  assert.equal((await owner('POST', '/api/billing/checkout')).status, 409, 'already subscribed');
  assert.equal(query<number>(cfg, `SELECT count(*) FROM stripe_events WHERE agency_id = '${agency}';`), 4, 'the older event is recorded too');
  assert.equal((await send(event('customer.subscription.updated', sub('11111111-1111-4111-8111-111111111111', 'canceled', { customer: 'cus_Someone' })))).data.handled, 'skipped', 'an unknown agency');
});

test('the subscription follows the number of active clients (prorated)', async () => {
  await owner('POST', '/api/clients', { name: 'Harbor Dental', domain: 'harbor.example' });
  for (let i = 0; i < 50 && !calls.some(c => c.path === '/v1/subscription_items/si_Test1'); i++) await new Promise(r => setTimeout(r, 20));
  const c = calls.find(x => x.path === '/v1/subscription_items/si_Test1')!;
  assert.equal(c.body.get('quantity'), '2'); assert.equal(c.body.get('proration_behavior'), 'create_prorations');
  assert.equal((await owner('GET', '/api/billing')).data.quantity, 2);
});

test('a failed payment gives 7 days; then Ordix is read-only, but stopping things still works', async () => {
  await send(event('invoice.payment_failed', { customer: 'cus_Test1' }));
  await send(event('customer.subscription.updated', sub(agency, 'past_due'), Math.floor(Date.now() / 1000) + 10));
  let b = (await owner('GET', '/api/billing')).data;
  assert.equal(b.standing, 'grace'); assert.ok(Math.abs(Date.parse(b.graceUntil) - Date.now() - 7 * 864e5) < 60_000);
  assert.equal((await owner('POST', '/api/clients', { name: 'Still works', domain: 'works.example' })).status, 200);
  psql(cfg, `UPDATE agency_billing SET grace_until = now() - interval '1 minute' WHERE agency_id = '${agency}';`);
  const r = await sam('POST', '/api/clients', { name: 'Blocked', domain: 'blocked.example' });
  assert.equal(r.status, 402); assert.match(r.data.error, /read-only/);
  assert.equal((await sam('GET', '/api/clients')).status, 200, 'reading still works');
  assert.notEqual((await sam('POST', '/api/posts/00000000-0000-4000-8000-000000000000/unschedule')).status, 402, 'stopping things isn’t blocked');
  assert.equal((await sam('POST', '/api/clients/00000000-0000-4000-8000-000000000000/videos/upload?name=a.mp4')).status, 402);
  assert.equal((await sam('GET', '/api/session')).data.billing.mayAct, false);
  assert.equal(query<boolean>(cfg, `SELECT to_json(agency_may_act('${agency}'));`), false, 'scheduled posts, audits and AI checks pause too');
  b = (await owner('GET', '/api/billing')).data;
  assert.equal(b.standing, 'lapsed');
  assert.equal((await owner('POST', '/api/billing/portal')).status, 200, 'the owner can still fix it');
  await send(event('invoice.paid', { customer: 'cus_Test1' }));
  await send(event('customer.subscription.updated', sub(agency, 'active'), Math.floor(Date.now() / 1000) + 20));
  b = (await owner('GET', '/api/billing')).data;
  assert.equal(b.standing, 'active'); assert.equal(b.graceUntil, null);
  assert.equal((await owner('POST', '/api/clients', { name: 'Back again', domain: 'back.example' })).status, 200);
});

test('cancelling: at period end shows the end date; deleted lapses; trials end; comped never lapses', async () => {
  await send(event('customer.subscription.updated', sub(agency, 'active', { cancel_at_period_end: true }), Math.floor(Date.now() / 1000) + 30));
  assert.equal((await owner('GET', '/api/billing')).data.cancelAtPeriodEnd, true);
  await send(event('customer.subscription.deleted', sub(agency, 'canceled'), Math.floor(Date.now() / 1000) + 40));
  const b = (await owner('GET', '/api/billing')).data;
  assert.equal(b.status, 'canceled'); assert.equal(b.standing, 'lapsed'); assert.equal(b.hasSubscription, false);
  assert.equal((await owner('POST', '/api/billing/checkout')).status, 200, 'renewing works');
  const other = query<string>(cfg, `SELECT to_json(id) FROM agencies WHERE slug = 'ordix';`);
  psql(cfg, `INSERT INTO agencies (name, slug) VALUES ('Trial Agency', 'trial');`);
  const trial = query<string>(cfg, `SELECT to_json(id) FROM agencies WHERE slug = 'trial';`);
  assert.equal(query<string>(cfg, `SELECT to_json(agency_billing_standing('${trial}'));`), 'trial');
  psql(cfg, `UPDATE agency_billing SET trial_ends_at = now() - interval '1 day' WHERE agency_id = '${trial}';`);
  assert.equal(query<string>(cfg, `SELECT to_json(agency_billing_standing('${trial}'));`), 'lapsed');
  assert.equal(query<string>(cfg, `SELECT to_json(agency_billing_standing('${other}'));`), 'comped');
  assert.equal((await free('POST', '/api/clients', { name: 'Echelon', domain: 'echelon.example' })).status, 200);
  assert.throws(() => psql(cfg, `DELETE FROM agency_billing WHERE agency_id = '${trial}';`));
  assert.throws(() => psql(cfg, `UPDATE agency_billing SET plan = 'comped' WHERE agency_id = '${trial}';`), /comp_has_reason/);
  assert.throws(() => psql(cfg, `DELETE FROM stripe_events;`));
  assert.ok(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'agency_billing';`) >= 8);
  // Without Stripe set up, billing isn't enforced at all.
  psql(cfg, `UPDATE billing_config SET enforced = false;`);
  assert.equal(query<boolean>(cfg, `SELECT to_json(agency_may_act('${trial}'));`), true);
  psql(cfg, `UPDATE billing_config SET enforced = true;`);
});
