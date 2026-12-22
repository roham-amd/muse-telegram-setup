import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "./helpers/worker-harness.mjs";

test("action ledger accepts valid statuses and preserves created_at on upsert", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  const first = await h.api("POST", "/action", {
    body: { update_id: 7, action_key: "send-email", status: "started", detail: "smtp-1" },
  });
  assert.equal(first.status, 200);
  assert.equal(first.data.schema_version, 1);
  assert.equal(first.data.ok, true);
  assert.equal(first.data.action.update_id, 7);
  assert.equal(first.data.action.action_key, "send-email");
  assert.equal(first.data.action.status, "started");
  assert.equal(first.data.action.detail, "smtp-1");
  assert.ok(first.data.action.created_at);
  assert.equal(first.data.action.created_at, first.data.action.updated_at);

  for (const [idx, status] of ["succeeded", "failed", "unknown"].entries()) {
    const res = await h.api("POST", "/action", {
      body: { update_id: 100 + idx, action_key: `side:${status}`, status },
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.action.status, status);
    assert.equal(res.data.action.detail, null);
  }

  const upserted = await h.api("POST", "/action", {
    body: { update_id: 7, action_key: "send-email", status: "succeeded", detail: "msg-1" },
  });
  assert.equal(upserted.status, 200);
  assert.equal(upserted.data.action.status, "succeeded");
  assert.equal(upserted.data.action.detail, "msg-1");
  assert.equal(upserted.data.action.created_at, first.data.action.created_at);
  assert.ok(Date.parse(upserted.data.action.updated_at) >= Date.parse(first.data.action.updated_at));
  assert.equal((await h.query("SELECT COUNT(*) n FROM actions WHERE update_id=7"))[0].n, 1);
  assert.equal((await h.api("GET", "/actions?update_id=7")).data.actions[0].status, "succeeded");
});

test("actions endpoint filters by update_id and optional key and requires auth", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await h.api("POST", "/action", { body: { update_id: 1, action_key: "send-email", status: "succeeded" } });
  await h.api("POST", "/action", { body: { update_id: 1, action_key: "purchase", status: "started" } });
  await h.api("POST", "/action", { body: { update_id: 2, action_key: "send-email", status: "failed" } });

  const all = await h.api("GET", "/actions?update_id=1");
  assert.equal(all.status, 200);
  assert.deepEqual(all.data.actions.map(a => a.action_key).sort(), ["purchase", "send-email"]);
  const one = await h.api("GET", "/actions?update_id=1&action_key=send-email");
  assert.equal(one.data.actions.length, 1);
  assert.equal(one.data.actions[0].update_id, 1);
  assert.equal(one.data.actions[0].action_key, "send-email");
  const none = await h.api("GET", "/actions?update_id=999");
  assert.deepEqual(none.data.actions, []);
  assert.equal((await h.api("GET", "/actions?update_id=abc")).status, 400);
  assert.equal((await h.api("GET", "/actions?update_id=1", { token: "wrong" })).status, 403);
  assert.equal((await h.api("GET", "/actions?update_id=1", { token: null })).status, 403);
});

test("action endpoint validates all fields", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  const bad = [
    [{ body: [] }, "invalid_body"],
    [{ body: { action_key: "k", status: "started" } }, "invalid_update_id"],
    [{ body: { update_id: 0, action_key: "k", status: "started" } }, "invalid_update_id"],
    [{ body: { update_id: "7", action_key: "k", status: "started" } }, "invalid_update_id"],
    [{ body: { update_id: 7, action_key: "", status: "started" } }, "invalid_action_key"],
    [{ body: { update_id: 7, action_key: "x".repeat(201), status: "started" } }, "invalid_action_key"],
    [{ body: { update_id: 7, action_key: "k", status: "done" } }, "invalid_action_status"],
    [{ body: { update_id: 7, action_key: "k", status: "started", detail: 5 } }, "invalid_detail"],
    [{ body: { update_id: 7, action_key: "k", status: "started", detail: "x".repeat(2001) } }, "invalid_detail"],
  ];
  for (const [args, code] of bad) {
    const res = await h.api("POST", "/action", args);
    assert.equal(res.status, 400, code);
    assert.equal(res.data.error.code, code);
  }
  assert.equal((await h.api("POST", "/action", { body: {}, token: "wrong" })).status, 403);
  assert.equal((await h.query("SELECT COUNT(*) n FROM actions"))[0].n, 0);
});

test("retention purges aged action rows and keeps fresh rows", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  h.exec("INSERT INTO actions (update_id, action_key, status, created_at, updated_at) VALUES (1, 'old', 'succeeded', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z')");
  await h.api("POST", "/action", { body: { update_id: 2, action_key: "fresh", status: "started" } });
  await h.scheduled();
  assert.equal((await h.query("SELECT COUNT(*) n FROM actions WHERE action_key='old'"))[0].n, 0);
  assert.equal((await h.query("SELECT COUNT(*) n FROM actions WHERE action_key='fresh'"))[0].n, 1);
});
