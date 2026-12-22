import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "./helpers/worker-harness.mjs";
import * as workerModule from "../relay/worker.js";

test("fresh schema has v1 tables, columns and version", async (t) => {
  const h = createHarness(); t.after(() => h.close());
  await h.ensureSchema();
  assert.equal((await h.query("SELECT value FROM settings WHERE key='db_schema_version'"))[0].value, "1");
  assert.equal((await h.query("SELECT value FROM settings WHERE key='relay_v12_ready'"))[0].value, "1");
  const qcols = (await h.query("PRAGMA table_info(queue)")).map(r => r.name);
  for (const c of ["status","claim_token","lease_expires_at","attempts","next_attempt_at","last_error","acked_at","stale_notified_at","dead_notified_at","wake_at","sender_id","chat_type","command","first_claimed_at"]) assert.ok(qcols.includes(c), c);
  const ocols = (await h.query("PRAGMA table_info(outbound)")).map(r => r.name);
  for (const c of ["idempotency_key","outcome","origin","supersede_key","payload_ref","sha256","size","mime","caption","status","lease_expires_at","scheduled_for","recovery_notified_at","discarded_at"]) assert.ok(ocols.includes(c), c);
  assert.ok((await h.query("PRAGMA table_info(cache)")).some(r => r.name === "expires_at"));
  const acols = (await h.query("PRAGMA table_info(actions)")).map(r => r.name);
  for (const c of ["update_id","action_key","status","detail","created_at","updated_at"]) assert.ok(acols.includes(c), c);
});

test("legacy database migrates in place to the current schema and keeps rows", async (t) => {
  const h = createHarness(); t.after(() => h.close());
  h.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)");
  h.exec("CREATE TABLE queue (update_id INTEGER PRIMARY KEY, payload TEXT NOT NULL, ack_message_id INTEGER, received_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', claim_token TEXT, claimed_at TEXT, lease_expires_at TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT, last_error TEXT, acked_at TEXT, dead_at TEXT, stale_notified_at TEXT, dead_notified_at TEXT, wake_at TEXT, sender_id INTEGER, chat_type TEXT, command TEXT)");
  h.exec("CREATE TABLE outbound (id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE, correlation_id TEXT, type TEXT NOT NULL, chat_id TEXT, text TEXT, message_id INTEGER, parse_mode TEXT DEFAULT 'HTML', reply_markup TEXT, reply_to_message_id INTEGER, payload_ref TEXT, sha256 TEXT, size INTEGER, mime TEXT, caption TEXT, status TEXT NOT NULL DEFAULT 'pending', outcome TEXT, origin TEXT NOT NULL DEFAULT 'api', supersede_key TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT, claim_token TEXT, claimed_at TEXT, lease_expires_at TEXT, error TEXT, telegram_message_id INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, delivered_at TEXT, dead_at TEXT)");
  h.exec("CREATE TABLE cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL, expires_at TEXT)");
  h.exec("INSERT INTO settings VALUES ('db_schema_version','1','2026-01-01T00:00:00.000Z')");
  h.exec("INSERT INTO settings VALUES ('queue_dead_at_v1','1','2026-01-01T00:00:00.000Z')");
  h.exec("INSERT INTO queue (update_id, payload, received_at, status, attempts, sender_id, chat_type) VALUES (7, ?, '2026-01-01T00:00:00.000Z', 'pending', 0, 42, 'private')", JSON.stringify({ message: { text: "keep", from: { id: 42 }, chat: { id: 42, type: "private" } } }));
  h.exec("INSERT INTO outbound (id, idempotency_key, type, chat_id, text, status, created_at, updated_at) VALUES ('o1','k1','text','42','keep','dead','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')");
  await h.ensureSchema();
  await h.ensureSchema(); // idempotent
  assert.equal((await h.query("SELECT value FROM settings WHERE key='relay_v12_ready'"))[0].value, "1");
  const qcols = (await h.query("PRAGMA table_info(queue)")).map(r => r.name);
  assert.ok(qcols.includes("first_claimed_at"));
  const ocols = (await h.query("PRAGMA table_info(outbound)")).map(r => r.name);
  for (const c of ["scheduled_for","recovery_notified_at","discarded_at"]) assert.ok(ocols.includes(c), c);
  assert.equal((await h.query("SELECT status FROM queue WHERE update_id=7"))[0].status, "pending");
  assert.equal((await h.query("SELECT status FROM outbound WHERE id='o1'"))[0].status, "dead");
  assert.equal((await h.query("SELECT COUNT(*) n FROM actions"))[0].n, 0);
});

test("legacy v1 database migrates in place and migration is idempotent", async (t) => {
  const h = createHarness(); t.after(() => h.close());
  h.exec("CREATE TABLE queue (update_id INTEGER PRIMARY KEY, payload TEXT NOT NULL, ack_message_id INTEGER, received_at TEXT NOT NULL)");
  h.exec("CREATE TABLE cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)");
  h.exec("INSERT INTO queue VALUES (1, ?, 5, '2026-01-01T00:00:00.000Z')", JSON.stringify({message:{text:"hi",from:{id:42},chat:{id:42,type:"private"}}}));
  h.exec("INSERT INTO queue VALUES (2, ?, 7, '2026-01-01T00:00:00.000Z')", "{not valid json");
  h.exec("INSERT INTO cache VALUES ('today', '{\"text\":\"x\"}', '2026-01-01T00:00:00.000Z')");
  await h.ensureSchema();
  await h.ensureSchema(); // idempotent
  const row = (await h.query("SELECT * FROM queue WHERE update_id=1"))[0];
  assert.equal(row.status, "pending"); assert.equal(row.attempts, 0); assert.equal(row.ack_message_id, 5);
  assert.equal(row.sender_id, 42); assert.equal(row.chat_type, "private");
  assert.equal(row.command, null);
  const bad = (await h.query("SELECT * FROM queue WHERE update_id=2"))[0];
  assert.equal(bad.status, "pending"); assert.equal(bad.attempts, 0); assert.equal(bad.ack_message_id, 7);
  assert.equal(bad.sender_id, null); assert.equal(bad.chat_type, null);
  assert.equal((await h.query("SELECT expires_at FROM cache WHERE key='today'"))[0].expires_at, null);
});

test("cfg uses documented defaults and validates numeric overrides", () => {
  assert.deepEqual(workerModule.cfg({}), {
    claimLeaseSeconds: 1800,
    maxAttempts: 3,
    staleAfterSeconds: 600,
    retentionDays: 7,
    deadRetentionDays: 30,
    outboundMaxAttempts: 5,
    wakeRetrySeconds: 600,
  });
  const custom = workerModule.cfg({
    CLAIM_LEASE_SECONDS: "60",
    MAX_ATTEMPTS: "2",
    STALE_AFTER_SECONDS: "0",
    RETENTION_DAYS: "abc",
    DEAD_RETENTION_DAYS: "-1",
    OUTBOUND_MAX_ATTEMPTS: "9",
    WAKE_RETRY_SECONDS: "Infinity",
  });
  assert.equal(custom.claimLeaseSeconds, 60);
  assert.equal(custom.maxAttempts, 2);
  assert.equal(custom.staleAfterSeconds, 600);
  assert.equal(custom.retentionDays, 7);
  assert.equal(custom.deadRetentionDays, 30);
  assert.equal(custom.outboundMaxAttempts, 9);
  assert.equal(custom.wakeRetrySeconds, 600);
});

test("D1 shim batches transactionally and failSetting rejects settings reads", async (t) => {
  const h = createHarness(); t.after(() => h.close());
  await h.ensureSchema();
  const batch = await h.env.DB.batch([
    h.env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)").bind("alpha", "1", "2026-01-01T00:00:00.000Z"),
    h.env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind("alpha"),
  ]);
  assert.equal(batch[0].success, true);
  assert.equal(batch[0].meta.changes, 1);
  assert.equal(batch[1].success, true);
  assert.equal(batch[1].results[0].value, "1");

  const ignored = await h.env.DB.prepare(
    "INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)"
  ).bind("alpha", "2", "2026-01-01T00:00:00.000Z").run();
  assert.equal(ignored.meta.changes, 0);

  h.failSetting("alpha");
  try {
    await assert.rejects(
      () => h.env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind("alpha").first(),
      /d1 down/,
    );
  } finally {
    h.failSetting("alpha", false);
  }
});
