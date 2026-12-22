import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "./helpers/worker-harness.mjs";

const upd = (id, text = "hello") => ({
  update_id: id,
  message: { message_id: 1000 + id, text, from: { id: 42 }, chat: { id: 42, type: "private" } },
});

test("outbound auto-derives correlation_id from u:<update_id>: idempotency keys and keeps explicit values", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  const derived = await h.api("POST", "/outbound", {
    body: { idempotency_key: "u:5:final", type: "text", text: "hi" },
  });
  assert.equal(derived.status, 200);
  assert.equal(derived.data.item.correlation_id, "u:5");
  const explicit = await h.api("POST", "/outbound", {
    body: { idempotency_key: "u:6:final", type: "text", text: "hi", correlation_id: "custom:6" },
  });
  assert.equal(explicit.data.item.correlation_id, "custom:6");
  const unrelated = await h.api("POST", "/outbound", {
    body: { idempotency_key: "reminder:7", type: "text", text: "hi" },
  });
  assert.equal(unrelated.data.item.correlation_id, null);
});

test("trace returns queue, correlated outbound, actions, and an ordered timeline", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await h.webhook(upd(7));
  const claim = await h.api("POST", "/claim", { body: {} });
  assert.equal(claim.status, 200);
  const nowIso = new Date().toISOString();
  h.exec(
    "INSERT INTO actions (update_id, action_key, status, detail, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    7, "send-email", "succeeded", "message-id-1", nowIso, nowIso,
  );
  const out = await h.api("POST", "/outbound", {
    body: { idempotency_key: "u:7:final", type: "text", text: "SECRET-BODY" },
  });
  assert.equal(out.data.item.status, "delivered");

  const res = await h.api("GET", "/trace?key=u:7");
  assert.equal(res.status, 200);
  assert.equal(res.data.schema_version, 1);
  assert.equal(res.data.ok, true);
  assert.equal(res.data.key, "u:7");
  assert.equal(res.data.queue.update_id, 7);
  assert.equal(res.data.outbound.length, 1);
  assert.equal(res.data.outbound[0].idempotency_key, "u:7:final");
  assert.equal(res.data.actions.length, 1);
  assert.equal(res.data.actions[0].action_key, "send-email");
  assert.equal(res.data.actions[0].status, "succeeded");
  const events = res.data.timeline.map(e => e.event);
  for (const expected of ["received", "first_claimed", "claimed", "outbound_created", "outbound_delivered", "action_succeeded"]) {
    assert.ok(events.includes(expected), `missing timeline event ${expected}: ${events.join(", ")}`);
  }
  const timestamps = res.data.timeline.map(e => e.at);
  assert.deepEqual(timestamps, [...timestamps].sort());
  assert.equal(JSON.stringify(res.data.outbound).includes("SECRET-BODY"), false);
  assert.equal((await h.api("GET", "/trace?key=bad")).status, 400);
  assert.equal((await h.api("GET", "/trace?key=u:999")).data.queue, null);
  assert.equal((await h.api("GET", "/trace?key=u:7", { token: "wrong" })).status, 403);
});

test("renew extends only claimed rows for the matching token and reports fencing reasons", async (t) => {
  const h = createHarness({ CLAIM_LEASE_SECONDS: "60" }); t.after(() => h.close()); await h.ensureSchema();
  for (const id of [10, 11]) await h.webhook(upd(id));
  const claim = (await h.api("POST", "/claim", { body: {} })).data;
  h.exec("UPDATE queue SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE update_id IN (10, 11)");

  const renewed = await h.api("POST", "/renew", { body: { claim_token: claim.claim_token, keys: ["u:10", "u:999", "bad"] } });
  assert.equal(renewed.status, 200);
  assert.deepEqual(renewed.data.renewed, ["u:10"]);
  assert.deepEqual(renewed.data.rejected.map(r => [r.key, r.reason]), [["u:999", "not_found"], ["bad", "invalid_key"]]);
  const lease = (await h.query("SELECT lease_expires_at FROM queue WHERE update_id=10"))[0].lease_expires_at;
  assert.ok(Date.parse(lease) > Date.now() + 30_000);
  assert.equal(Date.parse(renewed.data.lease_expires_at), Date.parse(lease));

  const wrong = await h.api("POST", "/renew", { body: { claim_token: "wrong", keys: ["u:11"] } });
  assert.equal(wrong.status, 200);
  assert.deepEqual(wrong.data.renewed, []);
  assert.equal(wrong.data.rejected[0].reason, "wrong_lease");
  assert.equal((await h.query("SELECT lease_expires_at FROM queue WHERE update_id=11"))[0].lease_expires_at, "2000-01-01T00:00:00.000Z");

  const all = await h.api("POST", "/renew", { body: { claim_token: claim.claim_token } });
  assert.deepEqual(all.data.renewed.sort(), ["u:10", "u:11"]);
  assert.equal(all.data.rejected.length, 0);
  assert.equal((await h.query("SELECT lease_expires_at FROM queue WHERE update_id=11"))[0].lease_expires_at, all.data.lease_expires_at);
  assert.equal((await h.api("POST", "/renew", { body: {} })).status, 400);
  assert.equal((await h.api("POST", "/renew", { body: { claim_token: "x", keys: [] } })).status, 400);
  assert.equal((await h.api("POST", "/renew", { body: { claim_token: "x", keys: ["u:1"] }, token: "wrong" })).status, 403);
});
