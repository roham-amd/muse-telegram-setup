import { API_SCHEMA_VERSION } from "./config.js";
import { setSetting } from "./settings.js";

export async function ensureFastPathTables(env) {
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

export const QUEUE_COLUMN_DEFS = [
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

export const CACHE_COLUMN_DEFS = [
  ["expires_at", "TEXT"],
];

export const OUTBOUND_V12_COLUMN_DEFS = [
  ["recovery_notified_at", "TEXT"],
  ["scheduled_for", "TEXT"],
  ["discarded_at", "TEXT"],
];

export async function migrateV12(env) {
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

export async function addMissingColumns(env, table, defs) {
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
    // Legacy upgrade adds queue.dead_at; upgrade already-migrated v1 databases once.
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

