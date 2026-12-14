// Calls to the split RPCs through PostgREST. The tables themselves are closed to this key.
// Connection settings come from party/config.js, which is not committed (see config.example.js).

let cfg = null;
export async function loadConfig() {
  if (cfg) return cfg;
  const m = await import('./config.js');
  if (!m.SUPABASE_URL || !m.SUPABASE_KEY) throw new Error('config.js ไม่มี SUPABASE_URL หรือ SUPABASE_KEY');
  cfg = { url: m.SUPABASE_URL.replace(/\/$/, ''), key: m.SUPABASE_KEY };
  return cfg;
}

export class RpcError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

async function rpc(fn, args) {
  const { url, key } = await loadConfig();
  const headers = { 'Content-Type': 'application/json', apikey: key };
  // legacy anon keys are JWTs and also go in Authorization; new sb_publishable_ keys go in apikey only
  if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`;
  let res;
  try {
    res = await fetch(`${url}/rest/v1/rpc/${fn}`, { method: 'POST', headers, body: JSON.stringify(args) });
  } catch (e) {
    throw new RpcError('network', 0);
  }
  const body = await res.text();
  const json = body ? JSON.parse(body) : null;
  if (!res.ok) throw new RpcError((json && json.message) || `http_${res.status}`, res.status);
  return json;
}

export async function createParty(data) {
  const rows = await rpc('create_party', { p_data: data });
  const row = Array.isArray(rows) ? rows[0] : rows;
  return { id: row.id, editKey: row.edit_key };
}
export const getParty = id => rpc('get_party', { p_id: id });
export const checkEditKey = (id, key) => rpc('check_edit_key', { p_id: id, p_key: key });
export const saveParty = (id, key, data, version) => rpc('save_party', { p_id: id, p_key: key, p_data: data, p_version: version });
export const setTransferDone = (id, transferKey, done) => rpc('set_transfer_done', { p_id: id, p_transfer_key: transferKey, p_done: done });
