// Ordix staff tasks from the command line (runs as the database owner, outside row-level security).
//
//   node src/admin.ts create-agency --name "Echelon Staffing Solutions" --slug echelon --owner-email you@example.com --owner-name "Your Name"
//   node src/admin.ts reset --email someone@example.com [--mfa]       new temporary password; --mfa also clears the authenticator
//   node src/admin.ts suspend --slug echelon --reason "Unpaid invoice"
//   node src/admin.ts reactivate --slug echelon
//   node src/admin.ts add-staff --email you@example.com          Ordix staff: can use the Ops page (approvals need their authenticator code)
//   node src/admin.ts comp --slug echelon --reason "Owner's own agency"     free: never billed, never read-only
//   node src/admin.ts bill --slug echelon [--trial-days 14]     back to a paid subscription (a new trial if it has none)
//   node src/admin.ts forbid-aws --account 123456789012 --reason "Health platform (BAA)"   the ops agent never touches this account
//
// Prints one-time temporary passwords; each person sets up an authenticator and their own password at first sign-in.
// Recorded in the audit log as ordix:cli. Uses PGHOST / PGPORT / PGUSER / PGDATABASE.
import { parseArgs } from 'node:util';
import { query, type DbConfig } from './db.ts';
import { createAgency } from './access.ts';
import { issueTemporaryPassword } from './auth.ts';
import { BRAND } from './brand.ts';

const { positionals, values: v } = parseArgs({ allowPositionals: true, options: {
  name: { type: 'string' }, slug: { type: 'string' }, 'owner-email': { type: 'string' }, 'owner-name': { type: 'string' },
  email: { type: 'string' }, account: { type: 'string' }, mfa: { type: 'boolean' }, reason: { type: 'string' }, 'trial-days': { type: 'string' },
} });
const db: DbConfig = { host: process.env.PGHOST ?? '/var/run/postgresql', port: Number(process.env.PGPORT ?? 5432),
  user: process.env.PGUSER ?? 'postgres', database: process.env.PGDATABASE ?? 'ordix' };
const actor = 'ordix:cli';
const fail = (m: string): never => { console.error(m); process.exit(1); };

switch (positionals[0]) {
  case 'create-agency': {
    if (!v.name || !v.slug || !v['owner-email'] || !v['owner-name']) fail('Use --name --slug --owner-email --owner-name');
    const a = createAgency(db, { name: v.name!, slug: v.slug!, ownerEmail: v['owner-email']!, ownerName: v['owner-name']! }, actor);
    const person = query<string>(db, `SELECT to_json(person_id) FROM memberships WHERE id = :'m'::uuid;`, { m: a.ownerMembershipId });
    const has = query<boolean>(db, `SELECT to_json(EXISTS (SELECT 1 FROM person_sign_in WHERE person_id = :'p'::uuid));`, { p: person });
    console.log(`Created ${v.name} (${v.slug}).`);
    if (has) console.log(`${v['owner-email']} already has an ${BRAND} login and will see the new workspace at next sign-in.`);
    else console.log(`Owner ${v['owner-email']} temporary password (works once): ${issueTemporaryPassword(db, person, { resetMfa: false }, actor).temporaryPassword}`);
    break;
  }
  case 'reset': {
    if (!v.email) fail('Use --email');
    const person = query<string | null>(db, `SELECT to_json(id) FROM people WHERE email = lower(:'e');`, { e: v.email! });
    if (!person) fail(`No one with ${v.email}`);
    const r = issueTemporaryPassword(db, person!, { resetMfa: v.mfa === true }, actor);
    console.log(`Reset ${v.email}${v.mfa ? ' (authenticator too)' : ''}. Temporary password (works once): ${r.temporaryPassword}`);
    break;
  }
  case 'suspend':
  case 'reactivate': {
    if (!v.slug) fail('Use --slug');
    if (positionals[0] === 'suspend' && !v.reason) fail('Suspending needs --reason');
    const r = query(db, `BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      UPDATE agencies SET status = :'st', status_reason = nullif(:'reason', '') WHERE slug = lower(:'slug') RETURNING to_json(name); COMMIT;`,
      { actor, st: positionals[0] === 'suspend' ? 'suspended' : 'active', reason: v.reason ?? '', slug: v.slug! });
    if (!r) fail(`No agency ${v.slug}`);
    console.log(`${r} is now ${positionals[0] === 'suspend' ? 'suspended' : 'active'}.`);
    break;
  }
  case 'add-staff': {
    if (!v.email) fail('Use --email');
    const r = query(db, `BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO ordix_staff (person_id, added_by) SELECT id, :'actor' FROM people WHERE email = lower(:'e') ON CONFLICT DO NOTHING RETURNING to_json(person_id); COMMIT;`, { actor, e: v.email! });
    console.log(r ? `${v.email} is now ${BRAND} staff (Ops page).` : `No change: ${v.email} has no ${BRAND} login yet, or is already staff.`);
    break;
  }
  case 'forbid-aws': {
    if (!v.account || !v.reason) fail('Use --account (12 digits) --reason');
    query(db, `BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO ops_forbidden_accounts (aws_account, reason) VALUES (:'a', :'r') ON CONFLICT DO NOTHING; COMMIT;`, { actor, a: v.account!, r: v.reason! });
    console.log(`AWS account ${v.account} is off limits to the ops agent.`);
    break;
  }
  case 'comp':
  case 'bill': {
    if (!v.slug) fail('Use --slug');
    if (positionals[0] === 'comp' && !v.reason) fail('Making an agency free needs --reason');
    const days = Number(v['trial-days'] ?? 14);
    if (!Number.isInteger(days) || days < 0 || days > 90) fail('--trial-days is 0 to 90');
    const r = query(db, `BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      UPDATE agency_billing b SET plan = :'plan', comp_reason = nullif(:'reason', ''),
        trial_ends_at = CASE WHEN :'plan' = 'subscription' AND b.stripe_subscription IS NULL THEN now() + make_interval(days => :'days'::int) ELSE b.trial_ends_at END, updated_at = now()
      FROM agencies a WHERE a.id = b.agency_id AND a.slug = lower(:'slug') RETURNING to_json(a.name); COMMIT;`,
      { actor, plan: positionals[0] === 'comp' ? 'comped' : 'subscription', reason: positionals[0] === 'comp' ? v.reason! : '', slug: v.slug!, days: String(days) });
    if (!r) fail(`No agency ${v.slug}`);
    console.log(positionals[0] === 'comp' ? `${r} is free (never billed).` : `${r} is on a paid subscription${days ? ` with a ${days}-day trial if it has none yet` : ''}.`);
    break;
  }
  default:
    fail('Use: create-agency | reset | suspend | reactivate | add-staff | comp | bill | forbid-aws');
}
