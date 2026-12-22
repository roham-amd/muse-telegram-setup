import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "./helpers/worker-harness.mjs";

test("future send_at schedules outbound text without calling Telegram and duplicate returns same item", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  const sendAt = new Date(Date.now() + 3600_000).toISOString();
  const body = {
    idempotency_key: "reminder:sched-1",
    type: "text",
    text: "Drink water",
    send_at: sendAt,
  };
  const created = await h.api("POST", "/outbound", { body });
  assert.equal(created.status, 200);
  assert.equal(created.data.duplicate, false);
  assert.equal(created.data.item.status, "pending");
  assert.equal(created.data.item.attempts, 0);
  assert.equal(created.data.item.scheduled_for, sendAt);
  assert.equal(created.data.item.next_attempt_at, sendAt);
  assert.equal(created.data.item.discarded_at, null);
  assert.equal(h.telegramCalls.filter(c => c.method === "sendMessage").length, 0);
  const row = (await h.query("SELECT scheduled_for, next_attempt_at, attempts FROM outbound WHERE idempotency_key='reminder:sched-1'"))[0];
  assert.equal(row.scheduled_for, sendAt);
  assert.equal(row.next_attempt_at, sendAt);
  assert.equal(row.attempts, 0);

  const duplicate = await h.api("POST", "/outbound", { body });
  assert.equal(duplicate.data.duplicate, true);
  assert.equal(duplicate.data.item.id, created.data.item.id);
  assert.equal((await h.query("SELECT COUNT(*) n FROM outbound WHERE idempotency_key='reminder:sched-1'"))[0].n, 1);
  assert.equal(h.telegramCalls.filter(c => c.method === "sendMessage").length, 0);
});

test("scheduled outbound is delivered by cron once due and not before", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  const sendAt = new Date(Date.now() + 3600_000).toISOString();
  const created = await h.api("POST", "/outbound", {
    body: { idempotency_key: "reminder:sched-2", type: "text", text: "Take a break", send_at: sendAt },
  });
  assert.equal(created.data.item.status, "pending");
  await h.scheduled();
  assert.equal((await h.query("SELECT status FROM outbound WHERE idempotency_key='reminder:sched-2'"))[0].status, "pending");
  assert.equal(h.telegramCalls.filter(c => c.method === "sendMessage").length, 0);

  h.exec("UPDATE outbound SET next_attempt_at='2000-01-01T00:00:00.000Z' WHERE idempotency_key='reminder:sched-2'");
  await h.scheduled();
  const row = (await h.query("SELECT status, delivered_at, scheduled_for FROM outbound WHERE idempotency_key='reminder:sched-2'"))[0];
  assert.equal(row.status, "delivered");
  assert.ok(row.delivered_at);
  assert.equal(row.scheduled_for, sendAt);
  assert.equal(h.telegramCalls.filter(c => c.method === "sendMessage").length, 1);
  await h.scheduled();
  assert.equal(h.telegramCalls.filter(c => c.method === "sendMessage").length, 1);
});

test("send_at validation rejects bad dates and edit scheduling", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  for (const sendAt of ["not-a-date", "", 123, true]) {
    const res = await h.api("POST", "/outbound", {
      body: { idempotency_key: `bad-${String(sendAt)}`, type: "text", text: "x", send_at: sendAt },
    });
    assert.equal(res.status, 400, String(sendAt));
    assert.equal(res.data.error.code, "invalid_send_at");
  }
  const edit = await h.api("POST", "/outbound", {
    body: {
      idempotency_key: "edit-sched",
      type: "edit",
      message_id: 5,
      text: "x",
      send_at: new Date(Date.now() + 3600_000).toISOString(),
    },
  });
  assert.equal(edit.status, 400);
  assert.equal(edit.data.error.code, "send_at_not_supported");
  const past = await h.api("POST", "/outbound", {
    body: { idempotency_key: "past-sched", type: "text", text: "now", send_at: "2000-01-01T00:00:00.000Z" },
  });
  assert.equal(past.status, 200);
  assert.equal(past.data.item.status, "delivered");
  assert.equal(past.data.item.scheduled_for, "2000-01-01T00:00:00.000Z");
});
