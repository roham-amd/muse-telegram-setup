// Instant-ack relay for @YOUR_BOT_USERNAME
// Telegram webhook -> this Worker (instant ack/menu) -> D1 queue -> Muse polls queue every minute.
// Secrets: BOT_TOKEN, WEBHOOK_SECRET, RELAY_API_KEY. Binding: D1 database DB. Var: OWNER_ID.

const MENU = {
  inline_keyboard: [
    [{ text: "📅 Today", callback_data: "menu:today" }, { text: "✓ Tasks", callback_data: "menu:tasks" }],
    [{ text: "💬 Chats", callback_data: "menu:chats" }, { text: "🔐 Approvals", callback_data: "menu:pending" }],
    [{ text: "● Status", callback_data: "menu:status" }, { text: "＋ New chat", callback_data: "menu:newchat" }],
  ],
};

export async function tgRequest(env, method, params, timeoutMs = 10000) {
  const controller = new AbortController();
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("telegram request timed out"));
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      (async () => {
        const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(params),
          signal: controller.signal,
        });
        let raw;
        try {
          raw = await r.text();
        } catch {
          // A stalled or broken response body is a network failure, not an HTTP response.
          return { httpStatus: null, body: null, networkError: true };
        }
        let body = null;
        try {
          const parsed = JSON.parse(raw);
          body = parsed && typeof parsed === "object" ? parsed : null;
        } catch {
          body = null;
        }
        return { httpStatus: r.status, body, networkError: false };
      })(),
      timeout,
    ]);
  } catch {
    return { httpStatus: null, body: null, networkError: true };
  } finally {
    clearTimeout(timer);
  }
}

export async function tg(env, method, params) {
  const { body } = await tgRequest(env, method, params);
  return body ?? { ok: false };
}

export function normalizeCommand(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const token = trimmed.split(/\s+/)[0].slice(1);
  const bare = token.split("@")[0].toLowerCase();
  return bare || null;
}

export function commandForText(text) {
  const command = normalizeCommand(text);
  if (command) return command;
  if (typeof text === "string" && text.trim().toLowerCase() === "● status") return "status";
  return null;
}

const SCREEN_LABELS = new Map([
  ["📅 today", "today"],
  ["✓ tasks", "tasks"],
  ["💬 chats", "chats"],
  ["🔐 approvals", "pending"],
  ["● status", "status"],
]);

export function screenCacheKey(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  const command = normalizeCommand(trimmed);
  if (command && ["today", "tasks", "chats", "pending", "status"].includes(command)) return command;
  return SCREEN_LABELS.get(trimmed.toLowerCase()) ?? null;
}

export async function lookupCache(env, key) {
  const row = await env.DB.prepare("SELECT value, expires_at FROM cache WHERE key = ?").bind(key).first();
  if (!row || !row.expires_at || !(Date.parse(row.expires_at) > Date.now())) return null;
  try {
    const parsed = JSON.parse(row.value);
    if (!parsed || typeof parsed.text !== "string") return null;
    return { text: parsed.text, reply_markup: parsed.reply_markup ?? null };
  } catch {
    return null;
  }
}

export async function storeCache(env, key, text, replyMarkup, ttlSeconds = 86400) {
  const now = new Date();
  const updatedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();
  await env.DB.prepare(
    `INSERT INTO cache (key, value, updated_at, expires_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, expires_at = excluded.expires_at`
  ).bind(key, JSON.stringify({ text, reply_markup: replyMarkup ?? null }), updatedAt, expiresAt).run();
  return expiresAt;
}

function senderOf(u) {
  return u.message?.from ?? u.edited_message?.from ?? u.callback_query?.from
    ?? u.my_chat_member?.from ?? u.message_reaction?.user ?? null;
}
function chatOf(u) {
  return u.message?.chat ?? u.edited_message?.chat ?? u.callback_query?.message?.chat
    ?? u.my_chat_member?.chat ?? u.message_reaction?.chat ?? null;
}

const API_SCHEMA_VERSION = 1;
const WORKER_VERSION = "1.2.0";
const CRON_STALE_AFTER_SECONDS = 180;
const ACTION_STATUSES = new Set(["started", "succeeded", "failed", "unknown"]);

const DEFAULTS = {
  CLAIM_LEASE_SECONDS: 1800,
  MAX_ATTEMPTS: 3,
  STALE_AFTER_SECONDS: 600,
  RETENTION_DAYS: 7,
  DEAD_RETENTION_DAYS: 30,
  OUTBOUND_MAX_ATTEMPTS: 5,
  WAKE_RETRY_SECONDS: 600,
};

export function cfg(env) {
  const num = (name) => {
    const raw = env?.[name];
    if (raw === undefined || raw === null || raw === "") return DEFAULTS[name];
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : DEFAULTS[name];
  };
  return {
    claimLeaseSeconds: num("CLAIM_LEASE_SECONDS"),
    maxAttempts: num("MAX_ATTEMPTS"),
    staleAfterSeconds: num("STALE_AFTER_SECONDS"),
    retentionDays: num("RETENTION_DAYS"),
    deadRetentionDays: num("DEAD_RETENTION_DAYS"),
    outboundMaxAttempts: num("OUTBOUND_MAX_ATTEMPTS"),
    wakeRetrySeconds: num("WAKE_RETRY_SECONDS"),
  };
}

const PERMANENT_ERROR_CODES = new Set(["invalid_payload", "chat_not_found", "bot_blocked"]);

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

function parseJsonOrNull(raw) {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function leaseExpiredError(nowIso) {
  return { code: "lease_expired", message: "Claim lease expired", retryable: true, at: nowIso };
}

function apiError(status, code, message) {
  return Response.json(
    { schema_version: API_SCHEMA_VERSION, ok: false, error: { code, message } },
    { status }
  );
}

const WAKE_KEY_HASH_RE = /^[0-9a-f]{64}$/;

async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeStringEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const maxLength = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLength; i++) {
    const aCode = i < a.length ? a.charCodeAt(i) : 0;
    const bCode = i < b.length ? b.charCodeAt(i) : 0;
    diff |= aCode ^ bCode;
  }
  return diff === 0;
}

function telegramPassthroughJson(result) {
  const base = result && typeof result === "object" && !Array.isArray(result) ? { ...result } : { ok: false };
  return { ...base, schema_version: API_SCHEMA_VERSION };
}

async function readJsonObjectBody(req) {
  const text = await req.text().catch(() => "");
  if (!text.trim()) return { ok: true, body: {} };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false };
  return { ok: true, body: parsed };
}

const OUTBOUND_LEASE_SECONDS = 300;
const OUTBOUND_MEDIA_TYPES = new Set(["photo", "document", "video", "audio", "voice", "animation"]);
const OUTBOUND_INVALID_PAYLOAD_PATTERNS = [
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

function outboundItemJson(row) {
  return {
    id: row.id,
    idempotency_key: row.idempotency_key,
    correlation_id: row.correlation_id ?? null,
    type: row.type,
    status: row.status,
    outcome: row.outcome ?? null,
    origin: row.origin,
    supersede_key: row.supersede_key ?? null,
    attempts: row.attempts,
    error: parseJsonOrNull(row.error),
    telegram_message_id: row.telegram_message_id ?? null,
    scheduled_for: row.scheduled_for ?? null,
    next_attempt_at: row.next_attempt_at ?? null,
    discarded_at: row.discarded_at ?? null,
    created_at: row.created_at,
    delivered_at: row.delivered_at ?? null,
    dead_at: row.dead_at ?? null,
  };
}

function actionJson(row) {
  return {
    update_id: row.update_id,
    action_key: row.action_key,
    status: row.status,
    detail: row.detail ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function recoveryMarkup(kind, id) {
  const prefix = kind === "q" ? "rq" : "ro";
  return {
    inline_keyboard: [[
      { text: "🔁 Retry", callback_data: `${prefix}:r:${id}` },
      { text: "📋 Details", callback_data: `${prefix}:i:${id}` },
      { text: "🗑 Discard", callback_data: `${prefix}:d:${id}` },
    ]],
  };
}

function validateOutboundBody(body, env) {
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

async function createOutboundItem(env, value, nowIso) {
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

async function readOutboundItem(env, id) {
  const row = await env.DB.prepare("SELECT * FROM outbound WHERE id = ?").bind(id).first();
  return row ? outboundItemJson(row) : null;
}

async function finalizeRetryableOutbound(env, row, claimToken, error, retryAfterSeconds, maxAttempts, baseMs, nowIso) {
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

function buildQueueKeyEntries(keys) {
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

function validateKeyBatch(body) {
  const keys = body?.keys;
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 100) {
    return { ok: false, code: "invalid_keys", message: "keys must be an array of 1-100 keys" };
  }
  if (typeof body.claim_token !== "string" || body.claim_token.length === 0) {
    return { ok: false, code: "invalid_claim_token", message: "claim_token is required" };
  }
  return { ok: true, entries: buildQueueKeyEntries(keys), claimToken: body.claim_token };
}

function rejectedResult(key, reason, status) {
  return { key, outcome: "rejected", reason, status: status ?? null };
}

function classifyUnchangedRow(row, claimToken) {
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

function classifyFailRow(row, claimToken) {
  if (!row) return { outcome: "rejected", reason: "not_found", status: null };
  if (row.status === "claimed" && row.claim_token !== claimToken) {
    return { outcome: "rejected", reason: "wrong_lease", status: row.status };
  }
  return { outcome: "rejected", reason: "invalid_transition", status: row.status };
}

async function getSetting(env, key) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
  return row ? row.value : null;
}

async function setSetting(env, key, value, nowIso = new Date().toISOString()) {
  await env.DB.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
  ).bind(key, String(value), nowIso).run();
}

async function deleteSetting(env, key) {
  await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
}

const PAUSED_CONTROL_PREDICATE = "sender_id = ? AND chat_type = 'private' AND command IN ('resume','status')";

function ownerIdOf(env) {
  const ownerRaw = env.OWNER_ID;
  return typeof ownerRaw === "string" && /^-?\d+$/.test(ownerRaw) ? Number(ownerRaw) : ownerRaw;
}

function pausedQueueFilter(env) {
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

const QUEUE_COLUMN_DEFS = [
  ["status", "TEXT NOT NULL DEFAULT 'pending'"],
  ["claim_token", "TEXT"],
  ["claimed_at", "TEXT"],
  ["first_claimed_at", "TEXT"],
  ["lease_expires_at", "TEXT"],
  ["attempts", "INTEGER NOT NULL DEFAULT 0"],
  ["next_attempt_at", "TEXT"],
  ["last_error", "TEXT"],
  ["acked_at", "TEXT"],
  ["dead_at", "TEXT"],
  ["stale_notified_at", "TEXT"],
  ["dead_notified_at", "TEXT"],
  ["wake_at", "TEXT"],
  ["sender_id", "INTEGER"],
  ["chat_type", "TEXT"],
  ["command", "TEXT"],
];

const CACHE_COLUMN_DEFS = [
  ["expires_at", "TEXT"],
];

const OUTBOUND_V12_COLUMN_DEFS = [
  ["recovery_notified_at", "TEXT"],
  ["scheduled_for", "TEXT"],
  ["discarded_at", "TEXT"],
];

async function migrateV12(env) {
  await addMissingColumns(env, "queue", [["first_claimed_at", "TEXT"]]);
  await addMissingColumns(env, "outbound", OUTBOUND_V12_COLUMN_DEFS);
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS actions (
      update_id INTEGER NOT NULL,
      action_key TEXT NOT NULL,
      status TEXT NOT NULL,
      detail TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (update_id, action_key)
    )`
  ).run();
  await env.DB.prepare(
    "CREATE INDEX IF NOT EXISTS idx_actions_update ON actions(update_id, updated_at)"
  ).run();
  await env.DB.prepare(
    "CREATE INDEX IF NOT EXISTS idx_actions_status ON actions(status)"
  ).run();
}

async function addMissingColumns(env, table, defs) {
  const info = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
  const rows = info.results ?? [];
  const existing = new Set(rows.map(r => r.name));
  for (const [name, def] of defs) {
    if (existing.has(name)) continue;
    try {
      await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`).run();
    } catch (err) {
      if (!/duplicate column/i.test(String(err?.message ?? err))) throw err;
    }
  }
}

export async function ensureSchema(env) {
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)"
  ).run();
  await ensureFastPathTables(env);
  const markerRows = await env.DB.prepare(
    "SELECT key, value FROM settings WHERE key IN ('db_schema_version', 'queue_dead_at_v1', 'relay_v12_ready')"
  ).all();
  const markers = new Map((markerRows.results ?? []).map(r => [r.key, r.value]));
  if (markers.get("db_schema_version") === String(API_SCHEMA_VERSION)) {
    // v1.1 adds queue.dead_at; upgrade already-migrated v1 databases once.
    if (markers.get("queue_dead_at_v1") !== "1") {
      await addMissingColumns(env, "queue", [["dead_at", "TEXT"]]);
      await setSetting(env, "queue_dead_at_v1", "1");
    }
    if (markers.get("relay_v12_ready") !== "1") {
      await migrateV12(env);
      await setSetting(env, "relay_v12_ready", "1");
    }
    return;
  }

  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS queue (
      update_id INTEGER PRIMARY KEY,
      payload TEXT NOT NULL,
      ack_message_id INTEGER,
      received_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      claim_token TEXT,
      claimed_at TEXT,
      first_claimed_at TEXT,
      lease_expires_at TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT,
      last_error TEXT,
      acked_at TEXT,
      dead_at TEXT,
      stale_notified_at TEXT,
      dead_notified_at TEXT,
      wake_at TEXT,
      sender_id INTEGER,
      chat_type TEXT,
      command TEXT
    )`
  ).run();

  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS outbound (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      correlation_id TEXT,
      type TEXT NOT NULL,
      chat_id TEXT,
      text TEXT,
      message_id INTEGER,
      parse_mode TEXT DEFAULT 'HTML',
      reply_markup TEXT,
      reply_to_message_id INTEGER,
      payload_ref TEXT,
      sha256 TEXT,
      size INTEGER,
      mime TEXT,
      caption TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      outcome TEXT,
      origin TEXT NOT NULL DEFAULT 'api',
      supersede_key TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT,
      claim_token TEXT,
      claimed_at TEXT,
      lease_expires_at TEXT,
      error TEXT,
      telegram_message_id INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      delivered_at TEXT,
      dead_at TEXT,
      recovery_notified_at TEXT,
      scheduled_for TEXT,
      discarded_at TEXT
    )`
  ).run();

  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS cache (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      expires_at TEXT
    )`
  ).run();

  await addMissingColumns(env, "queue", QUEUE_COLUMN_DEFS);
  await addMissingColumns(env, "cache", CACHE_COLUMN_DEFS);
  await migrateV12(env);

  await env.DB.prepare(
    `UPDATE queue
     SET sender_id = COALESCE(sender_id, CASE
           WHEN json_valid(payload) THEN
             CASE WHEN json_type(payload, '$.message.from.id') IN ('integer', 'real')
                  THEN CAST(json_extract(payload, '$.message.from.id') AS INTEGER) END
         END),
         chat_type = COALESCE(chat_type, CASE
           WHEN json_valid(payload) THEN
             CASE WHEN json_type(payload, '$.message.chat.type') = 'text'
                  THEN json_extract(payload, '$.message.chat.type') END
         END)
     WHERE sender_id IS NULL OR chat_type IS NULL`
  ).run();

  for (const sql of [
    "CREATE INDEX IF NOT EXISTS idx_queue_claim ON queue(status, next_attempt_at, update_id)",
    "CREATE INDEX IF NOT EXISTS idx_queue_lease ON queue(status, lease_expires_at)",
    "CREATE INDEX IF NOT EXISTS idx_outbound_due ON outbound(status, next_attempt_at)",
    "CREATE INDEX IF NOT EXISTS idx_outbound_supersede ON outbound(supersede_key, status)",
  ]) {
    await env.DB.prepare(sql).run();
  }

  await setSetting(env, "db_schema_version", String(API_SCHEMA_VERSION));
  await setSetting(env, "queue_dead_at_v1", "1");
  await setSetting(env, "relay_v12_ready", "1");
}

const SWEEPER_STALE_TEXT = "⏳ Still working on this — Muse hasn't finished yet. I'll update this card when it does.";
const SWEEPER_DEAD_TEXT = "⚠️ I couldn't complete this request. Check /status or try again.";
const MAINTENANCE_DELIVERY_LIMIT = 4;
const MAINTENANCE_CANDIDATE_LIMIT = 4;
const OUTBOUND_LEASE_REAP_LIMIT = 50;

function sweeperChatId(env, payloadRaw) {
  const update = parseJsonOrNull(payloadRaw);
  const chat = update
    ? (update.message?.chat ?? update.edited_message?.chat ?? update.callback_query?.message?.chat
      ?? update.my_chat_member?.chat ?? update.message_reaction?.chat ?? null)
    : null;
  if (chat && chat.id !== undefined && chat.id !== null) return String(chat.id);
  return String(env.OWNER_ID);
}

async function reapExpiredOutboundLeases(env, nowIso, nowMs) {
  const { outboundMaxAttempts } = cfg(env);
  const { results } = await env.DB.prepare(
    `SELECT id, type, attempts, claim_token FROM outbound
     WHERE status = 'pending' AND claim_token IS NOT NULL
       AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
     ORDER BY updated_at ASC LIMIT ?`
  ).bind(nowIso, OUTBOUND_LEASE_REAP_LIMIT).all();
  if (!results || results.length === 0) return 0;
  const statements = [];
  for (const row of results) {
    if (row.type === "text") {
      const error = {
        code: "ambiguous_send",
        message: "Telegram send may have been delivered; not retrying automatically",
        retryable: false,
        at: nowIso,
      };
      statements.push(env.DB.prepare(
        `UPDATE outbound
         SET status = 'uncertain', error = ?, updated_at = ?,
             claim_token = NULL, lease_expires_at = NULL, next_attempt_at = NULL
         WHERE id = ? AND status = 'pending' AND claim_token = ?`
      ).bind(JSON.stringify(error), nowIso, row.id, row.claim_token));
    } else {
      const error = {
        code: "lease_expired",
        message: "Outbound delivery lease expired",
        retryable: true,
        at: nowIso,
      };
      if (row.attempts >= outboundMaxAttempts) {
        const deadError = { ...error, retryable: false };
        statements.push(env.DB.prepare(
          `UPDATE outbound
           SET status = 'dead', dead_at = ?, error = ?, updated_at = ?,
               claim_token = NULL, lease_expires_at = NULL, next_attempt_at = NULL
           WHERE id = ? AND status = 'pending' AND claim_token = ?`
        ).bind(nowIso, JSON.stringify(deadError), nowIso, row.id, row.claim_token));
      } else {
        statements.push(env.DB.prepare(
          `UPDATE outbound
           SET status = 'pending', next_attempt_at = ?, error = ?, updated_at = ?,
               claim_token = NULL, lease_expires_at = NULL
           WHERE id = ? AND status = 'pending' AND claim_token = ?`
        ).bind(nextBackoffIso(row.attempts, nowMs), JSON.stringify(error), nowIso, row.id, row.claim_token));
      }
    }
  }
  const batchResults = await env.DB.batch(statements);
  return batchResults.reduce((sum, r) => sum + (r?.meta?.changes ?? 0), 0);
}

async function deliverDueOutbound(env, nowIso, limit = MAINTENANCE_DELIVERY_LIMIT) {
  const { results } = await env.DB.prepare(
    `SELECT id FROM outbound
     WHERE status = 'pending'
       AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
       AND claim_token IS NULL
     ORDER BY created_at ASC, id ASC
     LIMIT ?`
  ).bind(nowIso, limit).all();
  for (const row of results ?? []) {
    await deliverOutboundItem(env, row.id, nowIso);
  }
}

export async function enqueueSweeperEdit(env, { idempotencyKey, chatId, messageId, text, nowIso, replyMarkup = null }) {
  const supersedeKey = `card:${chatId}:${messageId}`;
  const id = crypto.randomUUID();
  const replyMarkupJson = replyMarkup ? JSON.stringify(replyMarkup) : null;
  const insert = env.DB.prepare(
    `INSERT OR IGNORE INTO outbound (
       id, idempotency_key, type, chat_id, text, message_id, parse_mode, reply_markup, status, origin,
       supersede_key, attempts, created_at, updated_at
     )
     SELECT ?, ?, 'edit', ?, ?, ?, NULL, ?, 'pending', 'sweeper', ?, 0, ?, ?
     WHERE NOT EXISTS (
       SELECT 1 FROM outbound
       WHERE supersede_key = ? AND origin = 'api' AND status IN ('pending', 'delivered')
     )`
  ).bind(id, idempotencyKey, chatId, text, messageId, replyMarkupJson, supersedeKey, nowIso, nowIso, supersedeKey);
  const supersede = env.DB.prepare(
    `UPDATE outbound
     SET status = 'superseded', updated_at = ?, claim_token = NULL, lease_expires_at = NULL, next_attempt_at = NULL
     WHERE supersede_key = ? AND origin = 'sweeper' AND status = 'pending' AND id != ?
       AND EXISTS (SELECT 1 FROM outbound WHERE id = ?)`
  ).bind(nowIso, supersedeKey, id, id);
  // One batch call is the common path: conditional insert + supersede in a transaction.
  const results = await env.DB.batch([insert, supersede]);
  if ((results?.[0]?.meta?.changes ?? 0) > 0) return "enqueued";

  // Only when the insert was ignored/blocked do we classify the reason in one query.
  const fallback = await env.DB.prepare(
    `SELECT
       EXISTS(SELECT 1 FROM outbound WHERE idempotency_key = ?) AS has_key,
       EXISTS(SELECT 1 FROM outbound WHERE supersede_key = ? AND origin = 'api' AND status = 'delivered') AS has_delivered,
       EXISTS(SELECT 1 FROM outbound WHERE supersede_key = ? AND origin = 'api' AND status = 'pending') AS has_pending`
  ).bind(idempotencyKey, supersedeKey, supersedeKey).first();
  if (fallback?.has_key) return "skipped";
  if (fallback?.has_delivered) return "skipped";
  if (fallback?.has_pending) return "deferred";
  // The blocking API edit may have transitioned between the batch and this
  // SELECT (or the insert was otherwise ignored); defer so the next cron run retries.
  return "deferred";
}

async function processStaleNotices(env, nowIso, nowMs, staleAfterSeconds) {
  const cutoffIso = new Date(nowMs - staleAfterSeconds * 1000).toISOString();
  const resumedAt = await getSetting(env, "resumed_at");
  if (resumedAt !== null && resumedAt > cutoffIso) return;
  const { results } = await env.DB.prepare(
    `SELECT update_id, payload, ack_message_id FROM queue
     WHERE status IN ('pending', 'claimed')
       AND ack_message_id IS NOT NULL
       AND stale_notified_at IS NULL
       AND received_at <= ?
     ORDER BY update_id ASC
     LIMIT ?`
  ).bind(cutoffIso, MAINTENANCE_CANDIDATE_LIMIT).all();
  if (!results || results.length === 0) return;
  const updates = [];
  for (const row of results) {
    const chatId = sweeperChatId(env, row.payload);
    const outcome = await enqueueSweeperEdit(env, {
      idempotencyKey: `sweep:stale:${chatId}:${row.ack_message_id}`,
      chatId,
      messageId: row.ack_message_id,
      text: SWEEPER_STALE_TEXT,
      nowIso,
    });
    if (outcome !== "deferred") {
      updates.push(env.DB.prepare(
        "UPDATE queue SET stale_notified_at = ? WHERE update_id = ? AND stale_notified_at IS NULL"
      ).bind(nowIso, row.update_id));
    }
  }
  if (updates.length > 0) await env.DB.batch(updates);
}

async function processDeadNotices(env, nowIso) {
  const { results } = await env.DB.prepare(
    `SELECT update_id, payload, ack_message_id FROM queue
     WHERE status = 'dead' AND ack_message_id IS NOT NULL AND dead_notified_at IS NULL
     ORDER BY update_id ASC
     LIMIT ?`
  ).bind(MAINTENANCE_CANDIDATE_LIMIT).all();
  if (!results || results.length === 0) return;
  const updates = [];
  for (const row of results) {
    const chatId = sweeperChatId(env, row.payload);
    const outcome = await enqueueSweeperEdit(env, {
      idempotencyKey: `sweep:dead:${row.update_id}`,
      chatId,
      messageId: row.ack_message_id,
      text: SWEEPER_DEAD_TEXT,
      replyMarkup: recoveryMarkup("q", row.update_id),
      nowIso,
    });
    if (outcome !== "deferred") {
      updates.push(env.DB.prepare(
        "UPDATE queue SET dead_notified_at = ? WHERE update_id = ? AND dead_notified_at IS NULL"
      ).bind(nowIso, row.update_id));
    }
  }
  if (updates.length > 0) await env.DB.batch(updates);
}

async function processOutboundRecoveryNotices(env, nowIso) {
  const { results } = await env.DB.prepare(
    `SELECT id, idempotency_key, correlation_id, type, status, attempts, error
     FROM outbound
     WHERE status IN ('dead', 'uncertain')
       AND recovery_notified_at IS NULL
       AND origin != 'recovery'
     ORDER BY updated_at ASC, id ASC
     LIMIT ?`
  ).bind(MAINTENANCE_CANDIDATE_LIMIT).all();
  if (!results || results.length === 0) return;
  for (const row of results) {
    const error = parseJsonOrNull(row.error);
    const heading = row.status === "uncertain"
      ? "⚠️ <b>Outbound delivery uncertain</b>"
      : "⚠️ <b>Outbound delivery failed</b>";
    const lines = [
      heading,
      `Type: ${escapeHtml(row.type)} · Attempts: ${Number(row.attempts ?? 0)}`,
    ];
    if (error) {
      lines.push(`Error: <code>${escapeHtml(error.code)}</code> — ${escapeHtml(String(error.message ?? "").slice(0, 300))}`);
    }
    lines.push(`Key: <code>${escapeHtml(row.idempotency_key)}</code>`);
    const noticeId = crypto.randomUUID();
    const markup = JSON.stringify(recoveryMarkup("o", row.id));
    const insert = env.DB.prepare(
      `INSERT OR IGNORE INTO outbound (
         id, idempotency_key, correlation_id, type, chat_id, text, parse_mode, reply_markup,
         status, origin, attempts, created_at, updated_at
       ) VALUES (?, ?, ?, 'text', ?, ?, 'HTML', ?, 'pending', 'recovery', 0, ?, ?)`
    ).bind(
      noticeId,
      `recover:notice:${row.id}`,
      row.correlation_id ?? null,
      String(env.OWNER_ID),
      lines.join("\n"),
      markup,
      nowIso,
      nowIso,
    );
    const mark = env.DB.prepare(
      "UPDATE outbound SET recovery_notified_at = ? WHERE id = ? AND recovery_notified_at IS NULL"
    ).bind(nowIso, row.id);
    await env.DB.batch([insert, mark]);
  }
}

async function purgeRetention(env, nowIso, nowMs, { retentionDays, deadRetentionDays }) {
  const retentionCutoff = new Date(nowMs - retentionDays * 86400 * 1000).toISOString();
  const deadCutoff = new Date(nowMs - deadRetentionDays * 86400 * 1000).toISOString();
  await env.DB.batch([
    env.DB.prepare(
      "DELETE FROM queue WHERE status = 'done' AND acked_at IS NOT NULL AND acked_at <= ?"
    ).bind(retentionCutoff),
    env.DB.prepare(
      "DELETE FROM queue WHERE status = 'dead' AND dead_at IS NOT NULL AND dead_at <= ?"
    ).bind(deadCutoff),
    env.DB.prepare(
      "DELETE FROM outbound WHERE status IN ('delivered', 'superseded', 'discarded') AND updated_at <= ?"
    ).bind(retentionCutoff),
    env.DB.prepare(
      "DELETE FROM outbound WHERE status IN ('dead', 'uncertain') AND updated_at <= ?"
    ).bind(deadCutoff),
    env.DB.prepare(
      "DELETE FROM cache WHERE expires_at IS NOT NULL AND expires_at <= ?"
    ).bind(nowIso),
    env.DB.prepare(
      "DELETE FROM actions WHERE updated_at <= ?"
    ).bind(deadCutoff),
    env.DB.prepare(
      "DELETE FROM tg_seen WHERE seen_at <= ?"
    ).bind(retentionCutoff),
    env.DB.prepare(
      "DELETE FROM tg_pending WHERE status != 'pending' AND updated_at <= ?"
    ).bind(retentionCutoff),
    env.DB.prepare(
      "DELETE FROM tg_pending WHERE expires_at IS NOT NULL AND expires_at <= ?"
    ).bind(nowIso),
    env.DB.prepare(
      "DELETE FROM tg_session_tombstones WHERE deleted_at <= ?"
    ).bind(retentionCutoff),
  ]);
}

export async function runMaintenance(env) {
  await ensureSchema(env);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const { staleAfterSeconds, retentionDays, deadRetentionDays } = cfg(env);
  await setSetting(env, "cron_last_run_at", nowIso, nowIso);
  await reapExpiredQueueLeases(env, nowIso);
  await reapExpiredOutboundLeases(env, nowIso, nowMs);
  await deliverDueOutbound(env, nowIso, MAINTENANCE_DELIVERY_LIMIT);
  const pauseState = await readPauseState(env);
  if (!pauseState.paused) {
    await processStaleNotices(env, nowIso, nowMs, staleAfterSeconds);
  }
  await processDeadNotices(env, nowIso);
  await processOutboundRecoveryNotices(env, nowIso);
  await purgeRetention(env, nowIso, nowMs, { retentionDays, deadRetentionDays });
}

async function buildTrace(env, updateId) {
  const key = `u:${updateId}`;
  const queueRow = await env.DB.prepare(
    "SELECT * FROM queue WHERE update_id = ?"
  ).bind(updateId).first();
  const outboundRows = await env.DB.prepare(
    `SELECT * FROM outbound
     WHERE correlation_id = ? OR idempotency_key LIKE ?
     ORDER BY created_at ASC, id ASC
     LIMIT 200`
  ).bind(key, `${key}:%`).all();
  const actionRows = await env.DB.prepare(
    `SELECT * FROM actions
     WHERE update_id = ?
     ORDER BY updated_at ASC, action_key ASC
     LIMIT 200`
  ).bind(updateId).all();

  const timeline = [];
  const add = (at, event, detail) => {
    if (typeof at !== "string" || at.length === 0) return;
    const entry = { at, event };
    if (detail !== undefined && detail !== null) entry.detail = detail;
    timeline.push(entry);
  };
  if (queueRow) {
    add(queueRow.received_at, "received", key);
    add(queueRow.wake_at, "woken", key);
    add(queueRow.first_claimed_at, "first_claimed", key);
    add(queueRow.claimed_at, "claimed", key);
    add(queueRow.stale_notified_at, "stale_notified", key);
    add(queueRow.acked_at, "acked", key);
    add(queueRow.dead_at, "dead", key);
    add(queueRow.dead_notified_at, "dead_notified", key);
  }
  const outboundItems = (outboundRows.results ?? []).map(row => {
    const item = outboundItemJson(row);
    add(row.created_at, "outbound_created", row.idempotency_key);
    add(row.claimed_at, "outbound_claimed", row.idempotency_key);
    add(row.delivered_at, "outbound_delivered", row.idempotency_key);
    add(row.dead_at, "outbound_dead", row.idempotency_key);
    add(row.discarded_at, "outbound_discarded", row.idempotency_key);
    if (row.status === "uncertain") add(row.updated_at, "outbound_uncertain", row.idempotency_key);
    return item;
  });
  const actionItems = (actionRows.results ?? []).map(row => {
    add(row.updated_at, `action_${row.status}`, row.action_key);
    return actionJson(row);
  });
  timeline.sort((a, b) => {
    const diff = Date.parse(a.at) - Date.parse(b.at);
    return diff !== 0 && Number.isFinite(diff) ? diff : a.at.localeCompare(b.at);
  });
  return {
    queue: queueRow ? {
      key,
      update_id: queueRow.update_id,
      update: parseJsonOrNull(queueRow.payload),
      ack_message_id: queueRow.ack_message_id ?? null,
      received_at: queueRow.received_at,
      status: queueRow.status,
      attempts: queueRow.attempts,
      claimed_at: queueRow.claimed_at ?? null,
      first_claimed_at: queueRow.first_claimed_at ?? null,
      lease_expires_at: queueRow.lease_expires_at ?? null,
      next_attempt_at: queueRow.next_attempt_at ?? null,
      last_error: parseJsonOrNull(queueRow.last_error),
      acked_at: queueRow.acked_at ?? null,
      dead_at: queueRow.dead_at ?? null,
      stale_notified_at: queueRow.stale_notified_at ?? null,
      dead_notified_at: queueRow.dead_notified_at ?? null,
      wake_at: queueRow.wake_at ?? null,
    } : null,
    outbound: outboundItems,
    actions: actionItems,
    timeline,
  };
}

async function buildDoctor(env, origin) {
  const nowMs = Date.now();
  const checkedAt = new Date(nowMs).toISOString();
  const hasValue = (value) => typeof value === "string" && value.trim().length > 0;
  const missingSecrets = [];
  for (const name of ["BOT_TOKEN", "WEBHOOK_SECRET", "RELAY_API_KEY", "OWNER_ID"]) {
    if (!hasValue(env[name])) missingSecrets.push(name);
  }
  const checks = [];
  checks.push({
    id: "secrets",
    ok: missingSecrets.length === 0,
    detail: missingSecrets.length === 0
      ? "BOT_TOKEN, WEBHOOK_SECRET, RELAY_API_KEY, OWNER_ID are set"
      : `missing: ${missingSecrets.join(", ")}`,
  });
  const ownerRaw = env.OWNER_ID;
  const ownerOk = (typeof ownerRaw === "string" && /^[1-9]\d*$/.test(ownerRaw))
    || (Number.isSafeInteger(ownerRaw) && ownerRaw > 0);
  checks.push({
    id: "owner_lock",
    ok: ownerOk,
    detail: ownerOk ? "OWNER_ID is a positive integer" : "OWNER_ID must be a positive integer",
  });

  let schemaOk = false;
  let schemaDetail = "D1 schema could not be read";
  let cronOk = false;
  let cronDetail = "cron heartbeat could not be read";
  try {
    const markerRows = await env.DB.prepare(
      "SELECT key, value FROM settings WHERE key IN ('db_schema_version', 'relay_v12_ready')"
    ).all();
    const markers = new Map((markerRows.results ?? []).map(r => [r.key, r.value]));
    schemaOk = markers.get("db_schema_version") === String(API_SCHEMA_VERSION)
      && markers.get("relay_v12_ready") === "1";
    schemaDetail = `schema ${markers.get("db_schema_version") ?? "missing"}; v1.2 migration ${markers.get("relay_v12_ready") === "1" ? "ready" : "not ready"}`;
    const lastRun = await getSetting(env, "cron_last_run_at");
    if (!lastRun) {
      cronOk = false;
      cronDetail = "no cron heartbeat recorded; add the * * * * * Cron Trigger";
    } else {
      const lastMs = Date.parse(lastRun);
      const ageSeconds = Number.isFinite(lastMs) ? Math.max(0, Math.floor((nowMs - lastMs) / 1000)) : null;
      cronOk = ageSeconds !== null && ageSeconds <= CRON_STALE_AFTER_SECONDS;
      cronDetail = cronOk
        ? `last run ${ageSeconds}s ago (${lastRun})`
        : `stale or invalid heartbeat: ${lastRun}`;
    }
  } catch {
    // checks below keep their failure defaults
  }
  checks.push({ id: "schema", ok: schemaOk, detail: schemaDetail });
  checks.push({ id: "cron", ok: cronOk, detail: cronDetail });

  const hasBotToken = hasValue(env.BOT_TOKEN);
  if (!hasBotToken) {
    checks.push({ id: "bot_token", ok: false, detail: "skipped: BOT_TOKEN is missing" });
    checks.push({ id: "webhook", ok: false, detail: "skipped: BOT_TOKEN is missing" });
    checks.push({ id: "bot_commands", ok: false, detail: "skipped: BOT_TOKEN is missing" });
  } else {
    const me = await tg(env, "getMe", {});
    const username = me?.result?.username;
    const botOk = Boolean(me?.ok && typeof username === "string" && username.length > 0);
    checks.push({
      id: "bot_token",
      ok: botOk,
      detail: botOk ? `bot identity @${username}` : "Telegram getMe failed; check BOT_TOKEN",
    });
    const info = await tg(env, "getWebhookInfo", {});
    const result = info?.result && typeof info.result === "object" ? info.result : null;
    const expectedUrl = `${origin}/telegram`;
    const actualUrl = typeof result?.url === "string" ? result.url : "";
    const webhookOk = Boolean(info?.ok && actualUrl === expectedUrl);
    let webhookDetail = webhookOk
      ? `webhook matches ${expectedUrl}`
      : `expected ${expectedUrl}, got ${actualUrl || "none"}`;
    if (typeof result?.last_error_message === "string" && result.last_error_message.length > 0) {
      webhookDetail += `; Telegram error: ${result.last_error_message.slice(0, 200)}`;
    }
    checks.push({ id: "webhook", ok: webhookOk, detail: webhookDetail });
    const commands = await tg(env, "getMyCommands", {});
    const commandList = Array.isArray(commands?.result) ? commands.result : [];
    const commandsOk = Boolean(commands?.ok && commandList.length > 0);
    checks.push({
      id: "bot_commands",
      ok: commandsOk,
      detail: commandsOk
        ? `${commandList.length} bot command(s) registered`
        : "no bot commands registered; set them with setMyCommands/BotFather",
    });
  }

  return {
    schema_version: API_SCHEMA_VERSION,
    worker_version: WORKER_VERSION,
    ok: checks.every(check => check.ok),
    checked_at: checkedAt,
    checks,
    manual_steps: [
      "Send /menu in Telegram and tap a button to verify the live webhook, Worker, and Telegram path.",
      "Run relay.py status to check queue, outbound, action-ledger, and cron metrics.",
    ],
  };
}

async function buildStatus(env) {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const settingsRows = await env.DB.prepare(
    "SELECT key, value, updated_at FROM settings WHERE key IN (?, ?, ?, ?)"
  ).bind("paused", "paused_since", "wake_key_hash", "cron_last_run_at").all();
  const settings = new Map((settingsRows.results ?? []).map(r => [r.key, r]));
  const paused = settings.get("paused")?.value === "1";
  const pausedSince = paused
    ? (settings.get("paused_since")?.value ?? settings.get("paused")?.updated_at ?? null)
    : null;
  const wakeKeyHash = settings.get("wake_key_hash")?.value;
  const keyRegistered = typeof wakeKeyHash === "string" && wakeKeyHash.length > 0;
  const cronLastRunAt = settings.get("cron_last_run_at")?.value ?? null;
  const cronLastMs = cronLastRunAt ? Date.parse(cronLastRunAt) : NaN;
  const cronAgeSeconds = Number.isFinite(cronLastMs)
    ? Math.max(0, Math.floor((nowMs - cronLastMs) / 1000))
    : null;
  const cronStale = cronAgeSeconds === null || cronAgeSeconds > CRON_STALE_AFTER_SECONDS;

  const queueRow = await env.DB.prepare(
    `SELECT
       COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
       COALESCE(SUM(CASE WHEN status = 'claimed' THEN 1 ELSE 0 END), 0) AS claimed,
       COALESCE(SUM(CASE WHEN status = 'dead' THEN 1 ELSE 0 END), 0) AS dead,
       COALESCE(SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END), 0) AS done_retained,
       MIN(CASE WHEN status = 'pending' THEN received_at END) AS oldest_pending_at,
       COALESCE(SUM(CASE WHEN status = 'pending' AND next_attempt_at IS NOT NULL AND next_attempt_at <= ? THEN 1 ELSE 0 END), 0) AS due_retries,
       COALESCE(SUM(CASE WHEN stale_notified_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS stale_notified,
       COALESCE(SUM(CASE WHEN first_claimed_at IS NOT NULL AND received_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS pickup_samples,
       AVG(CASE WHEN first_claimed_at IS NOT NULL AND received_at IS NOT NULL
                THEN MAX(0.0, (julianday(first_claimed_at) - julianday(received_at)) * 86400.0) END) AS avg_pickup_seconds,
       MAX(CASE WHEN first_claimed_at IS NOT NULL AND received_at IS NOT NULL
                THEN MAX(0.0, (julianday(first_claimed_at) - julianday(received_at)) * 86400.0) END) AS max_pickup_seconds
     FROM queue`
  ).bind(nowIso).first();
  const oldestMs = queueRow?.oldest_pending_at ? Date.parse(queueRow.oldest_pending_at) : NaN;
  const oldestPendingAge = Number.isFinite(oldestMs)
    ? Math.max(0, Math.floor((nowMs - oldestMs) / 1000))
    : null;
  const pickupSamples = Number(queueRow?.pickup_samples ?? 0);
  const roundSeconds = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : null;
  };

  const queueDead = await env.DB.prepare(
    `SELECT update_id, dead_at, last_error, attempts FROM queue
     WHERE status = 'dead'
     ORDER BY dead_at DESC, update_id DESC
     LIMIT 10`
  ).all();
  const queueDeadItems = (queueDead.results ?? []).map(r => ({
    key: `u:${r.update_id}`,
    dead_at: r.dead_at ?? null,
    error: parseJsonOrNull(r.last_error),
    attempts: r.attempts,
  }));

  let held = 0;
  if (paused) {
    const heldRow = await env.DB.prepare(
      `SELECT COUNT(*) AS c FROM queue
       WHERE status = 'pending'
         AND NOT (COALESCE(${PAUSED_CONTROL_PREDICATE}, 0) = 1)`
    ).bind(ownerIdOf(env)).first();
    held = Number(heldRow?.c ?? 0);
  }

  const outboundRow = await env.DB.prepare(
    `SELECT
       COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
       COALESCE(SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END), 0) AS delivered,
       COALESCE(SUM(CASE WHEN status = 'dead' THEN 1 ELSE 0 END), 0) AS dead,
       COALESCE(SUM(CASE WHEN status = 'superseded' THEN 1 ELSE 0 END), 0) AS superseded,
       COALESCE(SUM(CASE WHEN status = 'uncertain' THEN 1 ELSE 0 END), 0) AS uncertain,
       COALESCE(SUM(CASE WHEN status = 'discarded' THEN 1 ELSE 0 END), 0) AS discarded,
       COALESCE(SUM(CASE WHEN status = 'pending' AND next_attempt_at IS NOT NULL AND next_attempt_at <= ? THEN 1 ELSE 0 END), 0) AS due_retries
     FROM outbound`
  ).bind(nowIso).first();

  const actionRows = await env.DB.prepare(
    "SELECT status, COUNT(*) AS c FROM actions GROUP BY status"
  ).all();
  const actionCounts = { started: 0, succeeded: 0, failed: 0, unknown: 0 };
  for (const row of actionRows.results ?? []) {
    if (Object.prototype.hasOwnProperty.call(actionCounts, row.status)) {
      actionCounts[row.status] = Number(row.c ?? 0);
    }
  }

  const outboundDead = await env.DB.prepare(
    `SELECT idempotency_key, dead_at, error, attempts FROM outbound
     WHERE status IN ('dead', 'uncertain')
     ORDER BY COALESCE(dead_at, updated_at) DESC, updated_at DESC
     LIMIT 10`
  ).all();
  const outboundDeadItems = (outboundDead.results ?? []).map(r => ({
    idempotency_key: r.idempotency_key,
    dead_at: r.dead_at ?? null,
    error: parseJsonOrNull(r.error),
    attempts: r.attempts,
  }));

  const cacheRow = await env.DB.prepare(
    `SELECT
       COUNT(*) AS keys,
       COALESCE(SUM(CASE WHEN expires_at IS NOT NULL AND expires_at <= ? THEN 1 ELSE 0 END), 0) AS expired
     FROM cache`
  ).bind(nowIso).first();

  const wakeRow = await env.DB.prepare(
    "SELECT MAX(wake_at) AS last_wake_at FROM queue"
  ).first();

  return {
    schema_version: API_SCHEMA_VERSION,
    worker_version: WORKER_VERSION,
    ok: true,
    now: nowIso,
    queue: {
      pending: Number(queueRow?.pending ?? 0),
      claimed: Number(queueRow?.claimed ?? 0),
      dead: Number(queueRow?.dead ?? 0),
      done_retained: Number(queueRow?.done_retained ?? 0),
      oldest_pending_age_seconds: oldestPendingAge,
      due_retries: Number(queueRow?.due_retries ?? 0),
      stale_notified: Number(queueRow?.stale_notified ?? 0),
      pickup_latency_seconds: {
        avg: pickupSamples > 0 ? roundSeconds(queueRow?.avg_pickup_seconds) : null,
        max: pickupSamples > 0 ? roundSeconds(queueRow?.max_pickup_seconds) : null,
        samples: pickupSamples,
      },
      dead_items: queueDeadItems,
    },
    pause: {
      paused,
      paused_since: pausedSince,
      held,
    },
    outbound: {
      pending: Number(outboundRow?.pending ?? 0),
      delivered: Number(outboundRow?.delivered ?? 0),
      dead: Number(outboundRow?.dead ?? 0),
      superseded: Number(outboundRow?.superseded ?? 0),
      uncertain: Number(outboundRow?.uncertain ?? 0),
      discarded: Number(outboundRow?.discarded ?? 0),
      due_retries: Number(outboundRow?.due_retries ?? 0),
      dead_items: outboundDeadItems,
    },
    actions: actionCounts,
    cache: {
      keys: Number(cacheRow?.keys ?? 0),
      expired: Number(cacheRow?.expired ?? 0),
    },
    wake: {
      key_registered: keyRegistered,
      last_wake_at: wakeRow?.last_wake_at ?? null,
    },
    cron: {
      last_run_at: cronLastRunAt,
      age_seconds: cronAgeSeconds,
      stale: cronStale,
    },
  };
}

const RECOVERY_CALLBACK_RE = /^(rq|ro):([rid]):([A-Za-z0-9_-]+)$/;

async function answerRecovery(env, cb, text, alert = false) {
  const params = { callback_query_id: cb.id, text: String(text).slice(0, 200) };
  if (alert) params.show_alert = true;
  await tg(env, "answerCallbackQuery", params);
}

async function sendRecoveryDetails(env, chatId, text) {
  await tg(env, "sendMessage", { chat_id: chatId, text, parse_mode: "HTML" });
}

function queueErrorLine(error) {
  return `Error: <code>${escapeHtml(error.code)}</code> — ${escapeHtml(String(error.message ?? "").slice(0, 300))}`;
}

async function handleQueueRecovery(env, cb, chat, action, rawId) {
  if (!/^[1-9]\d*$/.test(rawId)) return answerRecovery(env, cb, "Invalid queue recovery id", true);
  const updateId = Number(rawId);
  if (!Number.isSafeInteger(updateId)) return answerRecovery(env, cb, "Invalid queue recovery id", true);
  if (action === "i") {
    const row = await env.DB.prepare(
      `SELECT update_id, received_at, status, attempts, claimed_at, dead_at, last_error
       FROM queue WHERE update_id = ?`
    ).bind(updateId).first();
    if (!row) return answerRecovery(env, cb, "Queue item not found", true);
    const lines = [
      `<b>Queue item u:${updateId}</b>`,
      `Status: <code>${escapeHtml(row.status)}</code>`,
      `Attempts: ${Number(row.attempts ?? 0)}`,
      `Received: ${escapeHtml(row.received_at)}`,
    ];
    if (row.claimed_at) lines.push(`Last claimed: ${escapeHtml(row.claimed_at)}`);
    if (row.dead_at) lines.push(`Dead at: ${escapeHtml(row.dead_at)}`);
    const error = parseJsonOrNull(row.last_error);
    if (error) lines.push(queueErrorLine(error));
    const actionsResult = await env.DB.prepare(
      `SELECT action_key, status FROM actions WHERE update_id = ?
       ORDER BY updated_at ASC, action_key ASC LIMIT 20`
    ).bind(updateId).all();
    const actions = actionsResult.results ?? [];
    if (actions.length > 0) {
      lines.push("", "<b>Action ledger</b>");
      for (const a of actions) {
        lines.push(`• <code>${escapeHtml(a.action_key)}</code>: ${escapeHtml(a.status)}`);
      }
    } else {
      lines.push("", "No action-ledger entries.");
    }
    await sendRecoveryDetails(env, chat.id, lines.join("\n"));
    return answerRecovery(env, cb, "Details sent");
  }
  if (action === "r") {
    const row = await env.DB.prepare("SELECT status FROM queue WHERE update_id = ?").bind(updateId).first();
    if (!row) return answerRecovery(env, cb, "Queue item not found", true);
    if (row.status !== "dead") return answerRecovery(env, cb, `Not retryable (status ${row.status})`, true);
    const blocked = await env.DB.prepare(
      `SELECT action_key, status FROM actions
       WHERE update_id = ? AND status IN ('started', 'unknown', 'succeeded')
       ORDER BY action_key ASC LIMIT 5`
    ).bind(updateId).all();
    if ((blocked.results ?? []).length > 0) {
      const summary = blocked.results.map(r => `${r.action_key}:${r.status}`).join(", ");
      return answerRecovery(
        env, cb,
        `Side effects recorded (${summary}); not auto-retrying. Use Details or Discard.`,
        true
      );
    }
    const res = await env.DB.prepare(
      `UPDATE queue
       SET status = 'pending', attempts = 0, next_attempt_at = NULL, last_error = NULL, dead_at = NULL,
           claim_token = NULL, claimed_at = NULL, lease_expires_at = NULL,
           stale_notified_at = NULL, dead_notified_at = NULL, wake_at = NULL
       WHERE update_id = ? AND status = 'dead'`
    ).bind(updateId).run();
    if (!(res?.meta?.changes > 0)) return answerRecovery(env, cb, "Not retryable", true);
    return answerRecovery(env, cb, "Queued for retry");
  }
  if (action === "d") {
    const nowIso = new Date().toISOString();
    const res = await env.DB.prepare(
      `UPDATE queue
       SET status = 'done', acked_at = ?, dead_at = NULL, claim_token = NULL,
           lease_expires_at = NULL, next_attempt_at = NULL
       WHERE update_id = ? AND status = 'dead'`
    ).bind(nowIso, updateId).run();
    if (!(res?.meta?.changes > 0)) return answerRecovery(env, cb, "Not discardable", true);
    return answerRecovery(env, cb, "Discarded");
  }
  return answerRecovery(env, cb, "Unknown recovery action", true);
}

async function handleOutboundRecovery(env, cb, chat, action, id) {
  if (id.length > 64) return answerRecovery(env, cb, "Invalid outbound recovery id", true);
  if (action === "i") {
    const row = await env.DB.prepare("SELECT * FROM outbound WHERE id = ?").bind(id).first();
    if (!row) return answerRecovery(env, cb, "Outbound item not found", true);
    const lines = [
      "<b>Outbound item</b>",
      `Type: <code>${escapeHtml(row.type)}</code>`,
      `Status: <code>${escapeHtml(row.status)}</code>`,
      `Attempts: ${Number(row.attempts ?? 0)}`,
      `Idempotency key: <code>${escapeHtml(row.idempotency_key)}</code>`,
    ];
    if (row.correlation_id) lines.push(`Correlation: <code>${escapeHtml(row.correlation_id)}</code>`);
    if (row.scheduled_for) lines.push(`Scheduled for: ${escapeHtml(row.scheduled_for)}`);
    if (row.created_at) lines.push(`Created: ${escapeHtml(row.created_at)}`);
    if (row.delivered_at) lines.push(`Delivered: ${escapeHtml(row.delivered_at)}`);
    if (row.dead_at) lines.push(`Dead at: ${escapeHtml(row.dead_at)}`);
    if (row.discarded_at) lines.push(`Discarded: ${escapeHtml(row.discarded_at)}`);
    const error = parseJsonOrNull(row.error);
    if (error) lines.push(queueErrorLine(error));
    if (row.status === "uncertain") lines.push("Retrying an uncertain text send may duplicate it.");
    await sendRecoveryDetails(env, chat.id, lines.join("\n"));
    return answerRecovery(env, cb, "Details sent");
  }
  if (action === "r") {
    const row = await env.DB.prepare("SELECT status FROM outbound WHERE id = ?").bind(id).first();
    if (!row) return answerRecovery(env, cb, "Outbound item not found", true);
    if (row.status !== "dead" && row.status !== "uncertain") {
      return answerRecovery(env, cb, `Not retryable (status ${row.status})`, true);
    }
    const nowIso = new Date().toISOString();
    const res = await env.DB.prepare(
      `UPDATE outbound
       SET status = 'pending', attempts = 0, next_attempt_at = NULL, claim_token = NULL,
           claimed_at = NULL, lease_expires_at = NULL, error = NULL, dead_at = NULL,
           delivered_at = NULL, discarded_at = NULL, outcome = NULL, recovery_notified_at = NULL,
           updated_at = ?
       WHERE id = ? AND status IN ('dead', 'uncertain')`
    ).bind(nowIso, id).run();
    if (!(res?.meta?.changes > 0)) return answerRecovery(env, cb, "Not retryable", true);
    const item = await deliverOutboundItem(env, id, nowIso);
    return answerRecovery(env, cb, `Retried: ${item?.status ?? "pending"}`);
  }
  if (action === "d") {
    const nowIso = new Date().toISOString();
    const res = await env.DB.prepare(
      `UPDATE outbound
       SET status = 'discarded', discarded_at = ?, updated_at = ?, claim_token = NULL,
           lease_expires_at = NULL, next_attempt_at = NULL
       WHERE id = ? AND status IN ('dead', 'uncertain')`
    ).bind(nowIso, nowIso, id).run();
    if (!(res?.meta?.changes > 0)) return answerRecovery(env, cb, "Not discardable", true);
    return answerRecovery(env, cb, "Discarded");
  }
  return answerRecovery(env, cb, "Unknown recovery action", true);
}

async function handleRecoveryCallback(env, cb, chat) {
  const match = RECOVERY_CALLBACK_RE.exec(String(cb.data ?? ""));
  if (!match) return answerRecovery(env, cb, "Unknown recovery action", true);
  const [, prefix, action, rawId] = match;
  if (prefix === "rq") return handleQueueRecovery(env, cb, chat, action, rawId);
  return handleOutboundRecovery(env, cb, chat, action, rawId);
}


// ---- No-AI fast path: sessions / status / help / pending (owner private chat) ----
// Deterministic actions are handled here and never queued for Muse, except
// structured intents (decisions, first task, cancel cleanup, history deletion)
// and deterministic actions held while paused, which are queued once.
async function ensureFastPathTables(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS tg_sessions (
      id TEXT PRIMARY KEY, number INTEGER NOT NULL UNIQUE, title TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0)`
  ).run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS tg_seen (update_id INTEGER PRIMARY KEY, seen_at TEXT NOT NULL)").run();
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS tg_pending (
      id TEXT PRIMARY KEY, payload TEXT NOT NULL, status TEXT NOT NULL,
      expires_at TEXT, updated_at TEXT NOT NULL)`
  ).run();
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS tg_session_tombstones (id TEXT PRIMARY KEY, deleted_at TEXT NOT NULL)"
  ).run();
}
function fpNow() { return new Date().toISOString(); }
async function fpLoadSessions(env) {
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
function fpSettingStmt(env, key, value, nowIso = fpNow()) {
  return env.DB.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
  ).bind(key, String(value), nowIso);
}
function fpSettingMaxStmt(env, key, value, nowIso = fpNow()) {
  return env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = CASE WHEN CAST(value AS INTEGER) >= CAST(excluded.value AS INTEGER) THEN value ELSE excluded.value END,
       updated_at = excluded.updated_at`
  ).bind(key, String(value), nowIso);
}
async function fpSaveActiveSession(env, activeId) {
  await fpSettingStmt(env, "fp_active_session", activeId).run();
}
function fpUpsertSessionStmt(env, s) {
  return env.DB.prepare(
    `INSERT INTO tg_sessions (id, number, title, created_at, updated_at, archived) VALUES (?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET number=excluded.number, title=excluded.title,
       created_at=excluded.created_at, updated_at=excluded.updated_at, archived=excluded.archived`
  ).bind(s.id, s.number, s.title, s.created_at, s.updated_at, s.archived ? 1 : 0);
}
async function fpUpsertSession(env, s) {
  await fpUpsertSessionStmt(env, s).run();
}
async function fpAllocateSessionNumber(env, fallback) {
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
function fpResolve(state, target) {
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
function fpNextActive(state, excludeId) {
  const c = state.sessions.filter(s => s.id !== excludeId && !s.archived);
  if (!c.length) return null;
  return c.sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || "") || b.number - a.number)[0];
}
function fpChatsCard(state) {
  const live = state.sessions.filter(s => !s.archived);
  const archived = state.sessions.filter(s => s.archived);
  const lines = live.map(s => `${s.id === state.active_id ? "✓" : "•"} <b>${s.number}. ${escapeHtml(s.title)}</b>${s.id === state.active_id ? " — active" : ""}`);
  const kb = live.map(s => [
    { text: `${s.id === state.active_id ? "✓ " : ""}${s.number} · ${s.title}`.slice(0, 40), callback_data: `sess:use:${s.id}` },
    { text: "⋯", callback_data: `sess:actions:${s.id}` }]);
  kb.push([{ text: "＋ New chat", callback_data: "sess:new" },
           { text: `🗄 Archived (${archived.length})`, callback_data: "sess:archived" }]);
  kb.push([{ text: "▤ Muse app chats", callback_data: "appchats:list" },
           { text: "☰ Menu", callback_data: "menu:menu" }]);
  return { text: `<b>💬 Telegram chats</b>\n\n${lines.join("\n") || "No chats yet."}\n\nTap a chat to switch to it.`,
    reply_markup: { inline_keyboard: kb } };
}
function fpArchivedCard(state) {
  const archived = state.sessions.filter(s => s.archived);
  const kb = [];
  for (const s of archived) kb.push([
    { text: `♻️ ${s.number} · ${s.title}`.slice(0, 40), callback_data: `sess:restore:${s.id}` },
    { text: "🗑 Delete", callback_data: `sess:delete:${s.id}` }]);
  kb.push([{ text: "← Back", callback_data: "menu:chats" }]);
  return { text: `<b>🗄 Archived chats</b>\n\n${archived.length ? archived.map(s => `${s.number}. ${escapeHtml(s.title)}`).join("\n") : "No archived chats."}`,
    reply_markup: { inline_keyboard: kb } };
}
function fpActionsCard(state, s) {
  return { text: `<b>${s.number}. ${escapeHtml(s.title)}</b>${s.id === state.active_id ? "\n✓ Active chat" : ""}${s.archived ? "\n🗄 Archived" : ""}`,
    reply_markup: { inline_keyboard: [
      [{ text: "✓ Use", callback_data: `sess:use:${s.id}` }, { text: "✏️ Rename", callback_data: `sess:rename:${s.id}` }],
      [s.archived ? { text: "♻️ Restore", callback_data: `sess:restore:${s.id}` }
                  : { text: "🗄 Archive", callback_data: `sess:archive:${s.id}` },
       { text: "🗑 Delete", callback_data: `sess:delete:${s.id}` }],
      [{ text: "← Back", callback_data: "menu:chats" }]] } };
}
function fpHelpCard() {
  return { text: `<b>Muse — help</b>

<b>Instant (no AI):</b> /menu /start /chats /status /pending /help /pause /resume /cancel, chat switching, rename, archive, restore, delete (history cleanup queued).
<b>Chats:</b> /newchat [title] [| first task], /chat &lt;n|title&gt;, /renamechat &lt;n&gt; | &lt;title&gt;, /archivechat, /restorechat, /deletechat, /cancel.
<b>Muse app chats:</b> /appchats and the Muse app chats button.
<b>Ask anything:</b> type or send a voice message, photo, or document and Muse will work on it.
Secure approvals, payments, and credential entry still need the Muse app.`,
    reply_markup: { inline_keyboard: [
      [{ text: "💬 Chats", callback_data: "menu:chats" }, { text: "● Status", callback_data: "menu:status" }],
      [{ text: "🔐 Approvals", callback_data: "menu:pending" }, { text: "☰ Menu", callback_data: "menu:menu" }]] } };
}
async function fpStatusCard(env) {
  const st = await buildStatus(env);
  const sess = await fpLoadSessions(env);
  const active = sess?.sessions.find(s => s.id === sess.active_id);
  const cron = st.cron.stale ? "⚠️ stale" : "✅ fresh";
  const pickup = st.queue.pickup_latency_seconds;
  const pickupText = pickup.samples > 0
    ? `${pickup.avg}s avg · ${pickup.max}s max (${pickup.samples})`
    : "no samples";
  const wakeText = `${st.wake.key_registered ? "key set" : "no key"}${
    st.wake.last_wake_at ? ` · last ${st.wake.last_wake_at}` : ""}`;
  return { text: `<b>● Status</b>

⚡ Relay v${escapeHtml(st.worker_version)} · cron ${cron}
${st.pause.paused ? `⏸ Paused — ${st.pause.held} held` : "▶️ Running"}
💬 Active chat: ${active ? `${active.number}. ${escapeHtml(active.title)}` : "not synced yet"}
📥 Queue: ${st.queue.pending} pending · ${st.queue.claimed} claimed · ${st.queue.dead} dead · ${st.queue.due_retries} due
⏱ Pickup: ${escapeHtml(pickupText)}
📤 Outbound: ${st.outbound.pending} pending · ${st.outbound.dead} dead · ${st.outbound.uncertain} uncertain · ${st.outbound.discarded} discarded
🧾 Actions: ${st.actions.started} started · ${st.actions.succeeded} succeeded · ${st.actions.failed} failed · ${st.actions.unknown} unknown
🗂 Cache: ${st.cache.keys} keys · ${st.cache.expired} expired
🔔 Wake: ${escapeHtml(wakeText)}`,
    reply_markup: { inline_keyboard: [
      [{ text: "💬 Chats", callback_data: "menu:chats" }, { text: "🔐 Approvals", callback_data: "menu:pending" }],
      [{ text: "☰ Menu", callback_data: "menu:menu" }]] } };
}
async function fpLoadPending(env) {
  const rows = (await env.DB.prepare("SELECT * FROM tg_pending ORDER BY updated_at ASC").all()).results ?? [];
  const synced = await getSetting(env, "fp_pending_synced_at");
  const actions = {};
  for (const r of rows) {
    const p = parseJsonOrNull(r.payload);
    if (p) actions[r.id] = { ...p, status: r.status ?? p.status ?? "pending" };
  }
  return { synced: !!synced, actions };
}
function fpPendingLive(actions) {
  const now = Date.now();
  return Object.entries(actions).filter(([, a]) =>
    a && (a.status ?? "pending") === "pending" && (!a.expires_at || Date.parse(a.expires_at) > now));
}
function fpOptionCallback(action, id, option) {
  const fmt = typeof action.callback_format === "string" ? action.callback_format : "";
  const m = fmt.match(/^([^<]*?)<[^>]*>(.*)$/);
  if (!m) return null;
  const data = m[1] + option + m[2];
  return data.length <= 64 ? data : null;
}
function fpApprovalCallback(kind, id) {
  const data = `${kind}:${id}`;
  return data.length <= 64 ? data : null;
}
function fpPendingCard(actions) {
  const live = fpPendingLive(actions);
  if (!live.length) return { text: "<b>🔐 Approvals</b>\n\nNo choices are waiting right now.",
    reply_markup: { inline_keyboard: [[{ text: "● Status", callback_data: "menu:status" },
      { text: "☰ Menu", callback_data: "menu:menu" }]] } };
  const lines = []; const kb = [];
  live.slice(0, 10).forEach(([id, a], i) => {
    lines.push(`<b>${i + 1}.</b> ${escapeHtml(String(a.description ?? id).slice(0, 300))}`);
    const opts = a.options && typeof a.options === "object" ? Object.entries(a.options) : [];
    const optionRows = [];
    for (const [key, label] of opts.slice(0, 4)) {
      const data = fpOptionCallback(a, id, key);
      if (data) optionRows.push([{ text: String(label).slice(0, 50), callback_data: data }]);
    }
    if (optionRows.length) {
      kb.push(...optionRows);
    } else {
      const approve = fpApprovalCallback("approve", id);
      const deny = fpApprovalCallback("deny", id);
      if (approve && deny) kb.push([
        { text: `✅ Approve ${i + 1}`, callback_data: approve },
        { text: `✖ Deny ${i + 1}`, callback_data: deny }]);
    }
  });
  kb.push([{ text: "☰ Menu", callback_data: "menu:menu" }]);
  return { text: `<b>🔐 Approvals — ${live.length} waiting</b>\n\n${lines.join("\n\n")}`,
    reply_markup: { inline_keyboard: kb } };
}
async function fpSendCard(env, chatId, card, editMessageId = null) {
  if (editMessageId) {
    const r = await tg(env, "editMessageText", { chat_id: chatId, message_id: editMessageId,
      text: card.text, parse_mode: "HTML", reply_markup: card.reply_markup });
    if (r?.ok) return editMessageId;
    if (typeof r?.description === "string" && /message is not modified/i.test(r.description)) return editMessageId;
  }
  const sent = await tg(env, "sendMessage", { chat_id: chatId, text: card.text,
    parse_mode: "HTML", reply_markup: card.reply_markup });
  return sent?.result?.message_id ?? null;
}
async function fpQueueStructured(env, update, sender, chat, extra, ackMessageId) {
  const payload = { ...update, ...extra };
  const cmd = extra.fastpath_decision ? "decision"
    : extra.fastpath_newchat ? "newchat-task"
    : extra.fastpath_session_delete ? "session-delete"
    : extra.fastpath_cancel ? "cancel"
    : "structured";
  const inserted = await env.DB.prepare(
    `INSERT OR IGNORE INTO queue (update_id, payload, ack_message_id, received_at, status, sender_id, chat_type, command)
     VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`
  ).bind(update.update_id, JSON.stringify(payload), ackMessageId, fpNow(),
    sender?.id ?? null, chat?.type ?? null, cmd).run();
  return !!inserted?.meta?.changes;
}
async function fpDecide(env, update, sender, chat, id, choice, via) {
  const row = await env.DB.prepare("SELECT * FROM tg_pending WHERE id = ?").bind(id).first();
  if (!row) return { handled: false };
  const action = parseJsonOrNull(row.payload);
  if (!action) return { handled: false };
  const editId = update.callback_query?.message?.message_id ?? null;
  const currentStatus = row.status ?? action.status ?? "pending";
  if (currentStatus !== "pending") {
    if (update.callback_query) await tg(env, "answerCallbackQuery",
      { callback_query_id: update.callback_query.id, text: "Already decided." });
    await fpSendCard(env, chat.id, { text: "That choice was already decided.",
      reply_markup: { inline_keyboard: [[{ text: "🔐 Approvals", callback_data: "menu:pending" }]] } }, editId);
    return { handled: true };
  }
  const expiresAt = action.expires_at ?? row.expires_at;
  if (expiresAt && Date.parse(expiresAt) <= Date.now()) {
    if (update.callback_query) await tg(env, "answerCallbackQuery",
      { callback_query_id: update.callback_query.id, text: "That choice expired." });
    await fpSendCard(env, chat.id, { text: "That choice has expired.",
      reply_markup: { inline_keyboard: [[{ text: "🔐 Approvals", callback_data: "menu:pending" }]] } }, editId);
    return { handled: true };
  }
  const isApprove = choice === "approve", isDeny = choice === "deny";
  action.status = isApprove ? "approved" : isDeny ? "denied" : "decided";
  if (!isApprove && !isDeny) {
    action.choice = choice;
    if (action.options?.[choice]) action.choice_label = action.options[choice];
  }
  action.decided_at = fpNow(); action.decided_via = via;
  const upd = await env.DB.prepare(
    "UPDATE tg_pending SET payload = ?, status = ?, updated_at = ? WHERE id = ? AND status = 'pending'"
  ).bind(JSON.stringify(action), action.status, fpNow(), id).run();
  if (!upd?.meta?.changes) {
    if (update.callback_query) await tg(env, "answerCallbackQuery",
      { callback_query_id: update.callback_query.id, text: "Already decided." });
    return { handled: true }; // lost race: already decided
  }
  const label = action.choice_label ?? (isApprove ? "Approve" : isDeny ? "Deny" : String(choice));
  const followUp = isDeny ? "Muse will stand down." : isApprove ? "Muse will carry it out." : "Muse will use this choice.";
  const ackId = await fpSendCard(env, chat.id,
    { text: `✅ Recorded: <b>${escapeHtml(String(label))}</b>\n${followUp}`,
      reply_markup: { inline_keyboard: [[{ text: "🔐 Approvals", callback_data: "menu:pending" },
        { text: "☰ Menu", callback_data: "menu:menu" }]] } }, editId);
  let queued = false;
  try {
    queued = await fpQueueStructured(env, update, sender, chat,
      { fastpath_decision: { id, choice, status: action.status, description: action.description ?? null } }, ackId);
  } catch {
    queued = false;
  }
  if (!queued) {
    await env.DB.prepare(
      "UPDATE tg_pending SET payload = ?, status = ?, updated_at = ? WHERE id = ?"
    ).bind(row.payload, row.status ?? "pending", row.updated_at ?? fpNow(), id).run();
    if (update.callback_query) await tg(env, "answerCallbackQuery",
      { callback_query_id: update.callback_query.id, text: "Could not record." });
    await fpSendCard(env, chat.id, { text: "⚠️ Could not record that choice. Please try again.",
      reply_markup: { inline_keyboard: [[{ text: "🔐 Approvals", callback_data: "menu:pending" }]] } }, ackId);
    return { handled: true };
  }
  if (update.callback_query) await tg(env, "answerCallbackQuery",
    { callback_query_id: update.callback_query.id, text: "Recorded." });
  return { handled: true };
}
// Returns true when the update was fully handled without AI queueing
// (structured intents are queued inside where needed).
async function handleFastPath(env, update, sender, chat, pause) {
  if (!chat || chat.type !== "private") return false;
  const text = update.message?.text ?? "";
  const trimmed = text.trim();
  const command = commandForText(text);
  const label = trimmed.toLowerCase();
  const cb = update.callback_query;
  const data = cb ? String(cb.data ?? "") : "";
  const editId = cb?.message?.message_id ?? null;

  const answer = async (t) => { if (cb) await tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: t }); };
  const sendPlain = async (t) => { await tg(env, "sendMessage", { chat_id: chat.id, text: t }); };
  const menuCard = () => ({
    text: "<b>Muse</b>\nYour control panel. Tap an action, or just type or send a voice message.",
    reply_markup: MENU,
  });

  // Worker-owned pause/resume: immediate, token-free, never queued.
  if (command === "pause") {
    if (!pause.paused) {
      const nowIso = fpNow();
      await setSetting(env, "paused", "1", nowIso);
      await setSetting(env, "paused_since", nowIso, nowIso);
      await setSetting(env, "paused_notice_sent", "0", nowIso);
      await sendPlain("⏸ Paused — messages will be held until /resume.");
    } else if (!pause.noticeSent) {
      await sendPlain("⏸ Paused — queued. Send /resume to continue.");
      await setSetting(env, "paused_notice_sent", "1");
    }
    return true;
  }
  if (command === "resume") {
    if (pause.paused) {
      const nowIso = fpNow();
      await setSetting(env, "paused", "0", nowIso);
      await setSetting(env, "resumed_at", nowIso, nowIso);
      await sendPlain("▶️ Resumed — working through queued messages.");
    } else {
      await sendPlain("▶️ Not paused.");
    }
    return true;
  }

  const isStatus = command === "status" || label === "● status" || data === "menu:status";
  if (pause.paused && !isStatus) return false; // held/queued by existing pause flow

  // Awaiting rename input (non-command text that is not a navigation label)
  const isMenuLabel = label === "☰ menu";
  if (update.message && !command && trimmed && !SCREEN_LABELS.has(label) && !isMenuLabel) {
    const raw = await getSetting(env, "fp_awaiting");
    const awaiting = raw ? parseJsonOrNull(raw) : null;
    if (awaiting?.kind === "session_rename" && Date.parse(awaiting.expires_at ?? "") > Date.now()) {
      await deleteSetting(env, "fp_awaiting");
      const state = await fpLoadSessions(env);
      if (!state) return false;
      const { session, error, detail } = fpResolve(state, awaiting.session_id);
      if (error) { await fpSendCard(env, chat.id, { text: `⚠️ ${escapeHtml(detail)}`, reply_markup: MENU }); return true; }
      session.title = trimmed.slice(0, 200); session.updated_at = fpNow();
      await fpUpsertSession(env, session);
      await fpSendCard(env, chat.id, fpChatsCard(state));
      return true;
    }
    if (awaiting) await deleteSetting(env, "fp_awaiting");
  }
  if (command === "cancel") {
    await deleteSetting(env, "fp_awaiting");
    const ackId = await fpSendCard(env, chat.id, { text: "Cancelled.", reply_markup: MENU });
    await fpQueueStructured(env, update, sender, chat,
      { fastpath_cancel: { cleared_worker_awaiting: true } }, ackId);
    return true;
  }
  // Any other command/callback/navigation clears awaiting rename
  if ((command || cb || SCREEN_LABELS.has(label) || isMenuLabel) && !data.startsWith("sess:rename:")) {
    await deleteSetting(env, "fp_awaiting");
  }

  if (command === "menu" || command === "start" || isMenuLabel || data === "menu:menu") {
    await answer("Menu");
    await fpSendCard(env, chat.id, menuCard(), editId);
    return true;
  }
  if (command === "help" || data === "menu:help") {
    await answer("Help"); await fpSendCard(env, chat.id, fpHelpCard(), editId); return true;
  }
  if (isStatus) {
    await answer("Status"); await fpSendCard(env, chat.id, await fpStatusCard(env), editId); return true;
  }
  if (command === "pending" || label === "🔐 approvals" || data === "menu:pending") {
    const pending = await fpLoadPending(env);
    if (!pending.synced) return false; // pre-sync: fall back to AI/cached flow
    await answer("Approvals"); await fpSendCard(env, chat.id, fpPendingCard(pending.actions), editId);
    return true;
  }
  // Approve/deny + known option callbacks
  const approveMatch = data.match(/^(approve|deny):(.+)$/);
  if (approveMatch) {
    const r = await fpDecide(env, update, sender, chat, approveMatch[2], approveMatch[1], "callback_query");
    if (r.handled) return true;
    return false;
  }
  if (command === "approve" || command === "deny") {
    const id = trimmed.split(/\s+/)[1];
    if (id) {
      const r = await fpDecide(env, update, sender, chat, id, command, "command");
      if (r.handled) return true;
    }
    return false;
  }
  if (cb && !data.startsWith("menu:") && !data.startsWith("sess:") && !data.startsWith("appchats:")) {
    const pending = await fpLoadPending(env);
    if (pending.synced) {
      for (const [id, action] of Object.entries(pending.actions)) {
        if (!action?.options) continue;
        for (const option of Object.keys(action.options)) {
          if (fpOptionCallback(action, id, option) === data) {
            const r = await fpDecide(env, update, sender, chat, id, option, "callback_query");
            if (r.handled) return true;
          }
        }
      }
    }
  }

  const wantsChats = command === "chats" || label === "💬 chats" || data === "menu:chats";
  const sessMatch = data.match(/^sess:([a-z-]+)(?::(.+))?$/);
  const sessionCommands = ["chat", "newchat", "renamechat", "archivechat", "restorechat", "deletechat"];
  if (!wantsChats && !sessMatch && !sessionCommands.includes(command) && data !== "menu:newchat") return false;

  const state = await fpLoadSessions(env);
  if (!state) return false; // pre-sync fallback
  const errCard = async (detail) => {
    await answer("⚠️");
    await fpSendCard(env, chat.id, { text: `⚠️ ${escapeHtml(detail)}`,
      reply_markup: { inline_keyboard: [[{ text: "💬 Chats", callback_data: "menu:chats" }]] } }, editId);
    return true;
  };
  const showChats = async (note) => {
    const card = fpChatsCard(state);
    if (note) card.text = `${note}\n\n${card.text}`;
    await fpSendCard(env, chat.id, card, editId);
    return true;
  };
  const createSession = async (title) => {
    const alloc = await fpAllocateSessionNumber(env, state.next_number);
    const number = alloc.number;
    const s = { id: `s${number}`, number, title: (title || `Chat ${number}`).slice(0, 200),
      created_at: fpNow(), updated_at: fpNow(), archived: false };
    state.sessions.push(s); state.next_number = alloc.nextNumber; state.active_id = s.id;
    await fpUpsertSession(env, s); await fpSaveActiveSession(env, state.active_id);
    return s;
  };

  if (wantsChats) { await answer("Chats"); return showChats(); }
  if (data === "menu:newchat" || sessMatch?.[1] === "new") {
    const s = await createSession(null); await answer("New chat");
    return showChats(`✅ Created and switched to <b>${s.number}. ${escapeHtml(s.title)}</b>.`);
  }
  if (sessMatch?.[1] === "archived") {
    await answer("Archived"); await fpSendCard(env, chat.id, fpArchivedCard(state), editId); return true;
  }
  if (command === "newchat") {
    const rest = trimmed.replace(/^\/newchat(@\S+)?\s*/i, "");
    const [titlePart, ...taskParts] = rest.split("|");
    const title = titlePart.trim() || null;
    const task = taskParts.join("|").trim();
    const s = await createSession(title);
    const ackId = await fpSendCard(env, chat.id, (() => { const c = fpChatsCard(state);
      c.text = `✅ Created and switched to <b>${s.number}. ${escapeHtml(s.title)}</b>.${task ? "\n⏳ Working on your first task…" : ""}\n\n${c.text}`; return c; })());
    if (task) {
      const taskUpdate = JSON.parse(JSON.stringify(update));
      taskUpdate.message.text = task;
      delete taskUpdate.message.entities;
      delete taskUpdate.message.caption_entities;
      await fpQueueStructured(env, taskUpdate, sender, chat,
        { fastpath_newchat: { session_id: s.id, title: s.title, first_task: true }, fastpath_session_id: s.id }, ackId);
    }
    return true;
  }
  // Resolve target for remaining actions
  let action = null, target = null, inlineTitle = null;
  if (sessMatch) { action = sessMatch[1]; target = sessMatch[2]; }
  else if (command === "chat") { action = "use"; target = trimmed.replace(/^\/chat(@\S+)?\s*/i, ""); }
  else if (command === "renamechat") {
    action = "rename-inline";
    const rest = trimmed.replace(/^\/renamechat(@\S+)?\s*/i, "");
    const [t, ...restTitle] = rest.split("|");
    target = t.trim(); inlineTitle = restTitle.join("|").trim();
  }
  else if (command === "archivechat") { action = "archive"; target = trimmed.replace(/^\/archivechat(@\S+)?\s*/i, ""); }
  else if (command === "restorechat") { action = "restore"; target = trimmed.replace(/^\/restorechat(@\S+)?\s*/i, ""); }
  else if (command === "deletechat") { action = "delete"; target = trimmed.replace(/^\/deletechat(@\S+)?\s*/i, ""); }
  if (!action) return false;
  const { session, error, detail } = fpResolve(state, target);
  if (error) return errCard(detail);

  if (action === "actions") {
    await answer(session.title); await fpSendCard(env, chat.id, fpActionsCard(state, session), editId); return true;
  }
  if (action === "use") {
    if (session.archived) return errCard(`Chat ${session.number} is archived; restore it first.`);
    session.updated_at = fpNow(); state.active_id = session.id;
    await fpUpsertSession(env, session); await fpSaveActiveSession(env, state.active_id);
    await answer(`Switched to ${session.title}`);
    return showChats(`✓ Now in <b>${session.number}. ${escapeHtml(session.title)}</b>.`);
  }
  if (action === "rename") {
    await setSetting(env, "fp_awaiting", JSON.stringify({ kind: "session_rename",
      session_id: session.id, expires_at: new Date(Date.now() + 600000).toISOString() }));
    await answer("Rename");
    await fpSendCard(env, chat.id, { text: `✏️ Send the new name for <b>${session.number}. ${escapeHtml(session.title)}</b>, or /cancel.`,
      reply_markup: { inline_keyboard: [[{ text: "← Back", callback_data: "menu:chats" }]] } }, editId);
    return true;
  }
  if (action === "rename-inline") {
    if (!inlineTitle) return errCard("Use /renamechat <number|title> | <new title>.");
    session.title = inlineTitle.slice(0, 200); session.updated_at = fpNow();
    await fpUpsertSession(env, session);
    return showChats(`✏️ Renamed to <b>${session.number}. ${escapeHtml(session.title)}</b>.`);
  }
  if (action === "archive") {
    if (!session.archived) {
      if (session.id === state.active_id) {
        const cand = fpNextActive(state, session.id);
        if (!cand) return errCard("The last active Telegram chat cannot be archived. Create another chat first.");
        state.active_id = cand.id;
      }
      session.archived = true; session.updated_at = fpNow();
      await fpUpsertSession(env, session); await fpSaveActiveSession(env, state.active_id);
    }
    await answer("Archived");
    return showChats(`🗄 Archived <b>${session.number}. ${escapeHtml(session.title)}</b>.`);
  }
  if (action === "restore") {
    if (session.archived) {
      session.archived = false; session.updated_at = fpNow();
      await fpUpsertSession(env, session);
    }
    await answer("Restored");
    return showChats(`♻️ Restored <b>${session.number}. ${escapeHtml(session.title)}</b>.`);
  }
  if (action === "delete") {
    await answer("Delete?");
    await fpSendCard(env, chat.id, {
      text: `🗑 Delete <b>${session.number}. ${escapeHtml(session.title)}</b>?\nIts history will be permanently deleted. This cannot be undone.`,
      reply_markup: { inline_keyboard: [[
        { text: "🗑 Yes, delete", callback_data: `sess:delete-confirm:${session.id}` },
        { text: "Cancel", callback_data: `sess:delete-cancel:${session.id}` }]] } }, editId);
    return true;
  }
  if (action === "delete-cancel") { await answer("Cancelled"); return showChats("Delete cancelled."); }
  if (action === "delete-confirm") {
    if (!session.archived && session.id === state.active_id) {
      const cand = fpNextActive(state, session.id);
      if (!cand) return errCard("The last active Telegram chat cannot be deleted. Create another chat first.");
      state.active_id = cand.id;
    }
    const queued = await fpQueueStructured(env, update, sender, chat,
      { fastpath_session_delete: { session_id: session.id, title: session.title } }, null);
    if (!queued) return errCard("Could not queue history deletion; the chat was not deleted.");
    const deletedAt = fpNow();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM tg_sessions WHERE id = ?").bind(session.id),
      env.DB.prepare("INSERT OR REPLACE INTO tg_session_tombstones (id, deleted_at) VALUES (?, ?)").bind(session.id, deletedAt),
      fpSettingStmt(env, "fp_active_session", state.active_id, deletedAt),
    ]);
    state.sessions = state.sessions.filter(s => s.id !== session.id);
    await answer("Deleted");
    return showChats(`🗑 Deleted <b>${session.number}. ${escapeHtml(session.title)}</b>. History cleanup queued.`);
  }
  return false;
}
async function fpSyncSessions(env, body) {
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
async function fpSyncPending(env, body) {
  const actions = body?.actions;
  if (!actions || typeof actions !== "object" || Array.isArray(actions)) return null;
  const entries = Object.entries(actions);
  if (entries.length > 500) return null;
  const now = fpNow();
  const incoming = new Map();
  for (const [id, a] of entries) {
    if (typeof id !== "string" || id.length < 1 || id.length > 56 ||
        !a || typeof a !== "object" || Array.isArray(a)) return null;
    if (a.status !== undefined && typeof a.status !== "string") return null;
    if (a.expires_at !== undefined && a.expires_at !== null && typeof a.expires_at !== "string") return null;
    incoming.set(id, { ...a, status: String(a.status ?? "pending") });
  }
  const existingRows = (await env.DB.prepare("SELECT id, status FROM tg_pending").all()).results ?? [];
  const existing = new Map(existingRows.map(r => [r.id, r.status]));
  const stmts = [];
  for (const id of existing.keys()) {
    if (!incoming.has(id)) stmts.push(env.DB.prepare("DELETE FROM tg_pending WHERE id = ?").bind(id));
  }
  for (const [id, a] of incoming) {
    const currentStatus = existing.get(id);
    // Never resurrect a decision recorded in the Worker.
    if (currentStatus !== undefined && currentStatus !== "pending" && a.status === "pending") continue;
    stmts.push(env.DB.prepare(
      `INSERT INTO tg_pending (id, payload, status, expires_at, updated_at) VALUES (?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET payload=excluded.payload, status=excluded.status,
         expires_at=excluded.expires_at, updated_at=excluded.updated_at`
    ).bind(id, JSON.stringify(a), a.status, a.expires_at ?? null, now));
  }
  stmts.push(fpSettingStmt(env, "fp_pending_synced_at", now, now));
  await env.DB.batch(stmts);
  return fpLoadPending(env);
}


export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);

    if (req.method === "GET" && url.pathname === "/health") {
      return Response.json({
        ok: true,
        service: "muse-telegram-relay",
        schema_version: API_SCHEMA_VERSION,
        worker_version: WORKER_VERSION,
      });
    }

    // Telegram webhook: verify secret header before anything else.
    if (req.method === "POST" && url.pathname === "/telegram") {
      if (req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
        return new Response("forbidden", { status: 403 });
      }
      const update = await req.json().catch(() => null);
      if (!update || typeof update.update_id !== "number") return new Response("ok");

      const sender = senderOf(update);
      const chat = chatOf(update);
      const isOwner = sender && String(sender.id) === String(env.OWNER_ID);

      if (!isOwner) {
        if (chat?.type === "private" && sender) {
          await tg(env, "sendMessage", { chat_id: chat.id, text: "This is a private bot." });
        }
        return new Response("ok");
      }

      await ensureSchema(env);

      if (update.callback_query && chat?.type === "private") {
        const callbackData = String(update.callback_query.data ?? "");
        if (callbackData.startsWith("rq:") || callbackData.startsWith("ro:")) {
          await handleRecoveryCallback(env, update.callback_query, chat);
          return new Response("ok");
        }
      }

      const messageText = update.message?.text ?? "";
      const command = commandForText(messageText);
      let queueInserted = false;
      if (chat?.type === "private") {
        const queued = await env.DB.prepare("SELECT update_id FROM queue WHERE update_id = ?")
          .bind(update.update_id).first();
        if (queued) return new Response("ok");
        const claimed = await env.DB.prepare(
          "INSERT OR IGNORE INTO tg_seen (update_id, seen_at) VALUES (?, ?)"
        ).bind(update.update_id, new Date().toISOString()).run();
        if (!claimed?.meta?.changes) return new Response("ok");
        let handled = false;
        try {
          const pauseState = await readPauseState(env);
          handled = await handleFastPath(env, update, sender, chat, pauseState);
        } catch (err) {
          await env.DB.prepare("DELETE FROM tg_seen WHERE update_id = ?")
            .bind(update.update_id).run().catch(() => {});
          throw err;
        }
        if (handled) return new Response("ok");
        let payload = update;
        if (update.message || update.edited_message) {
          const activeSessionId = await getSetting(env, "fp_active_session");
          if (activeSessionId) payload = { ...update, fastpath_session_id: activeSessionId };
        }
        try {
          const results = await env.DB.batch([
            env.DB.prepare("DELETE FROM tg_seen WHERE update_id = ?").bind(update.update_id),
            env.DB.prepare(
              `INSERT OR IGNORE INTO queue (update_id, payload, received_at, status, sender_id, chat_type, command)
               VALUES (?, ?, ?, 'pending', ?, ?, ?)`
            ).bind(
              update.update_id,
              JSON.stringify(payload),
              new Date().toISOString(),
              sender?.id ?? null,
              chat?.type ?? null,
              command,
            ),
          ]);
          queueInserted = !!(results?.[1]?.meta?.changes);
        } catch (err) {
          await env.DB.prepare("DELETE FROM tg_seen WHERE update_id = ?")
            .bind(update.update_id).run().catch(() => {});
          throw err;
        }
      } else {
        const inserted = await env.DB.prepare(
          `INSERT OR IGNORE INTO queue (update_id, payload, received_at, status, sender_id, chat_type, command)
           VALUES (?, ?, ?, 'pending', ?, ?, ?)`
        ).bind(
          update.update_id,
          JSON.stringify(update),
          new Date().toISOString(),
          sender?.id ?? null,
          chat?.type ?? null,
          command,
        ).run();
        queueInserted = !!inserted?.meta?.changes;
      }
      if (!queueInserted) return new Response("ok");

      let ackMessageId = null;
      if (chat && chat.type === "private") {
        const pause = await readPauseState(env);
        if (pause.paused) {
          // Held while paused: no normal ack/menu/cache; one notice per pause episode.
          if (update.callback_query) {
            await tg(env, "answerCallbackQuery", {
              callback_query_id: update.callback_query.id,
              text: "Paused — queued",
            });
          }
          if (!pause.noticeSent) {
            await tg(env, "sendMessage", {
              chat_id: chat.id,
              text: "⏸ Paused — queued. Send /resume to continue.",
            });
            await setSetting(env, "paused_notice_sent", "1");
          }
        } else if (update.callback_query) {
          const cb = update.callback_query;
          const data = String(cb.data ?? "");
          if (data.startsWith("menu:")) {
            await tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: "Working on it…" });
            const action = data.slice("menu:".length);
            const cached = await lookupCache(env, action);
            if (cb.message) {
              if (cached) {
                await tg(env, "editMessageText", {
                  chat_id: chat.id,
                  message_id: cb.message.message_id,
                  text: cached.text,
                  parse_mode: "HTML",
                  reply_markup: cached.reply_markup ?? undefined,
                });
              } else {
                await tg(env, "editMessageText", {
                  chat_id: chat.id,
                  message_id: cb.message.message_id,
                  text: "⏳ Loading…",
                  parse_mode: "HTML",
                });
              }
            }
          } else {
            await tg(env, "answerCallbackQuery", {
              callback_query_id: cb.id,
              text: "Got it — working on it.",
            });
          }
        } else if (update.message) {
          ctx.waitUntil(tg(env, "sendChatAction", { chat_id: chat.id, action: "typing" }));
          const key = screenCacheKey(messageText);
          const cached = key ? await lookupCache(env, key) : null;
          if (cached) {
            const params = {
              chat_id: chat.id,
              text: cached.text,
              parse_mode: "HTML",
            };
            if (cached.reply_markup) params.reply_markup = cached.reply_markup;
            const sent = await tg(env, "sendMessage", params);
            ackMessageId = sent?.result?.message_id ?? null;
          } else {
            const sent = await tg(env, "sendMessage", {
              chat_id: chat.id,
              text: "⏳ Got it — working on it.",
            });
            ackMessageId = sent?.result?.message_id ?? null;
          }
        }
      }

      if (ackMessageId !== null) {
        await env.DB.prepare("UPDATE queue SET ack_message_id = ? WHERE update_id = ?")
          .bind(ackMessageId, update.update_id).run();
      }
      return new Response("ok");
    }

    // Wake hook: authenticated only by the raw wake key, never the relay API key.
    if (req.method === "POST" && url.pathname === "/wake-check") {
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

    // Muse pickup and setup: authenticated with the relay API key.
    const expectedRelayKey = env.RELAY_API_KEY;
    const authHeader = req.headers.get("Authorization");
    const authed = typeof expectedRelayKey === "string" && expectedRelayKey.length > 0 &&
      typeof authHeader === "string" &&
      constantTimeStringEqual(authHeader, `Bearer ${expectedRelayKey}`);
    if (!authed) return new Response("forbidden", { status: 403 });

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
    if (req.method === "POST" && url.pathname === "/outbound") {
      await ensureSchema(env);
      const parsedBody = await readJsonObjectBody(req);
      if (!parsedBody.ok) return apiError(400, "invalid_body", "request body must be a JSON object");
      const checked = validateOutboundBody(parsedBody.body, env);
      if (!checked.ok) return apiError(400, checked.code, checked.message);
      const nowIso = new Date().toISOString();
      const created = await createOutboundItem(env, checked.value, nowIso);
      if (created.duplicate) {
        return Response.json({
          schema_version: API_SCHEMA_VERSION,
          ok: true,
          duplicate: true,
          item: created.existing ? outboundItemJson(created.existing) : null,
        });
      }
      const delivered = await deliverOutboundItem(env, created.id);
      const item = delivered ?? await readOutboundItem(env, created.id);
      return Response.json({
        schema_version: API_SCHEMA_VERSION,
        ok: true,
        duplicate: false,
        item,
      });
    }
    if (req.method === "GET" && url.pathname === "/outbound") {
      await ensureSchema(env);
      const key = url.searchParams.get("idempotency_key");
      if (typeof key !== "string" || key.length === 0 || key.length > 200) {
        return apiError(400, "invalid_idempotency_key", "idempotency_key query parameter is required");
      }
      const row = await env.DB.prepare(
        "SELECT * FROM outbound WHERE idempotency_key = ?"
      ).bind(key).first();
      if (!row) return apiError(404, "not_found", "outbound item not found");
      return Response.json({
        schema_version: API_SCHEMA_VERSION,
        ok: true,
        item: outboundItemJson(row),
      });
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
    return new Response("not found", { status: 404 });
  },

  async scheduled(event, env, ctx) {
    await runMaintenance(env);
  },
};
