export async function getSetting(env, key) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
  return row ? row.value : null;
}

export async function setSetting(env, key, value, nowIso = new Date().toISOString()) {
  await env.DB.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
  ).bind(key, String(value), nowIso).run();
}

export async function deleteSetting(env, key) {
  await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
}

export const PAUSED_CONTROL_PREDICATE = "sender_id = ? AND chat_type = 'private' AND command IN ('resume','status')";

export function ownerIdOf(env) {
  const ownerRaw = env.OWNER_ID;
  return typeof ownerRaw === "string" && /^-?\d+$/.test(ownerRaw) ? Number(ownerRaw) : ownerRaw;
}

export function pausedQueueFilter(env) {
  return { where: `AND ${PAUSED_CONTROL_PREDICATE}`, params: [ownerIdOf(env)] };
}

export async function readPauseState(env) {
  const { results } = await env.DB.prepare(
    "SELECT key, value FROM settings WHERE key IN (?, ?, ?)"
  ).bind("paused", "paused_since", "paused_notice_sent").all();
  const values = new Map((results ?? []).map(r => [r.key, r.value]));
  return {
    paused: values.get("paused") === "1",
    pausedSince: values.get("paused_since") ?? null,
    noticeSent: values.get("paused_notice_sent") === "1",
  };
}

