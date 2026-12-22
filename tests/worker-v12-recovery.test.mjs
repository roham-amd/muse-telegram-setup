import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "./helpers/worker-harness.mjs";

const payload = JSON.stringify({
  message: { text: "SECRET REQUEST BODY", from: { id: 42 }, chat: { id: 42, type: "private" } },
});

const seedDeadQueue = (h, id, opts = {}) => {
  const now = opts.now ?? new Date().toISOString();
  h.exec(
    `INSERT INTO queue (update_id, payload, ack_message_id, received_at, status, attempts,
       dead_at, last_error, sender_id, chat_type, command)
     VALUES (?, ?, ?, ?, 'dead', ?, ?, ?, 42, 'private', ?)`,
    id, payload, opts.ack ?? 500 + id, now, opts.attempts ?? 2, now,
    JSON.stringify(opts.error ?? { code: "temporary", message: "boom" }), opts.command ?? null
  );
};

const recoveryCallback = (h, data, opts = {}) => h.webhook({
  update_id: opts.updateId ?? 9000 + Math.floor(Math.random() * 1000),
  callback_query: {
    id: opts.id ?? "rcb",
    from: { id: opts.from ?? 42 },
    data,
    message: {
      message_id: opts.messageId ?? 500,
      chat: { id: opts.chatId ?? 42, type: opts.chatType ?? "private" },
    },
  },
});

const callbackAnswers = (h) => h.telegramCalls.filter(c => c.method === "answerCallbackQuery");

const flattenMarkup = (raw) => {
  const markup = typeof raw === "string" ? JSON.parse(raw) : raw;
  return (markup.inline_keyboard ?? []).flat().map(button => button.callback_data);
};

test("dead queue notice attaches Retry, Details, and Discard buttons", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  seedDeadQueue(h, 11);
  await h.scheduled();
  const notice = (await h.query("SELECT reply_markup, origin, status FROM outbound WHERE idempotency_key='sweep:dead:11'"))[0];
  assert.equal(notice.origin, "sweeper");
  assert.equal(notice.status, "pending");
  const data = flattenMarkup(notice.reply_markup);
  assert.deepEqual(data, ["rq:r:11", "rq:i:11", "rq:d:11"]);
});

test("dead and uncertain outbound items get one recovery notice with outbound buttons and no loop", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  h.onTelegram = () => ({ status: 400, body: { ok: false, error_code: 400, description: "Bad Request: chat not found" } });
  const dead = await h.api("POST", "/outbound", {
    body: { idempotency_key: "u:1:final", type: "text", text: "hello" },
  });
  assert.equal(dead.data.item.status, "dead");
  const deadId = dead.data.item.id;
  h.onTelegram = () => { throw new TypeError("fetch failed"); };
  const uncertain = await h.api("POST", "/outbound", {
    body: { idempotency_key: "u:2:final", type: "text", text: "maybe sent" },
  });
  assert.equal(uncertain.data.item.status, "uncertain");
  const uncertainId = uncertain.data.item.id;

  await h.scheduled();
  const notices = await h.query("SELECT id, idempotency_key, origin, status, text, reply_markup, chat_id, correlation_id FROM outbound WHERE origin='recovery' ORDER BY idempotency_key");
  assert.equal(notices.length, 2);
  const deadNotice = notices.find(n => n.text.includes("failed"));
  const uncertainNotice = notices.find(n => n.text.includes("uncertain"));
  assert.ok(deadNotice); assert.ok(uncertainNotice);
  assert.equal(deadNotice.idempotency_key, `recover:notice:${deadId}`);
  assert.equal(uncertainNotice.idempotency_key, `recover:notice:${uncertainId}`);
  assert.match(deadNotice.text, /chat_not_found/);
  assert.match(uncertainNotice.text, /ambiguous_send/);
  assert.equal(deadNotice.chat_id, "42");
  assert.equal(deadNotice.correlation_id, "u:1");
  assert.deepEqual(flattenMarkup(deadNotice.reply_markup), [`ro:r:${deadId}`, `ro:i:${deadId}`, `ro:d:${deadId}`]);
  assert.deepEqual(flattenMarkup(uncertainNotice.reply_markup), [`ro:r:${uncertainId}`, `ro:i:${uncertainId}`, `ro:d:${uncertainId}`]);
  assert.equal((await h.query("SELECT recovery_notified_at FROM outbound WHERE id=?", deadId))[0].recovery_notified_at !== null, true);
  assert.equal((await h.query("SELECT recovery_notified_at FROM outbound WHERE id=?", uncertainId))[0].recovery_notified_at !== null, true);

  h.onTelegram = () => ({ status: 200, body: { ok: true, result: { message_id: 900 } } });
  await h.scheduled();
  const delivered = (await h.query("SELECT status FROM outbound WHERE origin='recovery'")).map(r => r.status);
  assert.deepEqual(delivered, ["delivered", "delivered"]);

  // A dead recovery notice must not create another recovery notice.
  h.exec("UPDATE outbound SET status='dead', dead_at=?, recovery_notified_at=NULL WHERE origin='recovery'", new Date().toISOString());
  await h.scheduled();
  assert.equal((await h.query("SELECT COUNT(*) n FROM outbound WHERE origin='recovery'"))[0].n, 2);
});

test("queue recovery callbacks: details, retry, ledger block, discard, owner-only, while paused", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  seedDeadQueue(h, 21, { error: { code: "temporary", message: "boom" } });
  h.exec("INSERT INTO actions (update_id, action_key, status, detail, created_at, updated_at) VALUES (21, 'send-email', 'succeeded', 'msg-1', ?, ?)",
    new Date().toISOString(), new Date().toISOString());
  const queueCount = (await h.query("SELECT COUNT(*) n FROM queue"))[0].n;

  let res = await recoveryCallback(h, "rq:i:21", { id: "details-1" });
  assert.equal(res.status, 200);
  assert.equal((await h.query("SELECT COUNT(*) n FROM queue"))[0].n, queueCount);
  let answer = callbackAnswers(h).find(c => c.params.callback_query_id === "details-1");
  assert.ok(answer); assert.match(answer.params.text, /Details sent/i);
  let detail = h.telegramCalls.filter(c => c.method === "sendMessage").at(-1);
  assert.match(detail.params.text, /u:21/);
  assert.match(detail.params.text, /send-email/);
  assert.match(detail.params.text, /succeeded/);
  assert.equal(detail.params.text.includes("SECRET REQUEST BODY"), false);

  res = await recoveryCallback(h, "rq:r:21", { id: "retry-blocked" });
  assert.equal(res.status, 200);
  answer = callbackAnswers(h).find(c => c.params.callback_query_id === "retry-blocked");
  assert.equal(answer.params.show_alert, true);
  assert.match(answer.params.text, /send-email/);
  assert.equal((await h.query("SELECT status FROM queue WHERE update_id=21"))[0].status, "dead");

  // Only failed (known no-effect) ledger entries still allow a retry.
  seedDeadQueue(h, 22);
  h.exec("INSERT INTO actions (update_id, action_key, status, created_at, updated_at) VALUES (22, 'send-email', 'failed', ?, ?)",
    new Date().toISOString(), new Date().toISOString());
  await recoveryCallback(h, "rq:r:22", { id: "retry-ok" });
  const retried = (await h.query("SELECT status, attempts, dead_at, last_error, ack_message_id FROM queue WHERE update_id=22"))[0];
  assert.equal(retried.status, "pending");
  assert.equal(retried.attempts, 0);
  assert.equal(retried.dead_at, null);
  assert.equal(retried.last_error, null);
  assert.equal(retried.ack_message_id, 522);

  // started and unknown also block automatic retry.
  for (const [id, status] of [[23, "started"], [24, "unknown"]]) {
    seedDeadQueue(h, id);
    h.exec("INSERT INTO actions (update_id, action_key, status, created_at, updated_at) VALUES (?, 'purchase', ?, ?, ?)",
      id, status, new Date().toISOString(), new Date().toISOString());
    await recoveryCallback(h, `rq:r:${id}`, { id: `block-${id}` });
    assert.equal((await h.query("SELECT status FROM queue WHERE update_id=?", id))[0].status, "dead");
  }

  seedDeadQueue(h, 25);
  await recoveryCallback(h, "rq:d:25", { id: "discard-25" });
  const discarded = (await h.query("SELECT status, acked_at, dead_at FROM queue WHERE update_id=25"))[0];
  assert.equal(discarded.status, "done");
  assert.ok(discarded.acked_at);
  assert.equal(discarded.dead_at, null);

  // While paused, recovery callbacks still work and are not queued.
  h.exec("INSERT INTO settings (key, value, updated_at) VALUES ('paused', '1', ?) ON CONFLICT(key) DO UPDATE SET value='1'", new Date().toISOString());
  seedDeadQueue(h, 26);
  const beforePaused = (await h.query("SELECT COUNT(*) n FROM queue"))[0].n;
  await recoveryCallback(h, "rq:i:26", { id: "paused-details" });
  assert.equal((await h.query("SELECT COUNT(*) n FROM queue"))[0].n, beforePaused);
  assert.ok(callbackAnswers(h).find(c => c.params.callback_query_id === "paused-details"));

  // Non-owner recovery callbacks are ignored (not answered, not applied).
  const beforeNonOwner = callbackAnswers(h).length;
  await recoveryCallback(h, "rq:d:26", { id: "non-owner", from: 99, chatId: 99 });
  assert.equal(callbackAnswers(h).length, beforeNonOwner);
  assert.equal((await h.query("SELECT status FROM queue WHERE update_id=26"))[0].status, "dead");
});

test("outbound recovery callbacks retry, discard, and send details without leaking body", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  h.onTelegram = () => ({ status: 400, body: { ok: false, error_code: 400, description: "Bad Request: chat not found" } });
  const failed = await h.api("POST", "/outbound", {
    body: { idempotency_key: "u:30:final", type: "text", text: "SECRET OUTBOUND BODY" },
  });
  const failedId = failed.data.item.id;
  await h.scheduled();
  const queueBefore = (await h.query("SELECT COUNT(*) n FROM queue"))[0].n;

  await recoveryCallback(h, `ro:i:${failedId}`, { id: "odetails" });
  assert.equal((await h.query("SELECT COUNT(*) n FROM queue"))[0].n, queueBefore);
  const detail = h.telegramCalls.filter(c => c.method === "sendMessage").at(-1);
  assert.match(detail.params.text, /chat_not_found/);
  assert.match(detail.params.text, /u:30:final/);
  assert.equal(detail.params.text.includes("SECRET OUTBOUND BODY"), false);

  h.onTelegram = () => ({ status: 200, body: { ok: true, result: { message_id: 777 } } });
  await recoveryCallback(h, `ro:r:${failedId}`, { id: "oretry" });
  const retried = (await h.query("SELECT status, attempts, delivered_at, error FROM outbound WHERE id=?", failedId))[0];
  assert.equal(retried.status, "delivered");
  assert.equal(retried.attempts, 1);
  assert.ok(retried.delivered_at);
  assert.equal(retried.error, null);
  const answer = callbackAnswers(h).find(c => c.params.callback_query_id === "oretry");
  assert.match(answer.params.text, /delivered/i);

  h.onTelegram = () => { throw new TypeError("fetch failed"); };
  const uncertain = await h.api("POST", "/outbound", {
    body: { idempotency_key: "u:31:final", type: "text", text: "maybe" },
  });
  const uncertainId = uncertain.data.item.id;
  assert.equal(uncertain.data.item.status, "uncertain");
  await recoveryCallback(h, `ro:d:${uncertainId}`, { id: "odiscard" });
  const discarded = (await h.query("SELECT status, discarded_at FROM outbound WHERE id=?", uncertainId))[0];
  assert.equal(discarded.status, "discarded");
  assert.ok(discarded.discarded_at);
  const status = await h.api("GET", "/status");
  assert.equal(status.data.outbound.discarded, 1);
  assert.equal((await h.query("SELECT COUNT(*) n FROM queue"))[0].n, queueBefore);
});
