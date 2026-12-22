import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "./helpers/worker-harness.mjs";

const msg = (id, text, from = 42, chatType = "private") => ({
  update_id: id,
  message: { message_id: id + 1000, text, from: { id: from }, chat: { id: from, type: chatType } }
});

test("duplicate update_id acks and queues once; non-owner refused", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await h.webhook(msg(1, "hello"));
  await h.webhook(msg(1, "hello"));
  assert.equal(h.telegramCalls.filter(c => c.method === "sendMessage").length, 1);
  assert.equal((await h.query("SELECT COUNT(*) n FROM queue"))[0].n, 1);
  await h.webhook(msg(2, "hi", 99));
  assert.equal((await h.query("SELECT COUNT(*) n FROM queue"))[0].n, 1);
  assert.match(h.telegramCalls.at(-1).params.text, /private/i);
  await h.webhook({ update_id: 3, callback_query: { id: "evil", from: { id: 99 }, data: "menu:today", message: { message_id: 5, chat: { id: 99, type: "private" } } } });
  assert.equal((await h.query("SELECT COUNT(*) n FROM queue"))[0].n, 1);
  assert.equal(h.telegramCalls.some(c => c.method === "answerCallbackQuery" && c.params.callback_query_id === "evil"), false);
});

test("typed /today serves cached screen, still queues, approve/deny never edit card", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  const cached = await h.api("POST", "/cache", { body: { key: "today", text: "<b>Today</b>", reply_markup: { inline_keyboard: [] }, ttl_seconds: 3600 } });
  assert.equal(cached.status, 200); assert.equal(cached.data.schema_version, 1);
  await h.webhook(msg(3, "/today"));
  const sent = h.telegramCalls.filter(c => c.method === "sendMessage").at(-1);
  assert.equal(sent.params.text, "<b>Today</b>"); assert.deepEqual(sent.params.reply_markup, { inline_keyboard: [] });
  const row = (await h.query("SELECT ack_message_id, status FROM queue WHERE update_id=3"))[0];
  assert.equal(row.status, "pending"); assert.ok(row.ack_message_id);
  const cb = { update_id: 4, callback_query: { id: "cb1", from: { id: 42 }, data: "approve:p1", message: { message_id: 77, chat: { id: 42, type: "private" } } } };
  await h.webhook(cb);
  assert.equal(h.telegramCalls.some(c => c.method === "editMessageText"), false);
  assert.equal(h.telegramCalls.some(c => c.method === "answerCallbackQuery" && c.params.callback_query_id === "cb1"), true);
});

test("menu callback edits cached screen; expired cache and invalid /cache rejected", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await h.api("POST", "/cache", { body: { key: "tasks", text: "<b>Tasks</b>", reply_markup: { inline_keyboard: [] } } });
  const cb = { update_id: 5, callback_query: { id: "cb2", from: { id: 42 }, data: "menu:tasks", message: { message_id: 78, chat: { id: 42, type: "private" } } } };
  await h.webhook(cb);
  assert.ok(h.telegramCalls.some(c => c.method === "editMessageText" && c.params.text === "<b>Tasks</b>"));
  await h.webhook(msg(6, "/menu"));
  assert.ok(h.telegramCalls.some(c => c.method === "sendMessage" && c.params.reply_markup?.inline_keyboard));
  h.exec("UPDATE cache SET expires_at='2000-01-01T00:00:00.000Z' WHERE key='tasks'");
  assert.equal((await h.api("POST", "/cache", { body: { key: "Bad Key", text: "x" } })).status, 400);
  assert.equal((await h.api("POST", "/cache", { body: { key: "tasks", text: "x", ttl_seconds: 1 } })).status, 400);
});

test("/setup and /teardown preserve Telegram response fields and add schema_version", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  h.onTelegram = (method) => method === "setWebhook"
    ? { status: 200, body: { ok: true, result: true, description: "Webhook was set" } }
    : { status: 200, body: { ok: true, result: true, description: "Webhook was deleted" } };
  const setup = await h.api("POST", "/setup", { body: {} });
  assert.equal(setup.status, 200);
  assert.deepEqual(setup.data, { ok: true, result: true, description: "Webhook was set", schema_version: 1 });
  assert.equal(h.telegramCalls.find(c => c.method === "setWebhook").params.url, "https://relay.test/telegram");
  const teardown = await h.api("POST", "/teardown", { body: {} });
  assert.equal(teardown.status, 200);
  assert.deepEqual(teardown.data, { ok: true, result: true, description: "Webhook was deleted", schema_version: 1 });
  h.onTelegram = () => { throw new TypeError("fetch failed"); };
  const failed = await h.api("POST", "/setup", { body: {} });
  assert.equal(failed.status, 200);
  assert.deepEqual(failed.data, { ok: false, schema_version: 1 });
});
