// Saved replies (089): reusable answers to social comments, per client. Social view lists them; Social edit adds and
// removes them (a removed reply keeps its row). "{name}" in the text is filled in the browser with the commenter's
// first name. Sending a reply still goes through the comment's own reply route and its access check.
//
//   GET  /api/clients/:id/saved-replies              the client's saved replies          social: view
//   POST /api/clients/:id/saved-replies {label, body} add one (up to 50 a client)         social: edit
//   POST /api/saved-replies/:id/remove               remove one                          social: edit
//
// The same, for lead message templates (098, table ad_lead_templates, Ads access):
//   GET/POST /api/clients/:id/lead-templates, POST /api/lead-templates/:id/remove      ads: view / edit
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';

type Member = SignedIn & { workspace: Workspace };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PER_CLIENT = 50;

export function createSavedReplies(o: { db: DbConfig; kind?: 'replies' | 'leads' }) {
  const leads = o.kind === 'leads', table = leads ? 'ad_lead_templates' : 'social_saved_replies', area = leads ? 'ads' : 'social', noun = leads ? 'templates' : 'saved replies';
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const need = (m: Member, clientId: string, lvl: 'view' | 'edit') => {
    if (!UUID.test(clientId)) throw new AuthError(404, 'Not found');
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can(:'a', :'l'));`, { c: clientId, l: lvl, a: area }))
      throw new AuthError(403, lvl === 'view' ? `Your role doesn’t include ${leads ? 'ads' : 'social'} for this client` : 'Your role doesn’t allow this');
  };

  function list(m: Member, clientId: string) {
    need(m, clientId, 'view');
    const items = as<unknown[]>(m, `SELECT coalesce(json_agg(json_build_object('id', id, 'label', label, 'body', body, 'by', created_by) ORDER BY lower(label)), '[]')
      FROM ${table} WHERE client_id = :'c'::uuid AND removed_at IS NULL;`, { c: clientId });
    return { items, edit: as<boolean>(m, `SELECT to_json(current_can(:'a', 'edit'));`, { a: area }) };
  }

  function add(m: Member, clientId: string, b: Record<string, unknown>) {
    need(m, clientId, 'edit');
    const label = String(b.label ?? '').trim(), body = String(b.body ?? '').trim();
    if (!label || label.length > 60) throw new AuthError(400, 'Give it a short name (up to 60 characters)');
    if (!body || body.length > 1250) throw new AuthError(400, `Write the ${leads ? 'message' : 'reply'} (up to 1,250 characters)`);
    if (q<number>(`SELECT to_json(count(*)) FROM ${table} WHERE client_id = :'c'::uuid AND removed_at IS NULL;`, { c: clientId }) >= MAX_PER_CLIENT)
      throw new AuthError(400, `That’s ${MAX_PER_CLIENT} ${noun} for this client; remove one first`);
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO ${table} (agency_id, client_id, label, body, created_by) SELECT agency_id, id, :'l', :'b', :'actor' FROM clients WHERE id = :'c'::uuid;
      SELECT 'null'::json; COMMIT;`, { actor: m.email, c: clientId, l: label, b: body });
    return list(m, clientId);
  }

  function remove(m: Member, id: string) {
    if (!UUID.test(id)) throw new AuthError(404, 'Not found');
    const clientId = as<string | null>(m, `SELECT to_json(client_id) FROM ${table} WHERE id = :'i'::uuid AND removed_at IS NULL;`, { i: id });
    if (!clientId) throw new AuthError(404, 'Not found');
    need(m, clientId, 'edit');
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      UPDATE ${table} SET removed_at = now(), removed_by = :'actor' WHERE id = :'i'::uuid; SELECT 'null'::json; COMMIT;`, { actor: m.email, i: id });
    return list(m, clientId);
  }
  return { list, add, remove };
}
export type SavedReplies = ReturnType<typeof createSavedReplies>;
