import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "./helpers/worker-harness.mjs";

const upd = (id, text = "hello") => ({ update_id: id, message: { message_id: 1000 + id, text, from: { id: 42 }, chat: { id: 42, type: "private" } } });

test("claim is exclusive, ordered, and lease expiry retries with backoff then dead", async (t) => {
  const h = createHarness({ MAX_ATTEMPTS: "2", CLAIM_LEASE_SECONDS: "60" }); t.after(() => h.close());
  await h.ensureSchema();
  for (const id of [1, 2, 3]) await h.webhook(upd(id));
  const a = await h.api("POST", "/claim", { body: { limit: 2 } });
  assert.deepEqual(a.data.items.map(i => i.update_id), [1, 2]); assert.ok(a.data.claim_token);
  const rest = await h.api("POST", "/claim", { body: {} });
  assert.deepEqual(rest.data.items.map(i => i.update_id), [3]);
  assert.equal((await h.api("POST", "/claim", { body: {} })).data.items.length, 0);
  h.exec("UPDATE queue SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE update_id=1");
  const b = await h.api("POST", "/claim", { body: {} });
  assert.equal(b.data.items.length, 0); // item 1 reaped into backoff; 2/3 still leased
  // claim reaped item 1 only after backoff: set next_attempt_at past, then reclaim once; expire again -> dead
  h.exec("UPDATE queue SET next_attempt_at='2000-01-01T00:00:00.000Z' WHERE update_id=1");
  const row = (await h.api("POST", "/claim", { body: {} })).data.items.find(i => i.update_id === 1);
  assert.equal(row.attempts, 2);
  h.exec("UPDATE queue SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE update_id=1");
  await h.api("POST", "/claim", { body: {} });
  const dead = (await h.query("SELECT status, last_error FROM queue WHERE update_id=1"))[0];
  assert.equal(dead.status, "dead"); assert.equal(JSON.parse(dead.last_error).code, "lease_expired");
  assert.equal(JSON.parse(dead.last_error).retryable, false);
});

test("ack is fenced by claim token, partial success is 200 with reasons, retry is already_done", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await h.webhook(upd(10)); await h.webhook(upd(11));
  const claim = (await h.api("POST", "/claim", { body: {} })).data;
  const res = await h.api("POST", "/ack", { body: { keys: ["u:10", "u:999", "bad", "u:11"], claim_token: claim.claim_token } });
  assert.equal(res.status, 200); assert.equal(res.data.ok, true);
  assert.deepEqual([...res.data.acknowledged].sort(), ["u:10", "u:11"]);
  assert.equal(res.data.rejected.find(r => r.key === "u:999").reason, "not_found");
  assert.equal(res.data.rejected.find(r => r.key === "bad").reason, "invalid_key");
  const done = (await h.query("SELECT status, claim_token, acked_at FROM queue WHERE update_id=10"))[0];
  assert.equal(done.status, "done"); assert.equal(done.claim_token, claim.claim_token); assert.ok(done.acked_at);
  const again = await h.api("POST", "/ack", { body: { keys: ["u:10"], claim_token: claim.claim_token } });
  assert.deepEqual(again.data.already_done, ["u:10"]);
  // reclaim with a different token, old token must be rejected as wrong_lease
  await h.webhook(upd(12));
  const c1 = (await h.api("POST", "/claim", { body: {} })).data;
  h.exec("UPDATE queue SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE update_id=12");
  await h.api("POST", "/claim", { body: {} }); // reaps expired lease into backoff
  h.exec("UPDATE queue SET next_attempt_at='2000-01-01T00:00:00.000Z' WHERE update_id=12");
  const c2 = (await h.api("POST", "/claim", { body: {} })).data;
  assert.notEqual(c1.claim_token, c2.claim_token);
  const stale = await h.api("POST", "/ack", { body: { keys: ["u:12"], claim_token: c1.claim_token } });
  assert.equal(stale.status, 200);
  assert.equal(stale.data.rejected[0].reason, "wrong_lease");
});

test("fail uses permanent allowlist, retry_after, and per-key resulting state", async (t) => {
  const h = createHarness({ MAX_ATTEMPTS: "2" }); t.after(() => h.close()); await h.ensureSchema();
  for (const id of [20, 21]) await h.webhook(upd(id));
  const claim = (await h.api("POST", "/claim", { body: {} })).data;
  const t0 = Date.now();
  const res = await h.api("POST", "/fail", { body: {
    keys: ["u:20", "u:21"], claim_token: claim.claim_token,
    error: { code: "chat_not_found", message: "no chat", retryable: true }
  }});
  assert.equal(res.data.results.every(r => r.outcome === "dead"), true);
  const permanentDead = (await h.query("SELECT status, last_error FROM queue WHERE update_id=20"))[0];
  assert.equal(permanentDead.status, "dead");
  assert.equal(JSON.parse(permanentDead.last_error).retryable, false);

  await h.webhook(upd(22)); await h.webhook(upd(23));
  const c = (await h.api("POST", "/claim", { body: {} })).data;
  const r = await h.api("POST", "/fail", { body: { keys: ["u:22"], claim_token: c.claim_token, error: { code: "rate_limited", message: "slow", retry_after: 45 } } });
  assert.equal(r.data.results[0].outcome, "retried");
  const next = Date.parse(r.data.results[0].next_attempt_at);
  assert.ok(Math.abs(next - (t0 + 45000)) < 5000);
  const r2 = await h.api("POST", "/fail", { body: { keys: ["u:23"], claim_token: c.claim_token, error: { code: "temporary", message: "oops", retryable: false } } });
  assert.equal(r2.data.results[0].outcome, "retried"); // retryable:false is not trusted
  assert.equal(r2.data.results[0].status, "pending");
});

test("attempt-cap /fail dead-letters with retryable false while retries keep retryable true", async (t) => {
  const h = createHarness({ MAX_ATTEMPTS: "2" }); t.after(() => h.close()); await h.ensureSchema();
  await h.webhook(upd(40));
  const c1 = (await h.api("POST", "/claim", { body: {} })).data;
  const r1 = await h.api("POST", "/fail", { body: {
    keys: ["u:40"], claim_token: c1.claim_token, error: { code: "temporary", message: "oops" },
  } });
  assert.equal(r1.data.results[0].outcome, "retried");
  const retried = (await h.query("SELECT status, last_error FROM queue WHERE update_id=40"))[0];
  assert.equal(retried.status, "pending");
  assert.equal(JSON.parse(retried.last_error).retryable, true);
  h.exec("UPDATE queue SET next_attempt_at='2000-01-01T00:00:00.000Z' WHERE update_id=40");
  const c2 = (await h.api("POST", "/claim", { body: {} })).data;
  const r2 = await h.api("POST", "/fail", { body: {
    keys: ["u:40"], claim_token: c2.claim_token, error: { code: "temporary", message: "oops" },
  } });
  assert.equal(r2.data.results[0].outcome, "dead");
  const row = (await h.query("SELECT status, last_error FROM queue WHERE update_id=40"))[0];
  assert.equal(row.status, "dead");
  const err = JSON.parse(row.last_error);
  assert.equal(err.code, "temporary"); assert.equal(err.retryable, false);
});

test("GET /queue stays a read-only diagnostics view with auth", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await h.webhook(upd(30));
  assert.equal((await h.api("GET", "/queue", { token: "wrong" })).status, 403);
  const res = await h.api("GET", "/queue");
  assert.equal(res.data.schema_version, 1);
  assert.equal(res.data.items[0].key, "u:30");
  assert.equal(res.data.items[0].update.update_id, 30);
  assert.equal((await h.query("SELECT status FROM queue WHERE update_id=30"))[0].status, "pending");
});

test("100-key claim/ack/fail batches stay within D1's 100-parameter limit", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  const seed = (from, count) => {
    for (let id = from; id < from + count; id++) {
      h.exec(
        "INSERT INTO queue (update_id, payload, received_at, status) VALUES (?, ?, ?, 'pending')",
        id, JSON.stringify(upd(id)), new Date().toISOString()
      );
    }
  };
  const maxBound = { value: 0 };
  const db = h.env.DB;
  const originalPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const stmt = originalPrepare(sql);
    const originalBind = stmt.bind.bind(stmt);
    stmt.bind = (...params) => {
      maxBound.value = Math.max(maxBound.value, params.length);
      if (params.length > 100) {
        throw new Error(`statement binds ${params.length} parameters (D1 limit is 100): ${sql.slice(0, 80)}`);
      }
      return originalBind(...params);
    };
    return stmt;
  };
  const keysFor = (from) => Array.from({ length: 100 }, (_, i) => `u:${from + i}`);

  seed(1, 100);
  const ackClaim = await h.api("POST", "/claim", { body: { limit: 100 } });
  assert.equal(ackClaim.data.items.length, 100);
  const ack = await h.api("POST", "/ack", { body: { keys: keysFor(1), claim_token: ackClaim.data.claim_token } });
  assert.equal(ack.status, 200);
  assert.equal(ack.data.acknowledged.length, 100);
  assert.equal(ack.data.results.length, 100);
  assert.equal(ack.data.rejected.length, 0);
  assert.equal((await h.query("SELECT COUNT(*) n FROM queue WHERE status='done'"))[0].n, 100);

  seed(101, 100);
  const failClaim = await h.api("POST", "/claim", { body: { limit: 100 } });
  assert.equal(failClaim.data.items.length, 100);
  const fail = await h.api("POST", "/fail", { body: {
    keys: keysFor(101), claim_token: failClaim.data.claim_token,
    error: { code: "temporary", message: "retry" },
  } });
  assert.equal(fail.status, 200);
  assert.equal(fail.data.retried.length, 100);
  assert.equal(fail.data.results.length, 100);
  assert.equal(fail.data.rejected.length, 0);
  assert.equal((await h.query("SELECT COUNT(*) n FROM queue WHERE update_id BETWEEN 101 AND 200 AND status='pending'"))[0].n, 100);
  assert.ok(maxBound.value <= 100);
});
