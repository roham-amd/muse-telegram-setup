import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "./helpers/worker-harness.mjs";

const upd = (id, text, from = 42, chatType = "private") => ({ update_id: id, message: { message_id: 1000 + id, text, from: { id: from }, chat: { id: from, type: chatType } } });

test("pause toggles on webhook, held messages get one notice, callbacks answered without edit", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await h.webhook(upd(1, "/pause@MyBot"));
  assert.equal((await h.query("SELECT value FROM settings WHERE key='paused'"))[0].value, "1");
  assert.ok(h.telegramCalls.some(c => c.method === "sendMessage" && c.params.text.includes("Paused")));
  const before = h.telegramCalls.length;
  await h.webhook(upd(2, "hello"));
  await h.webhook(upd(3, "again"));
  const notices = h.telegramCalls.slice(before).filter(c => c.method === "sendMessage" && c.params.text.includes("Paused — queued"));
  assert.equal(notices.length, 1);
  const cb = { update_id: 4, callback_query: { id: "cbp", from: { id: 42 }, data: "menu:today", message: { message_id: 5, chat: { id: 42, type: "private" } } } };
  await h.webhook(cb);
  assert.equal(h.telegramCalls.some(c => c.method === "editMessageText"), false);
  assert.equal(h.telegramCalls.some(c => c.method === "answerCallbackQuery" && c.params.text === "Paused — queued"), true);
  const held = await h.query("SELECT ack_message_id FROM queue WHERE update_id IN (2,3)");
  assert.deepEqual(held.map(r => r.ack_message_id), [null, null]);
});

test("paused claim SQL returns held updates after /resume; pause and resume are not queued", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await h.webhook(upd(1, "/pause"));
  for (let i = 2; i <= 28; i++) await h.webhook(upd(i, "msg " + i));
  await h.webhook(upd(29, "/status"));
  await h.webhook(upd(30, "/status", 99)); // non-owner is refused/not queued
  // /status is fast-pathed in the Worker while paused: card sent, nothing queued.
  assert.equal((await h.query("SELECT update_id FROM queue WHERE update_id IN (1,29)")).length, 0);
  assert.ok(h.telegramCalls.some(c => c.method === "sendMessage" && c.params.text.includes("Status")));
  await h.webhook(upd(31, "/resume"));
  assert.equal((await h.query("SELECT value FROM settings WHERE key='paused'"))[0].value, "0");
  assert.ok((await h.query("SELECT value AS resumed_at FROM settings WHERE key='resumed_at'"))[0].resumed_at);
  assert.equal((await h.query("SELECT update_id FROM queue WHERE update_id=31")).length, 0);
  const resumed = await h.api("POST", "/claim", { body: { limit: 100 } });
  assert.equal(resumed.data.items[0].update_id, 2);
  assert.equal(resumed.data.items.length, 27);
});

test("paused ● Status label is fast-pathed, not queued", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await h.webhook(upd(1, "/pause"));
  await h.webhook(upd(2, "hello"));
  await h.webhook(upd(3, "● Status"));
  assert.equal((await h.query("SELECT update_id FROM queue WHERE update_id=3")).length, 0);
  assert.ok(h.telegramCalls.some(c => c.method === "sendMessage" && c.params.text.includes("Status")));
});

test("claim fails closed 503 when pause flag read fails", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await h.webhook(upd(1, "hello"));
  h.failSetting("paused");
  try {
    const res = await h.api("POST", "/claim", { body: {} });
    assert.equal(res.status, 503);
    assert.equal(res.data.error.code, "pause_state_unavailable");
    assert.equal((await h.query("SELECT status FROM queue WHERE update_id=1"))[0].status, "pending");
  } finally { h.failSetting("paused", false); }
});
