import { API_SCHEMA_VERSION, ACTION_STATUSES, cfg } from "./config.js";
import {
  apiError, actionJson, sha256Hex, constantTimeStringEqual,
  telegramPassthroughJson, readJsonObjectBody, WAKE_KEY_HASH_RE,
  parseJsonOrNull,
} from "./util.js";
import { tg } from "./telegram.js";
import { storeCache } from "./cache.js";
import {
  getSetting, setSetting, deleteSetting, readPauseState, pausedQueueFilter,
} from "./settings.js";
import { ensureSchema } from "./schema.js";
import { reapExpiredQueueLeases } from "./queue.js";
import { buildTrace, buildDoctor, buildStatus } from "./ops.js";
import { fpLoadSessions, fpLoadPending } from "./fastpath-store.js";
import { fpSyncSessions } from "./fastpath-sync.js";
import { fpSyncPending } from "./fastpath-actions.js";

export async function handleWakeCheck(req, env) {
      const presented = req.headers.get("X-Muse-Wake-Key");
      if (typeof presented !== "string" || presented.length === 0) {
        return apiError(403, "forbidden", "Forbidden");
      }
      await ensureSchema(env);
      const storedHash = await getSetting(env, "wake_key_hash");
      if (typeof storedHash !== "string" || !WAKE_KEY_HASH_RE.test(storedHash)) {
        return apiError(403, "forbidden", "Forbidden");
      }
      const presentedHash = await sha256Hex(presented);
      if (!constantTimeStringEqual(presentedHash, storedHash)) {
        return apiError(403, "forbidden", "Forbidden");
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      await reapExpiredQueueLeases(env, nowIso);
      let pauseState;
      try {
        pauseState = await readPauseState(env);
      } catch {
        return apiError(503, "pause_state_unavailable", "Pause state is unavailable");
      }
      const { maxAttempts, wakeRetrySeconds } = cfg(env);
      const wakeCutoffIso = new Date(nowMs - wakeRetrySeconds * 1000).toISOString();
      const pauseFilter = pauseState.paused ? pausedQueueFilter(env) : { where: "", params: [] };
      const updated = await env.DB.prepare(
        `UPDATE queue
         SET wake_at = ?
         WHERE update_id IN (
           SELECT update_id FROM queue
           WHERE status = 'pending'
             AND attempts < ?
             AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
             AND (wake_at IS NULL OR wake_at <= ?)
             ${pauseFilter.where}
           ORDER BY update_id ASC
           LIMIT 100
         )
         RETURNING update_id`
      ).bind(nowIso, maxAttempts, nowIso, wakeCutoffIso, ...pauseFilter.params).all();
      return Response.json({
        schema_version: API_SCHEMA_VERSION,
        wake: (updated?.results?.length ?? 0) > 0,
      });
}

export async function handleOpsRoutes(req, env, url) {
    if (req.method === "POST" && url.pathname === "/wake-key") {
      await ensureSchema(env);
      const parsedBody = await readJsonObjectBody(req);
      if (!parsedBody.ok) return apiError(400, "invalid_body", "request body must be a JSON object");
      const hash = parsedBody.body.hash;
      if (typeof hash !== "string" || !WAKE_KEY_HASH_RE.test(hash)) {
        return apiError(400, "invalid_hash", "hash must be exactly 64 lowercase hex characters");
      }
      const nowIso = new Date().toISOString();
      await setSetting(env, "wake_key_hash", hash, nowIso);
      await setSetting(env, "wake_key_updated_at", nowIso, nowIso);
      return Response.json({ schema_version: API_SCHEMA_VERSION, ok: true });
    }
    if (req.method === "DELETE" && url.pathname === "/wake-key") {
      await ensureSchema(env);
      await deleteSetting(env, "wake_key_hash");
      await deleteSetting(env, "wake_key_updated_at");
      return Response.json({ schema_version: API_SCHEMA_VERSION, ok: true });
    }
    if (req.method === "GET" && url.pathname === "/doctor") {
      try {
        await ensureSchema(env);
      } catch {
        // buildDoctor reports schema/D1 failures as checks instead of throwing.
      }
      return Response.json(await buildDoctor(env, url.origin));
    }
    if (req.method === "POST" && url.pathname === "/action") {
      await ensureSchema(env);
      const parsedBody = await readJsonObjectBody(req);
      if (!parsedBody.ok) return apiError(400, "invalid_body", "request body must be a JSON object");
      const body = parsedBody.body;
      if (!Number.isSafeInteger(body.update_id) || body.update_id <= 0) {
        return apiError(400, "invalid_update_id", "update_id must be a positive integer");
      }
      if (typeof body.action_key !== "string" || body.action_key.trim().length === 0 || body.action_key.length > 200) {
        return apiError(400, "invalid_action_key", "action_key must be a non-empty string of at most 200 characters");
      }
      if (typeof body.status !== "string" || !ACTION_STATUSES.has(body.status)) {
        return apiError(400, "invalid_action_status", "status must be started, succeeded, failed, or unknown");
      }
      let detail = null;
      if (body.detail !== undefined && body.detail !== null) {
        if (typeof body.detail !== "string" || body.detail.length > 2000) {
          return apiError(400, "invalid_detail", "detail must be a string of at most 2000 characters");
        }
        detail = body.detail;
      }
      const nowIso = new Date().toISOString();
      const saved = await env.DB.prepare(
        `INSERT INTO actions (update_id, action_key, status, detail, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(update_id, action_key) DO UPDATE SET
           status = excluded.status,
           detail = excluded.detail,
           updated_at = excluded.updated_at
         RETURNING update_id, action_key, status, detail, created_at, updated_at`
      ).bind(body.update_id, body.action_key, body.status, detail, nowIso, nowIso).all();
      const row = saved?.results?.[0];
      return Response.json({
        schema_version: API_SCHEMA_VERSION,
        ok: true,
        action: actionJson(row),
      });
    }
    if (req.method === "GET" && url.pathname === "/actions") {
      await ensureSchema(env);
      const updateRaw = url.searchParams.get("update_id");
      if (typeof updateRaw !== "string" || !/^[1-9]\d*$/.test(updateRaw) || !Number.isSafeInteger(Number(updateRaw))) {
        return apiError(400, "invalid_update_id", "update_id query parameter must be a positive integer");
      }
      const actionKey = url.searchParams.get("action_key");
      if (actionKey !== null && (actionKey.length === 0 || actionKey.length > 200)) {
        return apiError(400, "invalid_action_key", "action_key must be 1-200 characters");
      }
      const updateId = Number(updateRaw);
      const { results } = actionKey === null
        ? await env.DB.prepare(
            `SELECT update_id, action_key, status, detail, created_at, updated_at
             FROM actions WHERE update_id = ? ORDER BY updated_at ASC, action_key ASC LIMIT 200`
          ).bind(updateId).all()
        : await env.DB.prepare(
            `SELECT update_id, action_key, status, detail, created_at, updated_at
             FROM actions WHERE update_id = ? AND action_key = ? LIMIT 1`
          ).bind(updateId, actionKey).all();
      return Response.json({
        schema_version: API_SCHEMA_VERSION,
        ok: true,
        actions: (results ?? []).map(actionJson),
      });
    }
    if (req.method === "GET" && url.pathname === "/trace") {
      await ensureSchema(env);
      const rawKey = url.searchParams.get("key");
      const match = /^u:([1-9]\d*)$/.exec(rawKey ?? "");
      const updateId = match ? Number(match[1]) : NaN;
      if (!match || !Number.isSafeInteger(updateId)) {
        return apiError(400, "invalid_key", "key must be u:<update_id>");
      }
      const trace = await buildTrace(env, updateId);
      return Response.json({
        schema_version: API_SCHEMA_VERSION,
        ok: true,
        key: rawKey,
        ...trace,
      });
    }
    if (req.method === "POST" && url.pathname === "/setup") {
      await ensureSchema(env);
      const result = await tg(env, "setWebhook", {
        url: `${url.origin}/telegram`,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ["message", "edited_message", "callback_query", "my_chat_member", "message_reaction"],
        drop_pending_updates: false,
      });
      return Response.json(telegramPassthroughJson(result));
    }
    if (req.method === "POST" && url.pathname === "/teardown") {
      const result = await tg(env, "deleteWebhook", { drop_pending_updates: false });
      return Response.json(telegramPassthroughJson(result));
    }
    if (req.method === "GET" && url.pathname === "/queue") {
      await ensureSchema(env);
      const includeDone = url.searchParams.get("include_done") === "1";
      const { results } = await env.DB.prepare(
        `SELECT update_id, payload, ack_message_id, received_at, status, attempts,
                claimed_at, lease_expires_at, next_attempt_at, last_error, acked_at, dead_at,
                stale_notified_at, dead_notified_at
         FROM queue
         ${includeDone ? "" : "WHERE status != 'done'"}
         ORDER BY update_id ASC LIMIT 100`
      ).all();
      const items = (results ?? []).map(r => ({
        key: `u:${r.update_id}`,
        update_id: r.update_id,
        update: parseJsonOrNull(r.payload),
        ack_message_id: r.ack_message_id,
        received_at: r.received_at,
        status: r.status,
        attempts: r.attempts,
        claimed_at: r.claimed_at,
        lease_expires_at: r.lease_expires_at,
        next_attempt_at: r.next_attempt_at,
        last_error: parseJsonOrNull(r.last_error),
        acked_at: r.acked_at,
        dead_at: r.dead_at,
        stale_notified_at: r.stale_notified_at,
        dead_notified_at: r.dead_notified_at,
      }));
      return Response.json({ schema_version: API_SCHEMA_VERSION, ok: true, items });
    }
    if (url.pathname === "/sync/sessions" && (req.method === "GET" || req.method === "POST")) {
      await ensureSchema(env);
      if (req.method === "GET") {
        const state = await fpLoadSessions(env);
        return Response.json({ schema_version: API_SCHEMA_VERSION, ok: true,
          synced: !!state, ...(state ?? { active_id: null, next_number: null, sessions: [] }) });
      }
      const parsedBody = await readJsonObjectBody(req);
      if (!parsedBody.ok) return apiError(400, "invalid_body", "request body must be a JSON object");
      const state = await fpSyncSessions(env, parsedBody.body);
      if (!state) return apiError(400, "invalid_sessions", "sessions must be a non-empty array of {id:sN,number,title}");
      return Response.json({ schema_version: API_SCHEMA_VERSION, ok: true, synced: true, ...state });
    }
    if (url.pathname === "/sync/pending" && (req.method === "GET" || req.method === "POST")) {
      await ensureSchema(env);
      if (req.method === "GET") {
        const pending = await fpLoadPending(env);
        return Response.json({ schema_version: API_SCHEMA_VERSION, ok: true, ...pending });
      }
      const parsedBody = await readJsonObjectBody(req);
      if (!parsedBody.ok) return apiError(400, "invalid_body", "request body must be a JSON object");
      const pending = await fpSyncPending(env, parsedBody.body);
      if (!pending) return apiError(400, "invalid_pending", "actions must be an object of pending actions");
      return Response.json({ schema_version: API_SCHEMA_VERSION, ok: true, ...pending });
    }
    if (req.method === "GET" && url.pathname === "/status") {
      await ensureSchema(env);
      return Response.json(await buildStatus(env));
    }
    if (req.method === "POST" && url.pathname === "/cache") {
      await ensureSchema(env);
      const body = await req.json().catch(() => null);
      const { key, text, reply_markup, ttl_seconds } = body && typeof body === "object" ? body : {};
      const ttl = ttl_seconds === undefined ? 86400 : ttl_seconds;
      const invalid =
        typeof key !== "string" || !/^[a-z0-9_-]{1,40}$/.test(key) ||
        typeof text !== "string" ||
        (reply_markup !== undefined && reply_markup !== null &&
          (typeof reply_markup !== "object" || Array.isArray(reply_markup))) ||
        !Number.isInteger(ttl) || ttl < 60 || ttl > 604800;
      if (invalid) {
        return Response.json({ schema_version: API_SCHEMA_VERSION, ok: false, error: "invalid cache payload" }, { status: 400 });
      }
      const expiresAt = await storeCache(env, key, text, reply_markup, ttl);
      return Response.json({ schema_version: API_SCHEMA_VERSION, ok: true, expires_at: expiresAt });
    }
  return null;
}
