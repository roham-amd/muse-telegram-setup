import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "./helpers/worker-harness.mjs";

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
  const dead = (await h.query("SELECT status, attempts, dead_at FROM outbound WHERE idempotency_key='cap'"))[0];
  assert.equal(dead.status, "dead"); assert.equal(dead.attempts, 2); assert.ok(dead.dead_at);
});
