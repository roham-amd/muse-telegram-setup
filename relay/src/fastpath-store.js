import { getSetting } from "./settings.js";
import { parseJsonOrNull } from "./util.js";

export function fpNow() { return new Date().toISOString(); }

export async function fpLoadSessions(env) {
  const rows = (await env.DB.prepare("SELECT * FROM tg_sessions ORDER BY number ASC").all()).results ?? [];
  if (!rows.length) return null;
  const activeId = await getSetting(env, "fp_active_session");
  const nextRaw = await getSetting(env, "fp_next_number");
  const sessions = rows.map(r => ({ id: r.id, number: r.number, title: r.title,
    created_at: r.created_at, updated_at: r.updated_at, archived: !!r.archived }));
  const active = sessions.find(s => s.id === activeId && !s.archived)
    ?? sessions.find(s => !s.archived) ?? sessions[0];
  return { version: 1, active_id: active.id,
    next_number: Math.max(Number(nextRaw) || 0, ...sessions.map(s => s.number + 1)), sessions };
}

export function fpSettingStmt(env, key, value, nowIso = fpNow()) {
  return env.DB.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
  ).bind(key, String(value), nowIso);
}

export function fpSettingMaxStmt(env, key, value, nowIso = fpNow()) {
  return env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = CASE WHEN CAST(value AS INTEGER) >= CAST(excluded.value AS INTEGER) THEN value ELSE excluded.value END,
       updated_at = excluded.updated_at`
  ).bind(key, String(value), nowIso);
}

export async function fpSaveActiveSession(env, activeId) {
  await fpSettingStmt(env, "fp_active_session", activeId).run();
}

export function fpUpsertSessionStmt(env, s) {
  return env.DB.prepare(
    `INSERT INTO tg_sessions (id, number, title, created_at, updated_at, archived) VALUES (?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET number=excluded.number, title=excluded.title,
       created_at=excluded.created_at, updated_at=excluded.updated_at, archived=excluded.archived`
  ).bind(s.id, s.number, s.title, s.created_at, s.updated_at, s.archived ? 1 : 0);
}

export async function fpUpsertSession(env, s) {
  await fpUpsertSessionStmt(env, s).run();
}

export async function fpAllocateSessionNumber(env, fallback) {
  const now = fpNow();
  const bump = async () => {
    const res = await env.DB.prepare(
      `UPDATE settings SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), updated_at = ?
       WHERE key = 'fp_next_number' RETURNING CAST(value AS INTEGER) AS next`
    ).bind(now).all();
    const next = res?.results?.[0]?.next;
    return next === undefined || next === null ? null : Number(next);
  };
  let next = await bump();
  if (next === null) {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES ('fp_next_number', ?, ?)"
    ).bind(String(fallback), now).run();
    next = await bump();
  }
  const nextNumber = next ?? fallback + 1;
  return { number: nextNumber - 1, nextNumber };
}

export function fpResolve(state, target) {
  const text = String(target ?? "").trim();
  if (!text) return { error: "not_found", detail: "a chat target is required" };
  let s = state.sessions.find(x => x.id === text);
  if (s) return { session: s };
  if (/^\d+$/.test(text)) {
    s = state.sessions.find(x => x.number === Number(text));
    return s ? { session: s } : { error: "not_found", detail: `no chat number ${text}` };
  }
  const m = state.sessions.filter(x => x.title.toLowerCase() === text.toLowerCase());
  if (!m.length) return { error: "not_found", detail: `no chat matching ${text}` };
  if (m.length > 1) return { error: "ambiguous_title", detail: `multiple chats are named ${text}: ` +
    m.map(x => `${x.number}. ${x.title}`).join(", ") };
  return { session: m[0] };
}

export function fpNextActive(state, excludeId) {
  const c = state.sessions.filter(s => s.id !== excludeId && !s.archived);
  if (!c.length) return null;
  return c.sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || "") || b.number - a.number)[0];
}

export async function fpLoadPending(env) {
  const rows = (await env.DB.prepare("SELECT * FROM tg_pending ORDER BY updated_at ASC").all()).results ?? [];
  const synced = await getSetting(env, "fp_pending_synced_at");
  const actions = {};
  for (const r of rows) {
    const p = parseJsonOrNull(r.payload);
    if (p) actions[r.id] = { ...p, status: r.status ?? p.status ?? "pending" };
  }
  return { synced: !!synced, actions };
}
