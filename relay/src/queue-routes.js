import { API_SCHEMA_VERSION, cfg } from "./config.js";
import { apiError, parseJsonOrNull, readJsonObjectBody } from "./util.js";
import { readPauseState, pausedQueueFilter } from "./settings.js";
import { ensureSchema } from "./schema.js";
import {
  PERMANENT_ERROR_CODES, nextBackoffIso, reapExpiredQueueLeases,
  claimQueueRows, buildQueueKeyEntries, validateKeyBatch,
  rejectedResult, classifyUnchangedRow, classifyFailRow,
} from "./queue.js";

export async function handleQueueRoutes(req, env, url) {
    if (req.method === "POST" && url.pathname === "/renew") {
      await ensureSchema(env);
      const parsedBody = await readJsonObjectBody(req);
      if (!parsedBody.ok) return apiError(400, "invalid_body", "request body must be a JSON object");
      const body = parsedBody.body;
      if (typeof body.claim_token !== "string" || body.claim_token.length === 0) {
        return apiError(400, "invalid_claim_token", "claim_token is required");
      }
      let entries = null;
      if (body.keys !== undefined) {
        if (!Array.isArray(body.keys) || body.keys.length < 1 || body.keys.length > 100) {
          return apiError(400, "invalid_keys", "keys must be an array of 1-100 keys");
        }
        entries = buildQueueKeyEntries(body.keys);
      }
      const { claimLeaseSeconds } = cfg(env);
      const leaseExpiresAt = new Date(Date.now() + claimLeaseSeconds * 1000).toISOString();
      if (entries === null) {
        const updated = await env.DB.prepare(
          `UPDATE queue SET lease_expires_at = ?
           WHERE update_id IN (
             SELECT update_id FROM queue
             WHERE status = 'claimed' AND claim_token = ?
             ORDER BY update_id ASC LIMIT 100
           )
           RETURNING update_id`
        ).bind(leaseExpiresAt, body.claim_token).all();
        const renewed = (updated.results ?? [])
          .map(r => r.update_id)
          .sort((a, b) => a - b)
          .map(id => `u:${id}`);
        return Response.json({
          schema_version: API_SCHEMA_VERSION,
          ok: true,
          lease_expires_at: leaseExpiresAt,
          renewed,
          rejected: [],
        });
      }
      const validIds = entries.filter(e => e.valid).map(e => e.id);
      let rowsById = new Map();
      if (validIds.length > 0) {
        const selected = await env.DB.prepare(
          `SELECT update_id, status, claim_token FROM queue
           WHERE update_id IN (SELECT value FROM json_each(?))`
        ).bind(JSON.stringify(validIds)).all();
        rowsById = new Map((selected.results ?? []).map(r => [r.update_id, r]));
      }
      const reasons = new Map();
      const renewableIds = [];
      for (const entry of entries) {
        if (!entry.valid) {
          reasons.set(entry.key, { reason: entry.reason, status: null });
          continue;
        }
        const row = rowsById.get(entry.id);
        if (!row) reasons.set(entry.key, { reason: "not_found", status: null });
        else if (row.status === "claimed" && row.claim_token === body.claim_token) renewableIds.push(entry.id);
        else if (row.status === "claimed") reasons.set(entry.key, { reason: "wrong_lease", status: row.status });
        else reasons.set(entry.key, { reason: "invalid_transition", status: row.status });
      }
      let renewedIds = new Set();
      if (renewableIds.length > 0) {
        const updated = await env.DB.prepare(
          `UPDATE queue SET lease_expires_at = ?
           WHERE update_id IN (SELECT value FROM json_each(?))
             AND status = 'claimed' AND claim_token = ?
           RETURNING update_id`
        ).bind(leaseExpiresAt, JSON.stringify(renewableIds), body.claim_token).all();
        renewedIds = new Set((updated.results ?? []).map(r => r.update_id));
      }
      const renewed = [];
      const rejected = [];
      for (const entry of entries) {
        if (entry.valid && renewableIds.includes(entry.id) && renewedIds.has(entry.id)) {
          renewed.push(entry.key);
          continue;
        }
        const reason = reasons.get(entry.key) ?? { reason: "wrong_lease", status: "claimed" };
        rejected.push({ key: entry.key, reason: reason.reason, status: reason.status });
      }
      return Response.json({
        schema_version: API_SCHEMA_VERSION,
        ok: true,
        lease_expires_at: leaseExpiresAt,
        renewed,
        rejected,
      });
    }
    if (req.method === "POST" && url.pathname === "/claim") {
      await ensureSchema(env);
      const parsedBody = await readJsonObjectBody(req);
      if (!parsedBody.ok) return apiError(400, "invalid_body", "request body must be a JSON object");
      const body = parsedBody.body;
      let limit = 25;
      if (body.limit !== undefined) {
        if (!Number.isInteger(body.limit) || body.limit < 1 || body.limit > 100) {
          return apiError(400, "invalid_limit", "limit must be an integer between 1 and 100");
        }
        limit = body.limit;
      }
      let pauseState;
      try {
        pauseState = await readPauseState(env);
      } catch {
        return apiError(503, "pause_state_unavailable", "Pause state is unavailable");
      }
      const { maxAttempts, claimLeaseSeconds } = cfg(env);
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      await reapExpiredQueueLeases(env, nowIso);
      const claimToken = crypto.randomUUID();
      const leaseExpiresAt = new Date(nowMs + claimLeaseSeconds * 1000).toISOString();
      const pauseFilter = pauseState.paused ? pausedQueueFilter(env) : { where: "", params: [] };
      const rows = await claimQueueRows(env, {
        limit, nowIso, claimToken, leaseExpiresAt, maxAttempts,
        extraWhere: pauseFilter.where,
        extraParams: pauseFilter.params,
      });
      if (rows.length === 0) {
        return Response.json({
          schema_version: API_SCHEMA_VERSION,
          claim_token: null,
          lease_expires_at: null,
          items: [],
        });
      }
      const items = rows.map(r => ({
        key: `u:${r.update_id}`,
        update_id: r.update_id,
        update: parseJsonOrNull(r.payload),
        ack_message_id: r.ack_message_id,
        received_at: r.received_at,
        status: r.status,
        attempts: r.attempts,
        claimed_at: r.claimed_at,
        lease_expires_at: r.lease_expires_at,
      }));
      return Response.json({
        schema_version: API_SCHEMA_VERSION,
        claim_token: claimToken,
        lease_expires_at: leaseExpiresAt,
        items,
      });
    }
    if (req.method === "POST" && url.pathname === "/ack") {
      await ensureSchema(env);
      const parsedBody = await readJsonObjectBody(req);
      if (!parsedBody.ok) return apiError(400, "invalid_body", "request body must be a JSON object");
      const checked = validateKeyBatch(parsedBody.body);
      if (!checked.ok) return apiError(400, checked.code, checked.message);
      const { entries, claimToken } = checked;
      const nowIso = new Date().toISOString();
      const validIds = entries.filter(e => e.valid).map(e => e.id);
      let ackedIds = new Set();
      let rowsById = new Map();
      if (validIds.length > 0) {
        const idsJson = JSON.stringify(validIds);
        const updated = await env.DB.prepare(
          `UPDATE queue
           SET status = 'done', acked_at = ?, lease_expires_at = NULL
           WHERE update_id IN (SELECT value FROM json_each(?)) AND status = 'claimed' AND claim_token = ?
           RETURNING update_id`
        ).bind(nowIso, idsJson, claimToken).all();
        ackedIds = new Set((updated.results ?? []).map(r => r.update_id));
        const selected = await env.DB.prepare(
          `SELECT update_id, status, claim_token FROM queue
           WHERE update_id IN (SELECT value FROM json_each(?))`
        ).bind(idsJson).all();
        rowsById = new Map((selected.results ?? []).map(r => [r.update_id, r]));
      }
      const results = [];
      for (const entry of entries) {
        if (!entry.valid) {
          results.push(rejectedResult(entry.key, entry.reason, null));
          continue;
        }
        if (ackedIds.has(entry.id)) {
          results.push({ key: entry.key, outcome: "acked", status: "done" });
          continue;
        }
        const cls = classifyUnchangedRow(rowsById.get(entry.id), claimToken);
        results.push(cls.outcome === "already_done"
          ? { key: entry.key, outcome: "already_done", status: "done" }
          : rejectedResult(entry.key, cls.reason, cls.status));
      }
      const acknowledged = results.filter(r => r.outcome === "acked").map(r => r.key);
      const alreadyDone = results.filter(r => r.outcome === "already_done").map(r => r.key);
      const rejected = results
        .filter(r => r.outcome === "rejected")
        .map(r => ({ key: r.key, reason: r.reason, status: r.status }));
      return Response.json({
        schema_version: API_SCHEMA_VERSION,
        ok: true,
        acknowledged,
        already_done: alreadyDone,
        rejected,
        results,
      });
    }
    if (req.method === "POST" && url.pathname === "/fail") {
      await ensureSchema(env);
      const parsedBody = await readJsonObjectBody(req);
      if (!parsedBody.ok) return apiError(400, "invalid_body", "request body must be a JSON object");
      const body = parsedBody.body;
      const checked = validateKeyBatch(body);
      if (!checked.ok) return apiError(400, checked.code, checked.message);
      const err = body.error;
      if (!err || typeof err !== "object" || Array.isArray(err)) {
        return apiError(400, "invalid_error", "error object is required");
      }
      if (typeof err.code !== "string" || err.code.length === 0) {
        return apiError(400, "invalid_error", "error.code must be a non-empty string");
      }
      if (typeof err.message !== "string") {
        return apiError(400, "invalid_error", "error.message must be a string");
      }
      if (err.retry_after !== undefined &&
          (typeof err.retry_after !== "number" || !Number.isFinite(err.retry_after) ||
           err.retry_after < 0 || !Number.isFinite(new Date(Date.now() + err.retry_after * 1000).getTime()))) {
        return apiError(400, "invalid_error", "error.retry_after must be a valid finite number of seconds");
      }
      if (err.retryable !== undefined && typeof err.retryable !== "boolean") {
        return apiError(400, "invalid_error", "error.retryable must be a boolean");
      }
      const { entries, claimToken } = checked;
      const { maxAttempts } = cfg(env);
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const permanent = PERMANENT_ERROR_CODES.has(err.code);
      const retryAfter = err.retry_after === undefined ? null : err.retry_after;
      const normalizedError = {
        code: err.code,
        message: err.message,
        retryable: !permanent,
        at: nowIso,
      };
      const normalizedErrorJson = JSON.stringify(normalizedError);
      const deadErrorJson = JSON.stringify({ ...normalizedError, retryable: false });
      const validIds = entries.filter(e => e.valid).map(e => e.id);
      let rowsById = new Map();
      if (validIds.length > 0) {
        const idsJson = JSON.stringify(validIds);
        const selected = await env.DB.prepare(
          `SELECT update_id, status, claim_token, attempts FROM queue
           WHERE update_id IN (SELECT value FROM json_each(?))`
        ).bind(idsJson).all();
        rowsById = new Map((selected.results ?? []).map(r => [r.update_id, r]));
      }
      const results = new Array(entries.length);
      const plans = [];
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry.valid) {
          results[i] = rejectedResult(entry.key, entry.reason, null);
          continue;
        }
        const row = rowsById.get(entry.id);
        if (!row) {
          results[i] = rejectedResult(entry.key, "not_found", null);
          continue;
        }
        if (row.status === "claimed" && row.claim_token === claimToken) {
          if (permanent || row.attempts >= maxAttempts) {
            plans.push({
              index: i, key: entry.key, id: entry.id, kind: "dead",
              stmt: env.DB.prepare(
                `UPDATE queue
                 SET status = 'dead', dead_at = ?, last_error = ?, lease_expires_at = NULL, next_attempt_at = NULL
                 WHERE update_id = ? AND status = 'claimed' AND claim_token = ?`
              ).bind(nowIso, deadErrorJson, entry.id, claimToken),
            });
          } else {
            const nextAttemptAt = retryAfter !== null
              ? new Date(nowMs + retryAfter * 1000).toISOString()
              : nextBackoffIso(row.attempts, nowMs);
            plans.push({
              index: i, key: entry.key, id: entry.id, kind: "retried",
              attempts: row.attempts, nextAttemptAt,
              stmt: env.DB.prepare(
                `UPDATE queue
                 SET status = 'pending', next_attempt_at = ?, last_error = ?, lease_expires_at = NULL, claim_token = NULL
                 WHERE update_id = ? AND status = 'claimed' AND claim_token = ?`
              ).bind(nextAttemptAt, normalizedErrorJson, entry.id, claimToken),
            });
          }
          continue;
        }
        const cls = classifyFailRow(row, claimToken);
        results[i] = rejectedResult(entry.key, cls.reason, cls.status);
      }
      if (plans.length > 0) {
        const batchResults = await env.DB.batch(plans.map(p => p.stmt));
        const recheck = [];
        plans.forEach((plan, idx) => {
          const changes = batchResults?.[idx]?.meta?.changes ?? 0;
          if (changes > 0) {
            results[plan.index] = plan.kind === "dead"
              ? { key: plan.key, outcome: "dead", status: "dead" }
              : {
                  key: plan.key, outcome: "retried", status: "pending",
                  attempts: plan.attempts, next_attempt_at: plan.nextAttemptAt,
                };
          } else {
            recheck.push(plan);
          }
        });
        if (recheck.length > 0) {
          const ids = recheck.map(p => p.id);
          const fresh = await env.DB.prepare(
            `SELECT update_id, status, claim_token FROM queue
             WHERE update_id IN (SELECT value FROM json_each(?))`
          ).bind(JSON.stringify(ids)).all();
          const freshById = new Map((fresh.results ?? []).map(r => [r.update_id, r]));
          for (const plan of recheck) {
            const cls = classifyFailRow(freshById.get(plan.id), claimToken);
            results[plan.index] = rejectedResult(plan.key, cls.reason, cls.status);
          }
        }
      }
      const retried = results.filter(r => r?.outcome === "retried").map(r => r.key);
      const dead = results.filter(r => r?.outcome === "dead").map(r => r.key);
      const rejected = results
        .filter(r => r?.outcome === "rejected")
        .map(r => ({ key: r.key, reason: r.reason, status: r.status }));
      return Response.json({
        schema_version: API_SCHEMA_VERSION,
        ok: true,
        retried,
        dead,
        rejected,
        results,
      });
    }
  return null;
}
