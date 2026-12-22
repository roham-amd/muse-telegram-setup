import { getSetting } from "./settings.js";
import {
  fpNow, fpLoadSessions, fpUpsertSessionStmt, fpSettingStmt, fpSettingMaxStmt,
} from "./fastpath-store.js";

export async function fpSyncSessions(env, body) {
  const sessions = body?.sessions;
  if (!Array.isArray(sessions) || !sessions.length || sessions.length > 500) return null;
  const ids = new Set();
  const numbers = new Set();
  const now = fpNow();
  for (const s of sessions) {
    if (!s || typeof s !== "object" || typeof s.id !== "string" || !/^s\d+$/.test(s.id) ||
        !Number.isInteger(s.number) || s.number < 1 || typeof s.title !== "string" ||
        (s.created_at !== undefined && typeof s.created_at !== "string") ||
        (s.updated_at !== undefined && typeof s.updated_at !== "string")) return null;
    if (ids.has(s.id) || numbers.has(s.number)) return null;
    ids.add(s.id);
    numbers.add(s.number);
  }
  const incoming = sessions.map(s => ({
    id: s.id, number: s.number, title: s.title.slice(0, 200),
    created_at: s.created_at || now, updated_at: s.updated_at || now, archived: !!s.archived,
  }));
  const nonArchived = incoming.filter(s => !s.archived);
  if (!nonArchived.length) return null;
  const requestedActive = typeof body.active_id === "string" ? body.active_id : null;
  if (requestedActive !== null && !incoming.some(s => s.id === requestedActive && !s.archived)) return null;
  const replace = body.replace === true;

  const existingRows = (await env.DB.prepare("SELECT * FROM tg_sessions ORDER BY number ASC").all()).results ?? [];
  const tombRows = (await env.DB.prepare("SELECT id, deleted_at FROM tg_session_tombstones").all()).results ?? [];
  const tombstones = new Map(tombRows.map(r => [r.id, r.deleted_at]));
  const existing = new Map(existingRows.map(r => [r.id, {
    id: r.id, number: r.number, title: r.title,
    created_at: r.created_at, updated_at: r.updated_at, archived: !!r.archived,
  }]));
  const currentActiveId = await getSetting(env, "fp_active_session");
  const currentNextRaw = await getSetting(env, "fp_next_number");
  const stmts = [];
  let merged;

  if (replace) {
    const incomingIds = new Set(incoming.map(s => s.id));
    for (const id of existing.keys()) {
      if (!incomingIds.has(id)) {
        stmts.push(env.DB.prepare(
          "INSERT OR REPLACE INTO tg_session_tombstones (id, deleted_at) VALUES (?, ?)"
        ).bind(id, now));
      }
    }
    stmts.push(env.DB.prepare("DELETE FROM tg_sessions"));
    for (const s of incoming) {
      stmts.push(env.DB.prepare("DELETE FROM tg_session_tombstones WHERE id = ?").bind(s.id));
      stmts.push(fpUpsertSessionStmt(env, s));
    }
    merged = new Map(incoming.map(s => [s.id, s]));
  } else {
    merged = new Map(existing);
    for (const s of incoming) {
      if (tombstones.has(s.id)) continue; // Worker deleted it; only explicit replace can re-add
      const cur = existing.get(s.id);
      if (cur && cur.updated_at > s.updated_at) continue; // Worker mutation is newer
      stmts.push(fpUpsertSessionStmt(env, s));
      merged.set(s.id, s);
    }
  }

  let activeId;
  if (replace) {
    activeId = requestedActive ?? nonArchived[0].id;
  } else {
    const currentActive = merged.get(currentActiveId);
    const incomingActive = requestedActive ? merged.get(requestedActive) : null;
    if (currentActive && !currentActive.archived) {
      if (incomingActive && !incomingActive.archived &&
          (incomingActive.id === currentActive.id || incomingActive.updated_at > currentActive.updated_at)) {
        activeId = incomingActive.id;
      } else {
        activeId = currentActive.id;
      }
    } else if (incomingActive && !incomingActive.archived) {
      activeId = incomingActive.id;
    } else {
      activeId = [...merged.values()].filter(s => !s.archived)
        .sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || "") || b.number - a.number)[0]?.id;
    }
  }
  if (!activeId) return null;
  const incomingNext = Number.isInteger(body.next_number) ? body.next_number : 0;
  const maxNumber = Math.max(0, ...[...merged.values()].map(s => s.number + 1));
  const nextNumber = Math.max(Number(currentNextRaw) || 0, incomingNext, maxNumber);
  stmts.push(fpSettingStmt(env, "fp_active_session", activeId, now));
  stmts.push(fpSettingMaxStmt(env, "fp_next_number", String(nextNumber), now));
  stmts.push(fpSettingStmt(env, "fp_sessions_synced_at", now, now));
  await env.DB.batch(stmts);
  return fpLoadSessions(env);
}
