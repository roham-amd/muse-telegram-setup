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

async function tg(env, method, params) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
  });
  return r.json().catch(() => ({ ok: false }));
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
      return Response.json({ ok: true, service: "muse-telegram-relay" });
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
          ctx.waitUntil(tg(env, "sendMessage", { chat_id: chat.id, text: "This is a private bot." }));
        }
        return new Response("ok");
      }

      await ensureSchema(env);
      const existing = await env.DB.prepare("SELECT update_id FROM queue WHERE update_id = ?")
        .bind(update.update_id).first();
      if (existing) return new Response("ok");

      let ackMessageId = null;
      const text = update.message?.text ?? "";
      if (chat && chat.type === "private") {
        ctx.waitUntil(tg(env, "sendChatAction", { chat_id: chat.id, action: "typing" }));
        if (text === "/menu" || text === "/start" || text === "☰ Menu") {
          const sent = await tg(env, "sendMessage", {
            chat_id: chat.id,
            text: "<b>Muse</b>\nYour control panel. Tap an action, or just type or send a voice message.",
            parse_mode: "HTML",
            reply_markup: MENU,
          });
          ackMessageId = sent?.result?.message_id ?? null;
        } else if (update.callback_query) {
          ctx.waitUntil(tg(env, "answerCallbackQuery", {
            callback_query_id: update.callback_query.id, text: "Working on it…",
          }));
          const action = String(update.callback_query.data || "").replace(/^menu:/, "");
          const cached = await env.DB.prepare("SELECT value FROM cache WHERE key = ?").bind(action).first();
          if (cached && update.callback_query.message) {
            const screen = JSON.parse(cached.value);
            ctx.waitUntil(tg(env, "editMessageText", {
              chat_id: chat.id,
              message_id: update.callback_query.message.message_id,
              text: screen.text,
              parse_mode: "HTML",
              reply_markup: screen.reply_markup,
            }));
          } else if (update.callback_query.message) {
            ctx.waitUntil(tg(env, "editMessageText", {
              chat_id: chat.id,
              message_id: update.callback_query.message.message_id,
              text: "⏳ Loading…",
              parse_mode: "HTML",
            }));
          }
        } else if (update.message) {
          const sent = await tg(env, "sendMessage", {
            chat_id: chat.id, text: "⏳ Got it — working on it.",
          });
          ackMessageId = sent?.result?.message_id ?? null;
        }
      }

      await env.DB.prepare(
        "INSERT OR IGNORE INTO queue (update_id, payload, ack_message_id, received_at) VALUES (?, ?, ?, ?)"
      ).bind(update.update_id, JSON.stringify(update), ackMessageId, new Date().toISOString()).run();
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
      const { key, text, reply_markup } = await req.json().catch(() => ({}));
      if (!/^[a-z0-9_-]{1,40}$/.test(key || "") || typeof text !== "string") {
        return Response.json({ ok: false, error: "key and text required" }, { status: 400 });
      }
      await env.DB.prepare(
        "INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
      ).bind(key, JSON.stringify({ text, reply_markup }), new Date().toISOString()).run();
      return Response.json({ ok: true });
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
