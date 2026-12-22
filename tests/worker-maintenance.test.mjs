import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "./helpers/worker-harness.mjs";
import { enqueueSweeperEdit } from "../relay/worker.js";

const seedQueue = (h, o) => h.exec(
  "INSERT INTO queue (update_id,payload,ack_message_id,received_at,status) VALUES (?,?,?,?,?)",
  o.id, JSON.stringify({ message: { chat: { id: 42, type: "private" }, from: { id: 42 } } }),
  o.ack ?? null, o.received ?? "2026-01-01T00:00:00.000Z", o.status ?? "pending");

test("stale notice goes through outbound, defers on pending API edit, skips on delivered, sends on dead", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  seedQueue(h, { id: 1, ack: 501 });
  await h.scheduled();
  const item = (await h.query("SELECT origin,type,message_id,status,text FROM outbound WHERE idempotency_key='sweep:stale:42:501'"))[0];
  assert.equal(item.origin, "sweeper"); assert.equal(item.status, "pending"); assert.match(item.text, /Still working/);
  assert.ok((await h.query("SELECT stale_notified_at FROM queue WHERE update_id=1"))[0].stale_notified_at);
  await h.scheduled(); // delivers the pending sweeper edit
  assert.equal((await h.query("SELECT status FROM outbound WHERE idempotency_key='sweep:stale:42:501'"))[0].status, "delivered");
  assert.ok(h.telegramCalls.some(c => c.method === "editMessageText" && c.params.message_id === 501));
  // deferred when an api edit is pending; enqueued after it is dead
  seedQueue(h, { id: 2, ack: 502, received: "2026-01-01T00:00:01.000Z" });
  h.exec("INSERT INTO outbound (id,idempotency_key,type,chat_id,message_id,text,status,origin,supersede_key,created_at,updated_at,next_attempt_at) VALUES ('api2','api2','edit','42',502,'result','pending','api','card:42:502','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','2999-01-01T00:00:00.000Z')");
  await h.scheduled();
  assert.equal((await h.query("SELECT COUNT(*) n FROM outbound WHERE idempotency_key='sweep:stale:42:502'"))[0].n, 0);
  assert.equal((await h.query("SELECT stale_notified_at FROM queue WHERE update_id=2"))[0].stale_notified_at, null);
  h.exec("UPDATE outbound SET status='dead' WHERE id='api2'");
  await h.scheduled();
  assert.equal((await h.query("SELECT COUNT(*) n FROM outbound WHERE idempotency_key='sweep:stale:42:502'"))[0].n, 1);
});

test("pause excludes held stale items; post-resume grace applies; dead notices enqueue", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  seedQueue(h, { id: 10, ack: 601 });
  h.exec("INSERT INTO settings VALUES ('paused','1','2026-01-01T00:00:00.000Z')");
  await h.scheduled();
  assert.equal((await h.query("SELECT COUNT(*) n FROM outbound"))[0].n, 0);
  h.exec("INSERT INTO settings VALUES ('paused','0','2026-01-01T00:00:01.000Z') ON CONFLICT(key) DO UPDATE SET value='0'");
  h.exec("INSERT INTO settings VALUES ('resumed_at',?, '2026-01-01T00:00:01.000Z') ON CONFLICT(key) DO UPDATE SET value=excluded.value", new Date().toISOString());
  await h.scheduled();
  assert.equal((await h.query("SELECT COUNT(*) n FROM outbound WHERE origin='sweeper'"))[0].n, 0);
  h.exec("UPDATE settings SET value='2020-01-01T00:00:00.000Z' WHERE key='resumed_at'");
  await h.scheduled();
  assert.equal((await h.query("SELECT COUNT(*) n FROM outbound WHERE origin='sweeper'"))[0].n, 1);
  seedQueue(h, { id: 11, ack: 602, status: "dead" });
  await h.scheduled();
  assert.ok((await h.query("SELECT COUNT(*) n FROM outbound WHERE idempotency_key='sweep:dead:11'"))[0].n === 1);
});

test("retention purges aged done/dead/outbound/cache; expired outbound leases handled", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  seedQueue(h, { id: 20, status: "done", received: "2020-01-01T00:00:00.000Z" });
  h.exec("UPDATE queue SET acked_at='2020-01-01T00:00:00.000Z' WHERE update_id=20");
  seedQueue(h, { id: 21, status: "dead", received: "2020-01-01T00:00:00.000Z" });
  h.exec("UPDATE queue SET dead_at='2020-01-01T00:00:00.000Z' WHERE update_id=21");
  h.exec("INSERT INTO cache (key,value,updated_at,expires_at) VALUES ('old','{}','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z')");
  h.exec("INSERT INTO outbound (id,idempotency_key,type,chat_id,text,status,origin,created_at,updated_at,delivered_at) VALUES ('d1','d1','text','42','x','delivered','api','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z')");
  h.exec("INSERT INTO outbound (id,idempotency_key,type,chat_id,text,status,origin,created_at,updated_at,claim_token,lease_expires_at) VALUES ('t1','t1','text','42','x','pending','api','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z','tok','2000-01-01T00:00:00.000Z')");
  h.exec("INSERT INTO outbound (id,idempotency_key,type,chat_id,message_id,text,status,origin,supersede_key,created_at,updated_at,claim_token,lease_expires_at) VALUES ('e1','e1','edit','42',70,'x','pending','api','card:42:70','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z','tok2','2000-01-01T00:00:00.000Z')");
  await h.scheduled();
  assert.equal((await h.query("SELECT COUNT(*) n FROM queue WHERE update_id IN (20,21)"))[0].n, 0);
  assert.equal((await h.query("SELECT COUNT(*) n FROM cache WHERE key='old'"))[0].n, 0);
  assert.equal((await h.query("SELECT status FROM outbound WHERE id='d1'"))[0]?.status, undefined);
  assert.equal((await h.query("SELECT status FROM outbound WHERE id='t1'"))[0].status, "uncertain");
  assert.equal((await h.query("SELECT status FROM outbound WHERE id='e1'"))[0].status, "pending");
  assert.ok((await h.query("SELECT next_attempt_at FROM outbound WHERE id='e1'"))[0].next_attempt_at);
});

test("due outbound retry hits the attempt cap and dead-letters", async (t) => {
  const h = createHarness({ OUTBOUND_MAX_ATTEMPTS: "2" }); t.after(() => h.close()); await h.ensureSchema();
  h.onTelegram = () => ({ status: 500, body: { ok: false, error_code: 500, description: "Internal" } });
  const r = await h.api("POST", "/outbound", { body: { idempotency_key: "cap", type: "text", text: "x" } });
  assert.equal(r.data.item.status, "pending"); assert.equal(r.data.item.attempts, 1);
  h.exec("UPDATE outbound SET next_attempt_at='2000-01-01T00:00:00.000Z' WHERE idempotency_key='cap'");
  await h.scheduled();
  const dead = (await h.query("SELECT status, attempts, dead_at, error FROM outbound WHERE idempotency_key='cap'"))[0];
  assert.equal(dead.status, "dead"); assert.equal(dead.attempts, 2); assert.ok(dead.dead_at);
  const deadError = JSON.parse(dead.error);
  assert.equal(deadError.code, "telegram_server_error");
  assert.equal(deadError.retryable, false);
});

test("expired outbound edit lease at attempt cap dead-letters with retryable false", async (t) => {
  const h = createHarness({ OUTBOUND_MAX_ATTEMPTS: "1" }); t.after(() => h.close()); await h.ensureSchema();
  h.exec("INSERT INTO outbound (id,idempotency_key,type,chat_id,message_id,text,status,origin,supersede_key,created_at,updated_at,claim_token,lease_expires_at,attempts) VALUES ('lease-cap','lease-cap','edit','42',901,'x','pending','api','card:42:901','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','tok','2000-01-01T00:00:00.000Z',1)");
  await h.scheduled();
  const row = (await h.query("SELECT status, error FROM outbound WHERE id='lease-cap'"))[0];
  assert.equal(row.status, "dead");
  const err = JSON.parse(row.error);
  assert.equal(err.code, "lease_expired");
  assert.equal(err.retryable, false);
});

test("sweeper edit defers when blocking API edit transitions before fallback SELECT", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  const nowIso = new Date().toISOString();
  h.exec("INSERT INTO outbound (id,idempotency_key,type,chat_id,message_id,text,status,origin,supersede_key,created_at,updated_at,next_attempt_at) VALUES ('api-race','api-race','edit','42',777,'result','pending','api','card:42:777',?,?,'2999-01-01T00:00:00.000Z')", nowIso, nowIso);
  const originalBatch = h.env.DB.batch.bind(h.env.DB);
  let removed = false;
  h.env.DB.batch = async (statements) => {
    const res = await originalBatch(statements);
    if (!removed) {
      removed = true;
      h.exec("DELETE FROM outbound WHERE id='api-race'");
    }
    return res;
  };
  const params = {
    idempotencyKey: "sweep:stale:42:777",
    chatId: "42",
    messageId: 777,
    text: "stale",
    nowIso,
  };
  assert.equal(await enqueueSweeperEdit(h.env, params), "deferred");
  assert.equal((await h.query("SELECT COUNT(*) n FROM outbound WHERE idempotency_key='sweep:stale:42:777'"))[0].n, 0);
  assert.equal(await enqueueSweeperEdit(h.env, params), "enqueued");
});

test("maintenance stays within the 50-subrequest budget at capped backlog", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();

  const payload = JSON.stringify({ message: { chat: { id: 42, type: "private" }, from: { id: 42 } } });
  const insertQueue = (id, ack, status = "pending", received = "2026-01-01T00:00:00.000Z") => h.exec(
    "INSERT INTO queue (update_id,payload,ack_message_id,received_at,status) VALUES (?,?,?,?,?)",
    id, payload, ack, received, status);

  // 20 stale candidates: first 2 deferred by pending API edits, next 2 enqueued (cap = 4).
  for (let i = 1; i <= 20; i++) insertQueue(i, 2000 + i);
  for (let i = 1; i <= 2; i++) {
    h.exec(
      "INSERT INTO outbound (id,idempotency_key,type,chat_id,message_id,text,status,origin,supersede_key,created_at,updated_at,next_attempt_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
      `api-stale-${i}`, `api-stale-${i}`, "edit", "42", 2000 + i, "result", "pending", "api",
      `card:42:${2000 + i}`, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "2999-01-01T00:00:00.000Z");
  }

  // 20 dead candidates (cap = 4).
  for (let i = 1; i <= 20; i++) insertQueue(100 + i, 1000 + i, "dead");

  // 20 due outbound deliveries (cap = 4).
  for (let i = 1; i <= 20; i++) {
    const ts = new Date(Date.UTC(2026, 0, 2, 0, 0, i)).toISOString();
    h.exec(
      "INSERT INTO outbound (id,idempotency_key,type,chat_id,text,status,origin,attempts,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
      `due-${i}`, `due-${i}`, "text", "42", "x", "pending", "api", 0, ts, ts);
  }

  // Expired leases force both reap batches to execute too.
  insertQueue(500, null, "claimed", "2026-01-01T00:00:00.000Z");
  h.exec("UPDATE queue SET claim_token='old', lease_expires_at='2000-01-01T00:00:00.000Z', attempts=1 WHERE update_id=500");
  h.exec("INSERT INTO outbound (id,idempotency_key,type,chat_id,text,status,origin,created_at,updated_at,claim_token,lease_expires_at) VALUES ('lease-text','lease-text','text','42','x','pending','api','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','tok1','2000-01-01T00:00:00.000Z')");
  h.exec("INSERT INTO outbound (id,idempotency_key,type,chat_id,message_id,text,status,origin,supersede_key,created_at,updated_at,claim_token,lease_expires_at,attempts) VALUES ('lease-edit','lease-edit','edit','42',900,'x','pending','api','card:42:900','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','tok2','2000-01-01T00:00:00.000Z',0)");

  // Count executed D1 statements (one batch() call counts as one subrequest) plus Telegram fetches.
  let dbCalls = 0;
  const proto = Object.getPrototypeOf(h.env.DB.prepare("SELECT 1"));
  for (const method of ["first", "all", "run"]) {
    const original = proto[method];
    proto[method] = async function (...args) {
      dbCalls++;
      return original.apply(this, args);
    };
  }
  const originalBatch = h.env.DB.batch.bind(h.env.DB);
  h.env.DB.batch = async (statements) => {
    dbCalls++;
    return originalBatch(statements);
  };
  const tgBefore = h.telegramCalls.length;

  await h.scheduled();
  const totalSubrequests = dbCalls + (h.telegramCalls.length - tgBefore);

  assert.ok(totalSubrequests < 50, `expected < 50 subrequests, got ${totalSubrequests}`);
  assert.equal((await h.query("SELECT COUNT(*) n FROM outbound WHERE idempotency_key LIKE 'due-%' AND status='delivered'"))[0].n, 4);
  assert.equal((await h.query("SELECT COUNT(*) n FROM outbound WHERE idempotency_key LIKE 'sweep:stale:%'"))[0].n, 2);
  assert.equal((await h.query("SELECT COUNT(*) n FROM queue WHERE update_id BETWEEN 1 AND 2 AND stale_notified_at IS NOT NULL"))[0].n, 0);
  assert.equal((await h.query("SELECT COUNT(*) n FROM queue WHERE update_id BETWEEN 3 AND 4 AND stale_notified_at IS NOT NULL"))[0].n, 2);
  assert.equal((await h.query("SELECT COUNT(*) n FROM queue WHERE update_id > 4 AND update_id < 100 AND stale_notified_at IS NOT NULL"))[0].n, 0);
  assert.equal((await h.query("SELECT COUNT(*) n FROM outbound WHERE idempotency_key LIKE 'sweep:dead:%'"))[0].n, 4);
  assert.equal((await h.query("SELECT COUNT(*) n FROM queue WHERE update_id BETWEEN 101 AND 104 AND dead_notified_at IS NOT NULL"))[0].n, 4);
  assert.equal((await h.query("SELECT COUNT(*) n FROM queue WHERE update_id > 104 AND update_id < 500 AND dead_notified_at IS NOT NULL"))[0].n, 0);
});
