import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "./helpers/worker-harness.mjs";

const okTelegram = (method) => {
  if (method === "getMe") {
    return { status: 200, body: { ok: true, result: { id: 1, username: "muse_test_bot" } } };
  }
  if (method === "getWebhookInfo") {
    return {
      status: 200,
      body: { ok: true, result: { url: "https://relay.test/telegram", pending_update_count: 0 } },
    };
  }
  if (method === "getMyCommands") {
    return { status: 200, body: { ok: true, result: [{ command: "menu", description: "Open menu" }] } };
  }
  return { status: 200, body: { ok: true, result: true } };
};

test("doctor reports all checks healthy after cron heartbeat and never returns secret values", async (t) => {
  const h = createHarness(); t.after(() => h.close());
  h.onTelegram = okTelegram;
  await h.scheduled();
  const res = await h.api("GET", "/doctor");
  assert.equal(res.status, 200);
  assert.equal(res.data.schema_version, 1);
  assert.equal(res.data.worker_version, "1.2.0");
  assert.equal(res.data.ok, true);
  assert.ok(res.data.checked_at);
  assert.deepEqual(res.data.checks.map(c => c.id), [
    "secrets", "owner_lock", "schema", "cron", "bot_token", "webhook", "bot_commands",
  ]);
  assert.equal(res.data.checks.every(c => c.ok === true), true);
  assert.ok(res.data.manual_steps.some(step => step.includes("/menu")));
  const methods = h.telegramCalls.map(c => c.method);
  for (const m of ["getMe", "getWebhookInfo", "getMyCommands"]) assert.ok(methods.includes(m), m);
  const serialized = JSON.stringify(res.data);
  for (const secret of ["test-bot-token", "hook-secret", "relay-key"]) {
    assert.equal(serialized.includes(secret), false);
  }
  assert.equal((await h.api("GET", "/doctor", { token: "wrong" })).status, 403);
  assert.equal((await h.api("GET", "/doctor", { token: null })).status, 403);
});

test("doctor flags missing secrets and owner configuration without skipping safe checks", async (t) => {
  const h = createHarness({ BOT_TOKEN: "", WEBHOOK_SECRET: "", OWNER_ID: "" }); t.after(() => h.close());
  const res = await h.api("GET", "/doctor");
  assert.equal(res.status, 200);
  assert.equal(res.data.ok, false);
  const byId = new Map(res.data.checks.map(c => [c.id, c]));
  assert.equal(byId.get("secrets").ok, false);
  assert.match(byId.get("secrets").detail, /BOT_TOKEN|WEBHOOK_SECRET|OWNER_ID/);
  assert.equal(byId.get("owner_lock").ok, false);
  assert.equal(byId.get("schema").ok, true);
  assert.equal(byId.get("cron").ok, false);
  assert.equal(byId.get("bot_token").ok, false);
  assert.equal(byId.get("webhook").ok, false);
  assert.equal(byId.get("bot_commands").ok, false);
  assert.equal(JSON.stringify(res.data).includes("relay-key"), false);
});

test("doctor flags stale cron, webhook mismatch, and missing bot commands", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  h.onTelegram = (method) => {
    if (method === "getMe") return { status: 200, body: { ok: true, result: { username: "muse_test_bot" } } };
    if (method === "getWebhookInfo") {
      return { status: 200, body: { ok: true, result: { url: "https://other.test/telegram", last_error_message: "bad" } } };
    }
    if (method === "getMyCommands") return { status: 200, body: { ok: true, result: [] } };
    return okTelegram(method);
  };
  let res = await h.api("GET", "/doctor");
  let byId = new Map(res.data.checks.map(c => [c.id, c]));
  assert.equal(byId.get("cron").ok, false);
  assert.match(byId.get("cron").detail, /never|cron/i);
  assert.equal(byId.get("webhook").ok, false);
  assert.match(byId.get("webhook").detail, /other\.test/);
  assert.equal(byId.get("bot_commands").ok, false);
  assert.equal(byId.get("bot_token").ok, true);

  h.exec("INSERT INTO settings (key, value, updated_at) VALUES ('cron_last_run_at','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z')");
  res = await h.api("GET", "/doctor");
  byId = new Map(res.data.checks.map(c => [c.id, c]));
  assert.equal(byId.get("cron").ok, false);
  assert.match(byId.get("cron").detail, /stale|2020/i);
});

test("doctor handles Telegram failures without throwing and reports failed checks", async (t) => {
  const h = createHarness(); t.after(() => h.close());
  h.onTelegram = () => { throw new TypeError("fetch failed"); };
  const res = await h.api("GET", "/doctor");
  assert.equal(res.status, 200);
  assert.equal(res.data.ok, false);
  const byId = new Map(res.data.checks.map(c => [c.id, c]));
  assert.equal(byId.get("bot_token").ok, false);
  assert.equal(byId.get("webhook").ok, false);
  assert.equal(byId.get("bot_commands").ok, false);
  assert.equal(byId.get("secrets").ok, true);
});
