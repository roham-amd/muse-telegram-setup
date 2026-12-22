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

test("paused claim SQL returns only owner /resume and /status beyond backlog limit; resume clears pause", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await h.webhook(upd(1, "/pause"));
  for (let i = 2; i <= 28; i++) await h.webhook(upd(i, "msg " + i));
  await h.webhook(upd(29, "/status"));
  await h.webhook(upd(30, "/status", 99)); // non-owner is refused/not queued
  const claimed = await h.api("POST", "/claim", { body: { limit: 25 } });
  assert.deepEqual(claimed.data.items.map(i => i.update_id), [29]);
  assert.ok(claimed.data.claim_token);
  await h.api("POST", "/ack", { body: { keys: ["u:29"], claim_token: claimed.data.claim_token } });
  await h.webhook(upd(31, "/resume"));
  assert.equal((await h.query("SELECT value FROM settings WHERE key='paused'"))[0].value, "0");
  assert.ok((await h.query("SELECT value AS resumed_at FROM settings WHERE key='resumed_at'"))[0].resumed_at);
  const resumed = await h.api("POST", "/claim", { body: { limit: 100 } });
  assert.equal(resumed.data.items[0].update_id, 1);
  assert.ok(resumed.data.items.some(i => i.update_id === 31));
});

test("paused claim includes owner private ● Status label and stores status command", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await h.webhook(upd(1, "/pause"));
  await h.webhook(upd(2, "hello"));
  await h.webhook(upd(3, "● Status"));
  const row = (await h.query("SELECT command FROM queue WHERE update_id=3"))[0];
  assert.equal(row.command, "status");
  const claimed = await h.api("POST", "/claim", { body: { limit: 25 } });
  assert.deepEqual(claimed.data.items.map(i => i.update_id), [3]);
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
