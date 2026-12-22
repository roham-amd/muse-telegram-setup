import { cfg } from "./config.js";
import { parseJsonOrNull } from "./util.js";

export const PERMANENT_ERROR_CODES = new Set(["invalid_payload", "chat_not_found", "bot_blocked"]);

function leaseExpiredError(nowIso) {
  return { code: "lease_expired", message: "Claim lease expired", retryable: true, at: nowIso };
}

export function parseQueueKey(key) {
  if (typeof key === "number") {
    return Number.isSafeInteger(key) && key > 0 ? key : null;
  }
  if (typeof key !== "string") return null;
  const match = /^(?:u:)?([1-9]\d*)$/.exec(key);
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) ? id : null;
}

export function nextBackoffIso(attempts, nowMs = Date.now()) {
  const n = Number.isFinite(Number(attempts)) && Number(attempts) >= 1 ? Math.floor(Number(attempts)) : 1;
  const base = Math.min(3600, 30 * 2 ** (n - 1));
  const seconds = Math.min(3600, base * (0.5 + Math.random()));
  return new Date(nowMs + seconds * 1000).toISOString();
}

export async function reapExpiredQueueLeases(env, nowIso = new Date().toISOString()) {
  const { maxAttempts } = cfg(env);
  const nowMs = Date.parse(nowIso);
  const fallbackNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const { results } = await env.DB.prepare(
    `SELECT update_id, attempts, last_error, claim_token FROM queue
     WHERE status = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?`
  ).bind(nowIso).all();
  if (!results || results.length === 0) return 0;
  const statements = [];
  for (const row of results) {
    const storedError = parseJsonOrNull(row.last_error);
    const permanent = Boolean(storedError && PERMANENT_ERROR_CODES.has(storedError.code));
    if (row.attempts >= maxAttempts || permanent) {
      // Dead rows keep their claim token and prior error fields, with retryable normalized false.
      const deadErrorJson = storedError
        ? JSON.stringify({ ...storedError, retryable: false })
        : row.last_error;
      statements.push(env.DB.prepare(
        `UPDATE queue
         SET status = 'dead', dead_at = ?, last_error = ?, lease_expires_at = NULL, next_attempt_at = NULL
         WHERE update_id = ? AND status = 'claimed' AND claim_token IS ?`
      ).bind(nowIso, deadErrorJson, row.update_id, row.claim_token));
    } else {
      statements.push(env.DB.prepare(
        `UPDATE queue
         SET status = 'pending', next_attempt_at = ?, last_error = ?, lease_expires_at = NULL, claim_token = NULL
         WHERE update_id = ? AND status = 'claimed' AND claim_token IS ?`
      ).bind(
        nextBackoffIso(row.attempts, fallbackNowMs),
        JSON.stringify(leaseExpiredError(nowIso)),
        row.update_id,
        row.claim_token
      ));
    }
  }
  const batchResults = await env.DB.batch(statements);
  return batchResults.reduce((sum, r) => sum + (r?.meta?.changes ?? 0), 0);
}

// Atomic claim: one conditional UPDATE ... RETURNING so concurrent claims cannot share a row.
// Task 5 pause support layers `extraWhere`/`extraParams` (owner private /resume|/status) onto the subquery.
export async function claimQueueRows(env, { limit, nowIso, claimToken, leaseExpiresAt, maxAttempts, extraWhere = "", extraParams = [] }) {
  const { results } = await env.DB.prepare(
    `UPDATE queue
     SET status = 'claimed', claim_token = ?, claimed_at = ?,
         first_claimed_at = COALESCE(first_claimed_at, ?),
         lease_expires_at = ?, attempts = attempts + 1, next_attempt_at = NULL
     WHERE update_id IN (
       SELECT update_id FROM queue
       WHERE status = 'pending' AND attempts < ?
         AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
         ${extraWhere}
       ORDER BY update_id ASC
       LIMIT ?
     )
     RETURNING update_id, payload, ack_message_id, received_at, status, attempts, claimed_at, lease_expires_at`
  ).bind(claimToken, nowIso, nowIso, leaseExpiresAt, maxAttempts, nowIso, ...extraParams, limit).all();
  return (results ?? []).slice().sort((a, b) => a.update_id - b.update_id);
}

export function buildQueueKeyEntries(keys) {
  const parsed = keys.map(raw => {
    const id = parseQueueKey(raw);
    return { key: raw, id, valid: typeof raw === "string" && id !== null };
  });
  const idCounts = new Map();
  for (const entry of parsed) {
    if (entry.valid) idCounts.set(entry.id, (idCounts.get(entry.id) ?? 0) + 1);
  }
  return parsed.map(entry => {
    if (!entry.valid || idCounts.get(entry.id) > 1) {
      return { key: entry.key, id: entry.id, valid: false, reason: "invalid_key" };
    }
    return { key: entry.key, id: entry.id, valid: true };
  });
}

export function validateKeyBatch(body) {
  const keys = body?.keys;
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 100) {
    return { ok: false, code: "invalid_keys", message: "keys must be an array of 1-100 keys" };
  }
  if (typeof body.claim_token !== "string" || body.claim_token.length === 0) {
    return { ok: false, code: "invalid_claim_token", message: "claim_token is required" };
  }
  return { ok: true, entries: buildQueueKeyEntries(keys), claimToken: body.claim_token };
}

export function rejectedResult(key, reason, status) {
  return { key, outcome: "rejected", reason, status: status ?? null };
}

export function classifyUnchangedRow(row, claimToken) {
  if (!row) return { outcome: "rejected", reason: "not_found", status: null };
  if (row.status === "done") {
    if (row.claim_token === claimToken) return { outcome: "already_done", status: "done" };
    return { outcome: "rejected", reason: "wrong_lease", status: row.status };
  }
  if (row.status === "claimed") {
    if (row.claim_token !== claimToken) return { outcome: "rejected", reason: "wrong_lease", status: row.status };
    return { outcome: "rejected", reason: "invalid_transition", status: row.status };
  }
  return { outcome: "rejected", reason: "invalid_transition", status: row.status };
}

export function classifyFailRow(row, claimToken) {
  if (!row) return { outcome: "rejected", reason: "not_found", status: null };
  if (row.status === "claimed" && row.claim_token !== claimToken) {
    return { outcome: "rejected", reason: "wrong_lease", status: row.status };
  }
  return { outcome: "rejected", reason: "invalid_transition", status: row.status };
}

