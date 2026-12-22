import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "./helpers/worker-harness.mjs";

const upd = (id, text, extra = {}) => ({
  update_id: id,
  message: {
    message_id: 1000 + id,
    text,
    from: { id: 42 },
    chat: { id: 42, type: "private" },
    ...extra,
  },
});
const cb = (id, data) => ({
  update_id: id,
  callback_query: {
    id: "cb" + id,
    from: { id: 42 },
    data,
    message: { message_id: 50, chat: { id: 42, type: "private" } },
  },
});
const syncSessions = (h, sessions, active_id = sessions[0]?.id, extra = {}) =>
  h.api("POST", "/sync/sessions", { body: { active_id, next_number: Math.max(0, ...sessions.map(s => s.number)) + 1, sessions, ...extra } });
const session = (number, title, extra = {}) => ({
  id: `s${number}`, number, title,
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
  archived: false,
  ...extra,
});
const sentTexts = (h) => h.telegramCalls.filter(c => c.method === "sendMessage").map(c => c.params.text);
const lastKeyboard = (h, method = "sendMessage") => {
  const call = [...h.telegramCalls].reverse().find(c => c.method === method);
  return call?.params.reply_markup?.inline_keyboard ?? [];
};
const allCallbackData = (h, method = "sendMessage") =>
  lastKeyboard(h, method).flat().map(b => b.callback_data);

test("fast path: sync, sessions/status/help/pending handled without queueing", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await syncSessions(h, [session(1, "Main")]);
  await h.api("POST", "/sync/pending", { body: { actions: { a1: { status: "pending", description: "Pick one", options: { x: "X" }, callback_format: "pick:a1:<x>" } } } });
  await h.webhook(upd(1, "/chats"));
  await h.webhook(upd(2, "/status"));
  await h.webhook(upd(3, "/help"));
  await h.webhook(upd(4, "/pending"));
  await h.webhook(upd(5, "/newchat Work"));
  await h.webhook(cb(6, "sess:archive:s1"));
  assert.equal((await h.query("SELECT update_id FROM queue")).length, 0);
  const sessions = await h.api("GET", "/sync/sessions");
  assert.equal(sessions.data.sessions.length, 2);
  assert.equal(sessions.data.sessions.find(s => s.id === "s1").archived, true);
});

test("fast path: pending decision recorded once and queued for execution", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await h.api("POST", "/sync/pending", { body: { actions: { a1: { status: "pending", description: "Pick one", options: { x: "X" }, callback_format: "pick:a1:<x>" } } } });
  await h.webhook(cb(1, "pick:a1:x"));
  await h.webhook(cb(2, "pick:a1:x"));
  const rows = await h.query("SELECT payload FROM queue");
  assert.equal(rows.length, 1);
  assert.ok(rows[0].payload.includes("fastpath_decision"));
  const answers = h.telegramCalls.filter(c => c.method === "answerCallbackQuery").map(c => c.params.text);
  assert.ok(answers.includes("Already decided."));
});

test("pending actions without an explicit status are listed and approved once", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await h.api("POST", "/sync/pending", {
    body: { actions: { abc123: { description: "Send the email?", expires_at: "2999-01-01T00:00:00Z" } } },
  });
  await h.webhook(upd(1, "/pending"));
  assert.ok(sentTexts(h).some(text => text.includes("Send the email?")));
  assert.ok(allCallbackData(h).includes("approve:abc123"));
  await h.webhook(cb(2, "approve:abc123"));
  const rows = await h.query("SELECT payload FROM queue");
  assert.equal(rows.length, 1);
  assert.equal(JSON.parse(rows[0].payload).fastpath_decision.choice, "approve");
  const pending = (await h.api("GET", "/sync/pending")).data.actions;
  assert.equal(pending.abc123.status, "approved");
  const card = h.telegramCalls.filter(c => c.method === "editMessageText").at(-1)?.params.text ?? "";
  assert.match(card, /Recorded: <b>Approve<\/b>/);
  assert.match(card, /Muse/);
  assert.doesNotMatch(card, /Claude/);
  await h.webhook(cb(3, "approve:abc123"));
  assert.equal((await h.query("SELECT payload FROM queue")).length, 1);
});

test("pending options without callback_format fall back to approve and deny buttons", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await h.api("POST", "/sync/pending", {
    body: { actions: { p1: { description: "Choose", options: { a: "A" }, expires_at: "2999-01-01T00:00:00Z" } } },
  });
  await h.webhook(upd(1, "/pending"));
  const data = allCallbackData(h);
  assert.ok(data.includes("approve:p1"));
  assert.ok(data.includes("deny:p1"));
});

test("sync-pending removes actions absent from the snapshot and rejects overlong ids", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await h.api("POST", "/sync/pending", { body: { actions: { a1: { description: "One" }, a2: { description: "Two" } } } });
  await h.api("POST", "/sync/pending", { body: { actions: { a2: { description: "Two" } } } });
  const pending = (await h.api("GET", "/sync/pending")).data;
  assert.deepEqual(Object.keys(pending.actions), ["a2"]);
  assert.equal(pending.actions.a2.status, "pending");
  const longId = "x".repeat(60);
  const bad = await h.api("POST", "/sync/pending", { body: { actions: { [longId]: { description: "Too long" } } } });
  assert.equal(bad.status, 400);
});

test("delete confirm queues history cleanup, tombstones the session, and blocks stale resurrection", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  const snapshot = [session(1, "Main"), session(2, "Work")];
  await syncSessions(h, snapshot);
  await h.webhook(cb(1, "sess:delete:s2"));
  await h.webhook(cb(2, "sess:delete-confirm:s2"));
  const rows = await h.query("SELECT command, payload FROM queue");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].command, "session-delete");
  assert.equal(JSON.parse(rows[0].payload).fastpath_session_delete.session_id, "s2");
  const sessions = (await h.api("GET", "/sync/sessions")).data;
  assert.deepEqual(sessions.sessions.map(s => s.id), ["s1"]);
  assert.equal((await h.query("SELECT id FROM tg_session_tombstones")).length, 1);
  await syncSessions(h, snapshot);
  const after = (await h.api("GET", "/sync/sessions")).data;
  assert.deepEqual(after.sessions.map(s => s.id), ["s1"]);
});

test("sync-sessions merges newer Worker state instead of clobbering it", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  const old = [session(1, "Main")];
  await syncSessions(h, old);
  await h.webhook(upd(1, "/newchat Work"));
  const created = (await h.api("GET", "/sync/sessions")).data;
  assert.equal(created.active_id, "s2");
  await syncSessions(h, old);
  const merged = (await h.api("GET", "/sync/sessions")).data;
  assert.deepEqual(merged.sessions.map(s => s.id), ["s1", "s2"]);
  assert.equal(merged.active_id, "s2");
  const newer = [session(1, "Main", { updated_at: "2999-01-01T00:00:00.000Z" })];
  await syncSessions(h, newer);
  const switched = (await h.api("GET", "/sync/sessions")).data;
  assert.equal(switched.active_id, "s1");
  assert.equal(switched.sessions.find(s => s.id === "s2").title, "Work");
  const replaced = await syncSessions(h, newer, "s1", { replace: true });
  assert.equal(replaced.status, 200);
  assert.deepEqual(replaced.data.sessions.map(s => s.id), ["s1"]);
  await syncSessions(h, [session(1, "Main"), session(2, "Work")]);
  const afterReplace = (await h.api("GET", "/sync/sessions")).data;
  assert.deepEqual(afterReplace.sessions.map(s => s.id), ["s1"]);
  const dup = await h.api("POST", "/sync/sessions", {
    body: { active_id: "s1", next_number: 3, sessions: [session(1, "A"), session(1, "B")] },
  });
  assert.equal(dup.status, 400);
});

test("queued private messages capture the active session at enqueue time", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await syncSessions(h, [session(1, "Main"), session(2, "Work")], "s1");
  await h.webhook(upd(1, "first message"));
  await h.webhook(upd(2, "/chat 2"));
  await h.webhook(upd(3, "second message"));
  const rows = await h.query("SELECT update_id, payload FROM queue ORDER BY update_id");
  assert.equal(rows.length, 2);
  assert.equal(JSON.parse(rows[0].payload).fastpath_session_id, "s1");
  assert.equal(JSON.parse(rows[1].payload).fastpath_session_id, "s2");
  await h.webhook(upd(4, "/newchat Task chat | do this", { entities: [{ type: "bot_command", offset: 0, length: 8 }] }));
  const taskRow = (await h.query("SELECT payload FROM queue WHERE update_id = 4"))[0];
  const task = JSON.parse(taskRow.payload);
  assert.equal(task.fastpath_newchat.session_id, "s3");
  assert.equal(task.message.text, "do this");
  assert.equal(task.message.entities, undefined);
});

test("menu, start, menu:menu, pause, and resume are fast-pathed without queueing", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await h.webhook(upd(1, "/menu"));
  await h.webhook(upd(2, "/start"));
  await h.webhook(cb(3, "menu:menu"));
  await h.webhook(upd(4, "☰ Menu"));
  assert.equal((await h.query("SELECT update_id FROM queue")).length, 0);
  assert.ok(sentTexts(h).some(text => text.includes("<b>Muse</b>")));
  assert.ok(h.telegramCalls.some(c => c.method === "editMessageText" && c.params.text.includes("<b>Muse</b>")));
  await h.webhook(upd(5, "/pause"));
  assert.equal((await h.query("SELECT value FROM settings WHERE key='paused'"))[0].value, "1");
  assert.equal((await h.query("SELECT update_id FROM queue")).length, 0);
  await h.webhook(upd(6, "/resume"));
  assert.equal((await h.query("SELECT value FROM settings WHERE key='paused'"))[0].value, "0");
  assert.equal((await h.query("SELECT update_id FROM queue")).length, 0);
  assert.ok(sentTexts(h).some(text => text.includes("Resumed")));
});

test("cancel clears Worker awaiting and queues a structured cleanup update", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await syncSessions(h, [session(1, "Main")]);
  await h.webhook(cb(1, "sess:rename:s1"));
  await h.webhook(upd(2, "💬 Chats"));
  const state = (await h.api("GET", "/sync/sessions")).data;
  assert.equal(state.sessions[0].title, "Main");
  assert.equal((await h.query("SELECT key FROM settings WHERE key='fp_awaiting'")).length, 0);
  await h.webhook(cb(3, "sess:rename:s1"));
  await h.webhook(upd(4, "/cancel"));
  const rows = await h.query("SELECT command, payload FROM queue");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].command, "cancel");
  assert.ok(JSON.parse(rows[0].payload).fastpath_cancel);
  assert.equal((await h.query("SELECT key FROM settings WHERE key='fp_awaiting'")).length, 0);
  assert.ok(sentTexts(h).some(text => text.includes("Cancelled")));
});

test("redelivered newchat during a slow Telegram send creates only one session", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await syncSessions(h, [session(1, "Main")]);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let entered;
  const enteredPromise = new Promise(resolve => { entered = resolve; });
  h.onTelegram = async (method) => {
    if (method === "sendMessage") {
      entered();
      await gate;
    }
    return { status: 200, body: { ok: true, result: { message_id: 900 } } };
  };
  const first = h.webhook(upd(1, "/newchat Dup"));
  await enteredPromise;
  await h.webhook(upd(1, "/newchat Dup"));
  release();
  await first;
  const state = (await h.api("GET", "/sync/sessions")).data;
  assert.equal(state.sessions.length, 2);
  assert.equal(state.sessions.filter(s => s.title === "Dup").length, 1);
});

test("repeated card taps treat message is not modified as success", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await syncSessions(h, [session(1, "Main")]);
  h.onTelegram = (method) => method === "editMessageText"
    ? { status: 400, body: { ok: false, error_code: 400, description: "Bad Request: message is not modified: specified new message content and reply markup are exactly the same" } }
    : { status: 200, body: { ok: true, result: { message_id: 700 } } };
  await h.webhook(cb(1, "menu:chats"));
  assert.ok(h.telegramCalls.some(c => c.method === "editMessageText"));
  assert.equal(h.telegramCalls.some(c => c.method === "sendMessage"), false);
  assert.equal((await h.query("SELECT update_id FROM queue")).length, 0);
});

test("status card includes cache, wake, and pickup diagnostics", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await h.webhook(upd(1, "/status"));
  const text = sentTexts(h).at(-1);
  assert.match(text, /Pickup/);
  assert.match(text, /Cache/);
  assert.match(text, /Wake/);
});

test("deterministic actions held while paused remain queued and claimable after resume", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await syncSessions(h, [session(1, "Main")]);
  await h.webhook(upd(1, "/pause"));
  const before = h.telegramCalls.length;
  await h.webhook(upd(2, "/chats"));
  assert.equal((await h.query("SELECT update_id FROM queue WHERE update_id=2")).length, 1);
  assert.equal(h.telegramCalls.slice(before).some(c => c.method === "sendMessage" && c.params.text.includes("Telegram chats")), false);
  await h.webhook(upd(3, "/resume"));
  const claimed = await h.api("POST", "/claim", { body: { limit: 10 } });
  assert.deepEqual(claimed.data.items.map(i => i.update_id), [2]);
});

test("fast-path sync endpoints stay within the 50-subrequest budget with large snapshots", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  const proto = Object.getPrototypeOf(h.env.DB.prepare("SELECT 1"));
  const originals = {};
  let dbCalls = 0;
  for (const method of ["first", "all", "run"]) {
    originals[method] = proto[method];
    proto[method] = async function (...args) { dbCalls++; return originals[method].apply(this, args); };
  }
  const originalBatch = h.env.DB.batch.bind(h.env.DB);
  h.env.DB.batch = async (statements) => { dbCalls++; return originalBatch(statements); };
  try {
    const sessions = Array.from({ length: 100 }, (_, i) => session(i + 1, `Chat ${i + 1}`));
    const actions = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`a${i}`, { description: "x" }]));
    dbCalls = 0;
    assert.equal((await syncSessions(h, sessions)).status, 200);
    const sessionsCalls = dbCalls;
    dbCalls = 0;
    assert.equal((await h.api("POST", "/sync/pending", { body: { actions } })).status, 200);
    const pendingCalls = dbCalls;
    assert.ok(sessionsCalls < 50, `sync-sessions used ${sessionsCalls} subrequests`);
    assert.ok(pendingCalls < 50, `sync-pending used ${pendingCalls} subrequests`);
  } finally {
    for (const method of ["first", "all", "run"]) proto[method] = originals[method];
    h.env.DB.batch = originalBatch;
  }
});

test("maintenance purges old tg_seen, expired pending, and decided pending rows", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  h.exec("INSERT INTO tg_seen (update_id, seen_at) VALUES (1, '2020-01-01T00:00:00.000Z')");
  h.exec("INSERT INTO tg_pending (id, payload, status, expires_at, updated_at) VALUES ('old', '{}', 'approved', NULL, '2020-01-01T00:00:00.000Z')");
  h.exec("INSERT INTO tg_pending (id, payload, status, expires_at, updated_at) VALUES ('expired', '{}', 'pending', '2020-01-01T00:00:00.000Z', '2026-12-22T00:00:00.000Z')");
  await h.scheduled();
  assert.equal((await h.query("SELECT * FROM tg_seen")).length, 0);
  assert.equal((await h.query("SELECT * FROM tg_pending")).length, 0);
});
