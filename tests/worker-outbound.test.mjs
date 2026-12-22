import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "./helpers/worker-harness.mjs";
import { tgRequest } from "../relay/worker.js";

test("text send succeeds once and duplicate idempotency key does not resend", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  const body = { idempotency_key: "reminder:1", type: "text", text: "<b>Hi</b>" };
  const a = await h.api("POST", "/outbound", { body });
  assert.equal(a.status, 200); assert.equal(a.data.duplicate, false);
  assert.equal(a.data.item.status, "delivered"); assert.equal(a.data.item.outcome, "delivered");
  const sent = h.telegramCalls.filter(c => c.method === "sendMessage");
  assert.equal(sent.length, 1); assert.equal(String(sent[0].params.chat_id), "42");
  const b = await h.api("POST", "/outbound", { body });
  assert.equal(b.data.duplicate, true); assert.equal(h.telegramCalls.filter(c => c.method === "sendMessage").length, 1);
});

test("edit not-modified is already_applied; other 400s are not swallowed", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  h.onTelegram = () => ({ status: 400, body: { ok: false, error_code: 400, description: "Bad Request: message is not modified: specified new message content..." } });
  const a = await h.api("POST", "/outbound", { body: { idempotency_key: "e1", type: "edit", message_id: 77, text: "same" } });
  assert.equal(a.data.item.status, "delivered"); assert.equal(a.data.item.outcome, "already_applied");
  h.onTelegram = () => ({ status: 400, body: { ok: false, error_code: 400, description: "Bad Request: message to edit not found" } });
  const b = await h.api("POST", "/outbound", { body: { idempotency_key: "e2", type: "edit", message_id: 78, text: "x" } });
  assert.notEqual(b.data.item.outcome, "already_applied"); assert.equal(b.data.item.status, "pending");
  h.onTelegram = () => ({ status: 400, body: { ok: false, error_code: 400, description: "Bad Request: message is not modified: x" } });
  const c = await h.api("POST", "/outbound", { body: { idempotency_key: "t1", type: "text", text: "hi" } });
  assert.notEqual(c.data.item.outcome, "already_applied");
});

test("429 retry_after, network text uncertain vs edit retry, media rejected", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  h.onTelegram = () => ({ status: 429, body: { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 77 } } });
  const r = await h.api("POST", "/outbound", { body: { idempotency_key: "t2", type: "text", text: "x" } });
  assert.equal(r.data.item.status, "pending");
  const delta = Date.parse((await h.query("SELECT next_attempt_at FROM outbound WHERE idempotency_key='t2'"))[0].next_attempt_at) - Date.now();
  assert.ok(delta > 65000 && delta < 90000);
  h.onTelegram = () => { throw new TypeError("fetch failed"); };
  const txt = await h.api("POST", "/outbound", { body: { idempotency_key: "t3", type: "text", text: "x" } });
  assert.equal(txt.data.item.status, "uncertain"); assert.equal(txt.data.item.error.code, "ambiguous_send");
  const ed = await h.api("POST", "/outbound", { body: { idempotency_key: "e3", type: "edit", message_id: 80, text: "x" } });
  assert.equal(ed.data.item.status, "pending");
  const media = await h.api("POST", "/outbound", { body: { idempotency_key: "m1", type: "photo", payload_ref: "/tmp/a.jpg", caption: "x" } });
  assert.equal(media.status, 400); assert.equal(media.data.error.code, "media_via_connector");
});

test("new edit supersedes older pending edit; lookup returns item", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  h.onTelegram = () => ({ status: 500, body: { ok: false, error_code: 500, description: "Internal" } });
  await h.api("POST", "/outbound", { body: { idempotency_key: "old", type: "edit", message_id: 90, text: "old" } });
  h.onTelegram = () => ({ status: 200, body: { ok: true, result: { message_id: 90 } } });
  const newer = await h.api("POST", "/outbound", { body: { idempotency_key: "new", type: "edit", message_id: 90, text: "new" } });
  assert.equal(newer.data.item.status, "delivered");
  assert.equal((await h.query("SELECT status FROM outbound WHERE idempotency_key='old'"))[0].status, "superseded");
  const look = await h.api("GET", "/outbound?idempotency_key=new");
  assert.equal(look.data.item.status, "delivered");
  assert.equal((await h.api("POST", "/outbound", { body: { idempotency_key: "x", type: "text", text: "hi" }, token: "wrong" })).status, 403);
});

test("known permanent Telegram errors map to allowlist and dead-letter", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  h.onTelegram = () => ({ status: 400, body: { ok: false, error_code: 400, description: "Bad Request: chat not found" } });
  const b = await h.api("POST", "/outbound", { body: { idempotency_key: "nf", type: "text", text: "x", chat_id: 999 } });
  assert.equal(b.data.item.status, "dead"); assert.equal(b.data.item.error.code, "chat_not_found");
  h.onTelegram = () => ({ status: 403, body: { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" } });
  const c = await h.api("POST", "/outbound", { body: { idempotency_key: "blk", type: "text", text: "x" } });
  assert.equal(c.data.item.status, "dead"); assert.equal(c.data.item.error.code, "bot_blocked");
});

test("tgRequest treats body read rejection/timeout as network error; text outbound becomes uncertain", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();

  globalThis.fetch = async () => new Response(
    new ReadableStream({ start(controller) { controller.error(new Error("body read failed")); } }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
  const rejected = await tgRequest(h.env, "sendMessage", { chat_id: 42, text: "x" }, 1000);
  assert.equal(rejected.networkError, true);
  assert.equal(rejected.httpStatus, null);
  assert.equal(rejected.body, null);
  const txt1 = await h.api("POST", "/outbound", { body: { idempotency_key: "body-reject", type: "text", text: "x" } });
  assert.equal(txt1.data.item.status, "uncertain");
  assert.equal(txt1.data.item.error.code, "ambiguous_send");

  globalThis.fetch = async (_url, init = {}) => {
    const stream = new ReadableStream({
      start(controller) {
        init.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
  };
  const timedOut = await tgRequest(h.env, "sendMessage", { chat_id: 42, text: "x" }, 25);
  assert.equal(timedOut.networkError, true);
  assert.equal(timedOut.httpStatus, null);
  assert.equal(timedOut.body, null);
});
