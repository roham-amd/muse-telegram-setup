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
    const r = await Promise.race([
      fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(params),
        signal: controller.signal,
      }),
      timeout,
    ]);
    let body = null;
    try {
      const parsed = await r.json();
      body = parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      body = null;
    }
    return { httpStatus: r.status, body, networkError: false };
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

const QUEUE_COLUMN_DEFS = [
  ["status", "TEXT NOT NULL DEFAULT 'pending'"],
  ["claim_token", "TEXT"],
  ["claimed_at", "TEXT"],
  ["lease_expires_at", "TEXT"],
  ["attempts", "INTEGER NOT NULL DEFAULT 0"],
  ["next_attempt_at", "TEXT"],
  ["last_error", "TEXT"],
  ["acked_at", "TEXT"],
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
  if ((await getSetting(env, "db_schema_version")) === String(API_SCHEMA_VERSION)) return;

  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS queue (
      update_id INTEGER PRIMARY KEY,
      payload TEXT NOT NULL,
      ack_message_id INTEGER,
      received_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      claim_token TEXT,
      claimed_at TEXT,
      lease_expires_at TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT,
      last_error TEXT,
      acked_at TEXT,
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
      dead_at TEXT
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
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);

    if (req.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true, service: "muse-telegram-relay", schema_version: API_SCHEMA_VERSION });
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

      const messageText = update.message?.text ?? "";
      const inserted = await env.DB.prepare(
        `INSERT OR IGNORE INTO queue (update_id, payload, received_at, status, sender_id, chat_type, command)
         VALUES (?, ?, ?, 'pending', ?, ?, ?)`
      ).bind(
        update.update_id,
        JSON.stringify(update),
        new Date().toISOString(),
        sender?.id ?? null,
        chat?.type ?? null,
        normalizeCommand(messageText),
      ).run();
      if (!inserted?.meta?.changes) return new Response("ok");

      let ackMessageId = null;
      if (chat && chat.type === "private") {
        if (update.callback_query) {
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
          const command = normalizeCommand(messageText);
          if (command === "menu" || command === "start" || messageText.trim() === "☰ Menu") {
            const sent = await tg(env, "sendMessage", {
              chat_id: chat.id,
              text: "<b>Muse</b>\nYour control panel. Tap an action, or just type or send a voice message.",
              parse_mode: "HTML",
              reply_markup: MENU,
            });
            ackMessageId = sent?.result?.message_id ?? null;
          } else {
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
      }

      if (ackMessageId !== null) {
        await env.DB.prepare("UPDATE queue SET ack_message_id = ? WHERE update_id = ?")
          .bind(ackMessageId, update.update_id).run();
      }
      return new Response("ok");
    }

    // Muse pickup and setup: authenticated with the relay API key.
    const authed = req.headers.get("Authorization") === `Bearer ${env.RELAY_API_KEY}`;
    if (!authed) return new Response("forbidden", { status: 403 });

    if (req.method === "POST" && url.pathname === "/setup") {
      await ensureSchema(env);
      const result = await tg(env, "setWebhook", {
        url: `${url.origin}/telegram`,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ["message", "edited_message", "callback_query", "my_chat_member", "message_reaction"],
        drop_pending_updates: false,
      });
      return Response.json(result);
    }
    if (req.method === "POST" && url.pathname === "/teardown") {
      const result = await tg(env, "deleteWebhook", { drop_pending_updates: false });
      return Response.json(result);
    }
    if (req.method === "GET" && url.pathname === "/queue") {
      await ensureSchema(env);
      const { results } = await env.DB.prepare(
        "SELECT update_id, payload, ack_message_id, received_at FROM queue ORDER BY update_id ASC LIMIT 100"
      ).all();
      const items = results.map(r => ({
        key: `u:${r.update_id}`,
        update: JSON.parse(r.payload),
        ack_message_id: r.ack_message_id,
        received_at: r.received_at,
      }));
      return Response.json({ items });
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
    if (req.method === "POST" && url.pathname === "/ack") {
      await ensureSchema(env);
      const { keys = [] } = await req.json().catch(() => ({}));
      const ids = keys.map(k => Number(String(k).replace(/^u:/, ""))).filter(Number.isInteger);
      for (const id of ids) {
        await env.DB.prepare("DELETE FROM queue WHERE update_id = ?").bind(id).run();
      }
      return Response.json({ ok: true, deleted: ids.length });
    }

    return new Response("not found", { status: 404 });
  },

  async scheduled(event, env, ctx) {},
};
