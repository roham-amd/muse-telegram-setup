import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "./helpers/worker-harness.mjs";

test("status reports queue/pause/outbound/cache/wake summaries without payload text", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await h.webhook({ update_id: 1, message: { message_id: 2, text: "TOP SECRET BODY", from: { id: 42 }, chat: { id: 42, type: "private" } } });
  h.exec("UPDATE queue SET status='dead', dead_at=?, last_error=? WHERE update_id=1", new Date().toISOString(), JSON.stringify({ code: "bad", message: "no", at: new Date().toISOString() }));
  h.exec("INSERT INTO settings VALUES ('paused','1',?) ON CONFLICT(key) DO UPDATE SET value='1'", new Date().toISOString());
  await h.webhook({ update_id: 2, message: { message_id: 3, text: "held", from: { id: 42 }, chat: { id: 42, type: "private" } } });
  h.exec("INSERT INTO outbound (id,idempotency_key,type,chat_id,text,status,origin,created_at,updated_at) VALUES ('o1','k1','text','42','x','uncertain','api',?,?)", new Date().toISOString(), new Date().toISOString());
  h.exec("INSERT INTO cache (key,value,updated_at,expires_at) VALUES ('old','{}',?,?)", new Date().toISOString(), "2000-01-01T00:00:00.000Z");
  const res = await h.api("GET", "/status");
  assert.equal(res.status, 200); assert.equal(res.data.schema_version, 1);
  assert.equal(res.data.queue.dead, 1); assert.equal(res.data.queue.dead_items.length, 1);
  assert.equal(res.data.pause.paused, true); assert.ok(res.data.pause.paused_since); assert.equal(res.data.pause.held, 1);
  assert.equal(res.data.outbound.uncertain, 1); assert.equal(res.data.cache.keys, 1); assert.equal(res.data.wake.key_registered, false);
  assert.equal(JSON.stringify(res.data).includes("TOP SECRET BODY"), false);
  assert.equal((await h.api("GET", "/status", { token: "wrong" })).status, 403);
});

test("status returns empty summaries and rejects missing auth", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  const res = await h.api("GET", "/status");
  assert.equal(res.status, 200);
  assert.equal(res.data.ok, true);
  assert.equal(res.data.worker_version, "1.2.0");
  assert.ok(res.data.now);
  assert.deepEqual(res.data.queue, {
    pending: 0, claimed: 0, dead: 0, done_retained: 0,
    oldest_pending_age_seconds: null, due_retries: 0, stale_notified: 0,
    pickup_latency_seconds: { avg: null, max: null, samples: 0 },
    dead_items: [],
  });
  assert.deepEqual(res.data.pause, { paused: false, paused_since: null, held: 0 });
  assert.deepEqual(res.data.outbound, {
    pending: 0, delivered: 0, dead: 0, superseded: 0, uncertain: 0, discarded: 0,
    due_retries: 0, dead_items: [],
  });
  assert.deepEqual(res.data.actions, { started: 0, succeeded: 0, failed: 0, unknown: 0 });
  assert.deepEqual(res.data.cache, { keys: 0, expired: 0 });
  assert.deepEqual(res.data.wake, { key_registered: false, last_wake_at: null });
  assert.deepEqual(res.data.cron, { last_run_at: null, age_seconds: null, stale: true });
  assert.equal((await h.api("GET", "/status", { token: null })).status, 403);
});

test("status computes retries, pause exemptions, expiry, wake metadata, and dead item caps", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const oldIso = new Date(nowMs - 120000).toISOString();
  const insertQueue = (id, status, opts = {}) => h.exec(
    `INSERT INTO queue (update_id,payload,received_at,status,first_claimed_at,sender_id,chat_type,command,
       next_attempt_at,stale_notified_at,wake_at,dead_at,last_error,attempts,acked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, JSON.stringify({ message: { text: "SECRET-DO-NOT-RETURN" } }),
    opts.received_at ?? nowIso, status, opts.first_claimed_at ?? null, opts.sender_id ?? 42, opts.chat_type ?? "private",
    opts.command ?? null, opts.next_attempt_at ?? null, opts.stale_notified_at ?? null,
    opts.wake_at ?? null, opts.dead_at ?? null, opts.last_error ?? null,
    opts.attempts ?? 0, opts.acked_at ?? null
  );
  insertQueue(1001, "pending", { received_at: oldIso, first_claimed_at: nowIso, command: "status", wake_at: "2026-01-01T00:00:00.000Z" });
  insertQueue(1002, "pending", { command: "resume" });
  insertQueue(1003, "pending", { command: "menu" });
  insertQueue(1004, "pending", { chat_type: "group" });
  insertQueue(1005, "pending", {
    command: "menu", next_attempt_at: "2000-01-01T00:00:00.000Z", stale_notified_at: nowIso,
  });
  insertQueue(1006, "pending", { next_attempt_at: "2999-01-01T00:00:00.000Z" });
  insertQueue(1007, "done", { acked_at: nowIso });
  insertQueue(1008, "claimed");
  for (let i = 0; i < 12; i++) {
    insertQueue(2000 + i, "dead", {
      dead_at: new Date(nowMs + i * 1000).toISOString(),
      last_error: JSON.stringify({ code: `bad-${i}`, message: "no" }),
      attempts: i,
    });
  }
  const insertOutbound = (id, key, status, opts = {}) => h.exec(
    `INSERT INTO outbound (id,idempotency_key,type,chat_id,text,status,origin,created_at,updated_at,dead_at,error,attempts,next_attempt_at,discarded_at)
     VALUES (?, ?, 'text', '42', 'SECRET-OUTBOUND-BODY', ?, 'api', ?, ?, ?, ?, ?, ?, ?)`,
    id, key, status, nowIso, nowIso, opts.dead_at ?? null,
    opts.error ? JSON.stringify(opts.error) : null, opts.attempts ?? 0,
    opts.next_attempt_at ?? null, opts.discarded_at ?? null
  );
  insertOutbound("o1", "k-delivered", "delivered");
  insertOutbound("o2", "k-superseded", "superseded");
  insertOutbound("o3", "k-pending", "pending", { next_attempt_at: "2000-01-01T00:00:00.000Z" });
  insertOutbound("o4", "k-dead", "dead", {
    dead_at: nowIso, error: { code: "chat_not_found", message: "gone" }, attempts: 2,
  });
  insertOutbound("o5", "k-uncertain", "uncertain", {
    error: { code: "ambiguous_send", message: "maybe" }, attempts: 1,
  });
  insertOutbound("o6", "k-discarded", "discarded", { discarded_at: nowIso });
  for (const status of ["started", "succeeded", "failed", "unknown"]) {
    h.exec("INSERT INTO actions (update_id, action_key, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      1001, `side:${status}`, status, nowIso, nowIso);
  }
  h.exec("INSERT INTO cache (key,value,updated_at,expires_at) VALUES ('live','{}',?,?)", nowIso, "2999-01-01T00:00:00.000Z");
  h.exec("INSERT INTO cache (key,value,updated_at,expires_at) VALUES ('old','{}',?,?)", nowIso, "2000-01-01T00:00:00.000Z");
  h.exec("INSERT INTO settings VALUES ('paused','1',?)", nowIso);
  h.exec("INSERT INTO settings VALUES ('paused_since',?,?)", oldIso, oldIso);
  h.exec("INSERT INTO settings VALUES ('wake_key_hash','abc123',?)", nowIso);
  h.exec("INSERT INTO settings VALUES ('cron_last_run_at',?,?)", nowIso, nowIso);

  const res = await h.api("GET", "/status");
  assert.equal(res.status, 200);
  const { data } = res;
  assert.equal(data.worker_version, "1.2.0");
  assert.equal(data.queue.pending, 6);
  assert.equal(data.queue.claimed, 1);
  assert.equal(data.queue.dead, 12);
  assert.equal(data.queue.done_retained, 1);
  assert.ok(data.queue.oldest_pending_age_seconds >= 119 && data.queue.oldest_pending_age_seconds <= 125);
  assert.equal(data.queue.due_retries, 1);
  assert.equal(data.queue.stale_notified, 1);
  assert.deepEqual(data.queue.pickup_latency_seconds, { avg: 120, max: 120, samples: 1 });
  assert.equal(data.queue.dead_items.length, 10);
  assert.deepEqual(data.queue.dead_items[0], {
    key: "u:2011",
    dead_at: new Date(nowMs + 11000).toISOString(),
    error: { code: "bad-11", message: "no" },
    attempts: 11,
  });
  assert.deepEqual(data.pause, { paused: true, paused_since: oldIso, held: 4 });
  assert.equal(data.outbound.pending, 1);
  assert.equal(data.outbound.delivered, 1);
  assert.equal(data.outbound.dead, 1);
  assert.equal(data.outbound.superseded, 1);
  assert.equal(data.outbound.uncertain, 1);
  assert.equal(data.outbound.discarded, 1);
  assert.equal(data.outbound.due_retries, 1);
  assert.equal(data.outbound.dead_items.length, 2);
  assert.deepEqual(data.actions, { started: 1, succeeded: 1, failed: 1, unknown: 1 });
  assert.equal(data.cron.last_run_at, nowIso);
  assert.ok(data.cron.age_seconds >= 0 && data.cron.age_seconds <= 5);
  assert.equal(data.cron.stale, false);
  assert.deepEqual(
    data.outbound.dead_items.find(item => item.idempotency_key === "k-uncertain"),
    { idempotency_key: "k-uncertain", dead_at: null, error: { code: "ambiguous_send", message: "maybe" }, attempts: 1 }
  );
  assert.deepEqual(data.cache, { keys: 2, expired: 1 });
  assert.deepEqual(data.wake, { key_registered: true, last_wake_at: "2026-01-01T00:00:00.000Z" });
  assert.equal(JSON.stringify(data).includes("SECRET"), false);
});
