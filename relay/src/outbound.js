import { cfg } from "./config.js";
import { tgRequest } from "./telegram.js";
import { nextBackoffIso } from "./queue.js";
import { parseJsonOrNull, outboundItemJson } from "./util.js";

export const OUTBOUND_LEASE_SECONDS = 300;
export const OUTBOUND_MEDIA_TYPES = new Set(["photo", "document", "video", "audio", "voice", "animation"]);
export const OUTBOUND_INVALID_PAYLOAD_PATTERNS = [
  "message text is empty",
  "text must be non-empty",
  "chat_id is empty",
  "message is too long",
  "can't parse entities",
  "can't find end of the entity",
  "unsupported parse_mode",
  "parse_mode",
  "message identifier is not specified",
];

export function validateOutboundBody(body, env) {
  const key = body.idempotency_key;
  if (typeof key !== "string" || key.length === 0 || key.length > 200) {
    return { ok: false, code: "invalid_idempotency_key", message: "idempotency_key must be a non-empty string of at most 200 characters" };
  }
  const type = body.type;
  if (typeof type !== "string" || type.length === 0) {
    return { ok: false, code: "invalid_type", message: "type is required" };
  }
  if (OUTBOUND_MEDIA_TYPES.has(type)) {
    return { ok: false, code: "media_via_connector", message: "media types must be sent via the Telegram connector" };
  }
  if (type !== "text" && type !== "edit") {
    return { ok: false, code: "invalid_type", message: "type must be text or edit" };
  }
  const text = body.text;
  if (typeof text !== "string" || text.length === 0 || text.length > 4096) {
    return { ok: false, code: "invalid_text", message: "text is required and must be a non-empty string of at most 4096 characters" };
  }
  let correlationId = null;
  if (body.correlation_id !== undefined && body.correlation_id !== null) {
    if (typeof body.correlation_id !== "string") {
      return { ok: false, code: "invalid_correlation_id", message: "correlation_id must be a string" };
    }
    correlationId = body.correlation_id;
  } else {
    const match = /^u:([1-9]\d*):/.exec(key);
    if (match) correlationId = `u:${match[1]}`;
  }
  let chatIdRaw = body.chat_id;
  if (chatIdRaw === undefined || chatIdRaw === null) chatIdRaw = env.OWNER_ID;
  let chatId;
  if (typeof chatIdRaw === "number" && Number.isSafeInteger(chatIdRaw)) {
    chatId = String(chatIdRaw);
  } else if (typeof chatIdRaw === "string" && chatIdRaw.length > 0 && chatIdRaw.length <= 100) {
    chatId = chatIdRaw;
  } else {
    return { ok: false, code: "invalid_chat_id", message: "chat_id must be an integer or non-empty string" };
  }
  let parseMode = "HTML";
  if (body.parse_mode === null) {
    parseMode = null;
  } else if (body.parse_mode !== undefined) {
    if (typeof body.parse_mode !== "string" || body.parse_mode.length === 0 || body.parse_mode.length > 64) {
      return { ok: false, code: "invalid_parse_mode", message: "parse_mode must be a non-empty string" };
    }
    parseMode = body.parse_mode;
  }
  let replyMarkup = null;
  if (body.reply_markup !== undefined && body.reply_markup !== null) {
    if (typeof body.reply_markup !== "object" || Array.isArray(body.reply_markup)) {
      return { ok: false, code: "invalid_reply_markup", message: "reply_markup must be a JSON object" };
    }
    replyMarkup = JSON.stringify(body.reply_markup);
  }
  let messageId = null;
  if (type === "edit") {
    if (!Number.isInteger(body.message_id) || body.message_id <= 0) {
      return { ok: false, code: "invalid_message_id", message: "message_id is required for edit items and must be a positive integer" };
    }
    messageId = body.message_id;
  }
  let replyToMessageId = null;
  if (type === "text" && body.reply_to_message_id !== undefined && body.reply_to_message_id !== null) {
    if (!Number.isInteger(body.reply_to_message_id) || body.reply_to_message_id <= 0) {
      return { ok: false, code: "invalid_reply_to_message_id", message: "reply_to_message_id must be a positive integer" };
    }
    replyToMessageId = body.reply_to_message_id;
  }
  let scheduledFor = null;
  const rawSendAt = body.send_at;
  if (type === "edit" && rawSendAt !== undefined && rawSendAt !== null) {
    return { ok: false, code: "send_at_not_supported", message: "send_at is supported only for text outbound items" };
  }
  if (rawSendAt !== undefined && rawSendAt !== null) {
    if (typeof rawSendAt !== "string" || rawSendAt.trim().length === 0) {
      return { ok: false, code: "invalid_send_at", message: "send_at must be an ISO datetime string" };
    }
    const parsedMs = Date.parse(rawSendAt);
    if (!Number.isFinite(parsedMs)) {
      return { ok: false, code: "invalid_send_at", message: "send_at must be an ISO datetime string" };
    }
    scheduledFor = new Date(parsedMs).toISOString();
  }
  return {
    ok: true,
    value: {
      idempotency_key: key,
      correlation_id: correlationId,
      type,
      chat_id: chatId,
      text,
      message_id: messageId,
      parse_mode: parseMode,
      reply_markup: replyMarkup,
      reply_to_message_id: replyToMessageId,
      scheduled_for: scheduledFor,
      supersede_key: type === "edit" ? `card:${chatId}:${messageId}` : null,
    },
  };
}

export async function createOutboundItem(env, value, nowIso) {
  const id = crypto.randomUUID();
  const insert = env.DB.prepare(
    `INSERT INTO outbound (
       id, idempotency_key, correlation_id, type, chat_id, text, message_id, parse_mode,
       reply_markup, reply_to_message_id, status, origin, supersede_key, attempts,
       scheduled_for, next_attempt_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'api', ?, 0, ?, ?, ?, ?)
     ON CONFLICT(idempotency_key) DO NOTHING`
  ).bind(
    id, value.idempotency_key, value.correlation_id, value.type, value.chat_id, value.text,
    value.message_id, value.parse_mode, value.reply_markup, value.reply_to_message_id,
    value.supersede_key, value.scheduled_for ?? null, value.scheduled_for ?? null, nowIso, nowIso
  );
  let inserted = false;
  if (value.supersede_key) {
    // Same D1 batch/transaction: only supersede older pending edits when this insert won.
    const supersede = env.DB.prepare(
      `UPDATE outbound
       SET status = 'superseded', updated_at = ?, claim_token = NULL, lease_expires_at = NULL, next_attempt_at = NULL
       WHERE supersede_key = ? AND status = 'pending' AND id != ?
         AND EXISTS (SELECT 1 FROM outbound WHERE id = ?)`
    ).bind(nowIso, value.supersede_key, id, id);
    const results = await env.DB.batch([insert, supersede]);
    inserted = (results?.[0]?.meta?.changes ?? 0) > 0;
  } else {
    const res = await insert.run();
    inserted = (res?.meta?.changes ?? 0) > 0;
  }
  if (inserted) return { duplicate: false, id };
  const existing = await env.DB.prepare(
    "SELECT * FROM outbound WHERE idempotency_key = ?"
  ).bind(value.idempotency_key).first();
  return { duplicate: true, existing };
}

export async function readOutboundItem(env, id) {
  const row = await env.DB.prepare("SELECT * FROM outbound WHERE id = ?").bind(id).first();
  return row ? outboundItemJson(row) : null;
}

export async function finalizeRetryableOutbound(env, row, claimToken, error, retryAfterSeconds, maxAttempts, baseMs, nowIso) {
  const errorJson = JSON.stringify(error);
  if (row.attempts >= maxAttempts) {
    const deadErrorJson = JSON.stringify({ ...error, retryable: false });
    await env.DB.prepare(
      `UPDATE outbound
       SET status = 'dead', dead_at = ?, error = ?, updated_at = ?,
           claim_token = NULL, lease_expires_at = NULL, next_attempt_at = NULL
       WHERE id = ? AND status = 'pending' AND claim_token = ?`
    ).bind(nowIso, deadErrorJson, nowIso, row.id, claimToken).run();
  } else {
    const nextAttemptAt = retryAfterSeconds !== null && retryAfterSeconds !== undefined
      ? new Date(baseMs + retryAfterSeconds * 1000).toISOString()
      : nextBackoffIso(row.attempts, baseMs);
    await env.DB.prepare(
      `UPDATE outbound
       SET status = 'pending', next_attempt_at = ?, error = ?, updated_at = ?,
           claim_token = NULL, lease_expires_at = NULL
       WHERE id = ? AND status = 'pending' AND claim_token = ?`
    ).bind(nextAttemptAt, errorJson, nowIso, row.id, claimToken).run();
  }
  return readOutboundItem(env, row.id);
}

export async function deliverOutboundItem(env, id, nowIso = new Date().toISOString()) {
  const nowMs = Date.parse(nowIso);
  const baseMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const claimToken = crypto.randomUUID();
  const leaseExpiresAt = new Date(baseMs + OUTBOUND_LEASE_SECONDS * 1000).toISOString();
  const claimed = await env.DB.prepare(
    `UPDATE outbound
     SET claim_token = ?, claimed_at = ?, lease_expires_at = ?, attempts = attempts + 1, updated_at = ?
     WHERE id = ? AND status = 'pending'
       AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
       AND claim_token IS NULL
     RETURNING id, idempotency_key, correlation_id, type, chat_id, text, message_id, parse_mode,
               reply_markup, reply_to_message_id, supersede_key, status, outcome, origin, attempts,
               error, telegram_message_id, created_at, delivered_at, dead_at`
  ).bind(claimToken, nowIso, leaseExpiresAt, nowIso, id, nowIso).all();
  const row = claimed?.results?.[0];
  if (!row) return null;

  const { outboundMaxAttempts } = cfg(env);
  const method = row.type === "edit" ? "editMessageText" : "sendMessage";
  const params = { chat_id: row.chat_id, text: row.text };
  if (row.type === "edit") params.message_id = row.message_id;
  if (row.parse_mode !== null && row.parse_mode !== undefined) params.parse_mode = row.parse_mode;
  if (row.reply_markup) {
    const parsedMarkup = parseJsonOrNull(row.reply_markup);
    if (parsedMarkup) params.reply_markup = parsedMarkup;
  }
  if (row.type === "text" && row.reply_to_message_id !== null && row.reply_to_message_id !== undefined) {
    params.reply_to_message_id = row.reply_to_message_id;
  }

  const result = await tgRequest(env, method, params);
  const httpStatus = result.httpStatus;
  const description = typeof result.body?.description === "string" ? result.body.description : null;
  const lowerDescription = (description ?? "").toLowerCase();

  // No HTTP response (network error, timeout, or broken body read).
  if (result.networkError || httpStatus === null) {
    if (row.type === "text") {
      const error = {
        code: "ambiguous_send",
        message: "Telegram send may have been delivered; not retrying automatically",
        retryable: false,
        at: nowIso,
      };
      await env.DB.prepare(
        `UPDATE outbound
         SET status = 'uncertain', error = ?, updated_at = ?,
             claim_token = NULL, lease_expires_at = NULL, next_attempt_at = NULL
         WHERE id = ? AND status = 'pending' AND claim_token = ?`
      ).bind(JSON.stringify(error), nowIso, id, claimToken).run();
      return readOutboundItem(env, id);
    }
    const error = {
      code: "network_error",
      message: description ?? "telegram request failed",
      retryable: true,
      at: nowIso,
    };
    return finalizeRetryableOutbound(env, row, claimToken, error, null, outboundMaxAttempts, baseMs, nowIso);
  }

  // Success.
  if (httpStatus >= 200 && httpStatus < 300 && result.body?.ok !== false) {
    const messageId = Number.isInteger(result.body?.result?.message_id) ? result.body.result.message_id : null;
    await env.DB.prepare(
      `UPDATE outbound
       SET status = 'delivered', outcome = 'delivered', error = NULL,
           telegram_message_id = ?, delivered_at = ?, updated_at = ?,
           claim_token = NULL, lease_expires_at = NULL, next_attempt_at = NULL
       WHERE id = ? AND status = 'pending' AND claim_token = ?`
    ).bind(messageId, nowIso, nowIso, id, claimToken).run();
    return readOutboundItem(env, id);
  }

  // Narrow edit special case: desired state already reached.
  if (row.type === "edit" && httpStatus === 400 && lowerDescription.includes("message is not modified")) {
    await env.DB.prepare(
      `UPDATE outbound
       SET status = 'delivered', outcome = 'already_applied', error = NULL,
           telegram_message_id = ?, delivered_at = ?, updated_at = ?,
           claim_token = NULL, lease_expires_at = NULL, next_attempt_at = NULL
       WHERE id = ? AND status = 'pending' AND claim_token = ?`
    ).bind(row.message_id ?? null, nowIso, nowIso, id, claimToken).run();
    return readOutboundItem(env, id);
  }

  // HTTP 429: honour Telegram retry_after when numeric and valid, else backoff.
  if (httpStatus === 429) {
    const retryAfterRaw = result.body?.parameters?.retry_after;
    const validRetryAfter = typeof retryAfterRaw === "number" && Number.isFinite(retryAfterRaw) && retryAfterRaw >= 0;
    const error = {
      code: "rate_limited",
      message: description ?? "Too Many Requests",
      retryable: true,
      at: nowIso,
    };
    if (validRetryAfter) error.retry_after = retryAfterRaw;
    return finalizeRetryableOutbound(
      env, row, claimToken, error, validRetryAfter ? retryAfterRaw : null,
      outboundMaxAttempts, baseMs, nowIso
    );
  }

  // Other 4xx: known permanent allowlist codes dead-letter immediately; all others retry.
  if (httpStatus >= 400 && httpStatus < 500) {
    let permanentCode = null;
    if (lowerDescription.includes("chat not found")) permanentCode = "chat_not_found";
    else if (lowerDescription.includes("bot was blocked") || lowerDescription.includes("bot was kicked")) permanentCode = "bot_blocked";
    else if (
      lowerDescription.includes("invalid") ||
      OUTBOUND_INVALID_PAYLOAD_PATTERNS.some(pattern => lowerDescription.includes(pattern))
    ) permanentCode = "invalid_payload";
    if (permanentCode) {
      const error = {
        code: permanentCode,
        message: description ?? `Telegram returned HTTP ${httpStatus}`,
        retryable: false,
        at: nowIso,
      };
      await env.DB.prepare(
        `UPDATE outbound
         SET status = 'dead', dead_at = ?, error = ?, updated_at = ?,
             claim_token = NULL, lease_expires_at = NULL, next_attempt_at = NULL
         WHERE id = ? AND status = 'pending' AND claim_token = ?`
      ).bind(nowIso, JSON.stringify(error), nowIso, id, claimToken).run();
      return readOutboundItem(env, id);
    }
    const error = {
      code: "telegram_client_error",
      message: description ?? `Telegram returned HTTP ${httpStatus}`,
      retryable: true,
      at: nowIso,
    };
    return finalizeRetryableOutbound(env, row, claimToken, error, null, outboundMaxAttempts, baseMs, nowIso);
  }

  // HTTP 5xx (and any other unexpected status): retry with backoff until the cap.
  const error = {
    code: httpStatus >= 500 ? "telegram_server_error" : "telegram_http_error",
    message: description ?? `Telegram returned HTTP ${httpStatus}`,
    retryable: true,
    at: nowIso,
  };
  return finalizeRetryableOutbound(env, row, claimToken, error, null, outboundMaxAttempts, baseMs, nowIso);
}

