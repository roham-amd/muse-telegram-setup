import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "./helpers/worker-harness.mjs";
import { createHash } from "node:crypto";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const upd = (id, text = "hello") => ({ update_id: id, message: { message_id: id, text, from: { id: 42 }, chat: { id: 42, type: "private" } } });
const WAKE_KEY = "secret-wake-key";
const WAKE_HEADER = { "X-Muse-Wake-Key": WAKE_KEY };

const insertQueue = (h, id, opts = {}) => h.exec(
  `INSERT INTO queue (update_id, payload, received_at, status, sender_id, chat_type, command,
     attempts, next_attempt_at, wake_at, claim_token, lease_expires_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  id,
  JSON.stringify({
    update_id: id,
    message: {
      message_id: id,
      text: "hello",
      from: { id: opts.sender_id ?? 42 },
      chat: { id: opts.sender_id ?? 42, type: opts.chat_type ?? "private" },
    },
  }),
  opts.received_at ?? new Date().toISOString(),
  opts.status ?? "pending",
  opts.sender_id ?? 42,
  opts.chat_type ?? "private",
  opts.command ?? null,
  opts.attempts ?? 0,
  opts.next_attempt_at ?? null,
  opts.wake_at ?? null,
  opts.claim_token ?? null,
  opts.lease_expires_at ?? null,
);

const setupHarness = async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  await h.ensureSchema();
  return h;
};

const registerKey = async (h, raw = WAKE_KEY) => {
  const res = await h.api("POST", "/wake-key", { body: { hash: sha(raw) } });
  assert.equal(res.status, 200);
  return res;
};

const wakeCall = async (h, headers = {}) => {
  const req = new Request("https://relay.test/wake-check", { method: "POST", headers });
  const res = await h.worker.fetch(req, h.env, { waitUntil() {} });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
};

test("bearer auth fails closed when RELAY_API_KEY is missing or empty", async (t) => {
  for (const key of [undefined, ""]) {
    const h = createHarness({ RELAY_API_KEY: key });
    t.after(() => h.close());
    await h.ensureSchema();
    for (const token of ["undefined", "", "relay-key"]) {
      const res = await h.api("GET", "/status", { token });
      assert.equal(res.status, 403, `expected 403 for RELAY_API_KEY=${String(key)} token=${JSON.stringify(token)}`);
    }
    assert.equal((await h.api("GET", "/status", { token: null })).status, 403);
  }
});

test("wake-check missing or empty header returns 403 before schema or D1 work", async (t) => {
  const h = createHarness(); t.after(() => h.close());
  for (const headers of [{}, { "X-Muse-Wake-Key": "" }]) {
    const res = await wakeCall(h, headers);
    assert.equal(res.status, 403);
    assert.equal(res.data.schema_version, 1);
    assert.equal(res.data.error.code, "forbidden");
  }
  assert.equal(h.query("SELECT COUNT(*) n FROM sqlite_master WHERE type='table'")[0].n, 0);
});

test("wake key registration/auth and wake-check once-per-window semantics", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await h.webhook(upd(1));
  const auth = { "X-Muse-Wake-Key": "secret-wake-key" };
  const call = async (headers) => {
    const req = new Request("https://relay.test/wake-check", { method: "POST", headers });
    const res = await h.worker.fetch(req, h.env, { waitUntil(){} });
    return { status: res.status, data: await res.json() };
  };
  assert.equal((await call(auth)).status, 403);
  assert.equal((await h.api("POST", "/wake-key", { body: { hash: "abc" } })).status, 400);
  assert.equal((await h.api("POST", "/wake-key", { body: { hash: sha("secret-wake-key") } })).status, 200);
  const first = await call(auth);
  assert.equal(first.status, 200); assert.deepEqual(Object.keys(first.data).sort(), ["schema_version", "wake"]);
  assert.equal(first.data.wake, true);
  assert.equal((await call(auth)).data.wake, false);
  h.exec("UPDATE queue SET wake_at='2000-01-01T00:00:00.000Z' WHERE update_id=1");
  assert.equal((await call(auth)).data.wake, true);
  h.exec("DELETE FROM settings WHERE key IN ('wake_key_hash','wake_key_updated_at')");
  assert.equal((await call(auth)).status, 403);
  await h.api("POST", "/wake-key", { body: { hash: sha("secret-wake-key") } });
  assert.equal((await h.api("DELETE", "/wake-key")).status, 200);
});

test("wake-key registration validates hash, requires bearer auth, rotates, and DELETE clears it", async (t) => {
  const h = await setupHarness(t);
  const validHash = sha(WAKE_KEY);

  assert.equal((await h.api("POST", "/wake-key", { body: { hash: validHash }, token: null })).status, 403);
  assert.equal((await h.api("POST", "/wake-key", { body: { hash: validHash }, token: "wrong" })).status, 403);
  assert.equal((await h.api("DELETE", "/wake-key", { token: null })).status, 403);
  assert.equal((await h.api("DELETE", "/wake-key", { token: "wrong" })).status, 403);

  for (const bad of ["abc", validHash.toUpperCase(), validHash.slice(0, 63), validHash + "0", "", 123, null, undefined]) {
    const res = await h.api("POST", "/wake-key", { body: { hash: bad } });
    assert.equal(res.status, 400, `expected 400 for ${String(bad)}`);
    assert.equal(res.data.schema_version, 1);
    assert.equal(res.data.ok, false);
    assert.equal(res.data.error.code, "invalid_hash");
  }
  let res = await h.api("POST", "/wake-key", { body: {} });
  assert.equal(res.status, 400);
  assert.equal(res.data.error.code, "invalid_hash");
  res = await h.api("POST", "/wake-key", { body: [] });
  assert.equal(res.status, 400);
  assert.equal(res.data.error.code, "invalid_body");
  assert.deepEqual(h.query("SELECT key FROM settings WHERE key IN ('wake_key_hash','wake_key_updated_at')"), []);

  res = await h.api("POST", "/wake-key", { body: { hash: validHash } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data, { schema_version: 1, ok: true });
  assert.equal(JSON.stringify(res.data).includes(validHash), false);
  const stored = new Map(h.query(
    "SELECT key, value, updated_at FROM settings WHERE key IN ('wake_key_hash','wake_key_updated_at')"
  ).map(r => [r.key, r]));
  assert.equal(stored.size, 2);
  assert.equal(stored.get("wake_key_hash").value, validHash);
  assert.ok(!Number.isNaN(Date.parse(stored.get("wake_key_updated_at").value)));
  assert.equal(stored.get("wake_key_hash").updated_at, stored.get("wake_key_updated_at").value);
  assert.equal((await h.api("GET", "/status")).data.wake.key_registered, true);

  const rotatedHash = sha("rotated-wake-key");
  res = await h.api("POST", "/wake-key", { body: { hash: rotatedHash } });
  assert.equal(res.status, 200);
  assert.equal(h.query("SELECT value FROM settings WHERE key='wake_key_hash'")[0].value, rotatedHash);

  res = await h.api("DELETE", "/wake-key");
  assert.equal(res.status, 200);
  assert.deepEqual(res.data, { schema_version: 1, ok: true });
  assert.deepEqual(h.query("SELECT key FROM settings WHERE key IN ('wake_key_hash','wake_key_updated_at')"), []);
  assert.equal((await h.api("GET", "/status")).data.wake.key_registered, false);
  res = await h.api("DELETE", "/wake-key");
  assert.equal(res.status, 200);
});

test("wake-check requires a stored hash and matching raw key and keeps /health unauthenticated", async (t) => {
  const h = await setupHarness(t);
  assert.equal((await wakeCall(h, WAKE_HEADER)).status, 403);
  await registerKey(h);
  assert.equal((await wakeCall(h)).status, 403);
  assert.equal((await wakeCall(h, { "X-Muse-Wake-Key": "wrong-key" })).status, 403);
  assert.equal((await wakeCall(h, { Authorization: "Bearer relay-key" })).status, 403);
  const bad = await wakeCall(h, { "X-Muse-Wake-Key": "wrong-key" });
  assert.equal(bad.status, 403);
  assert.equal(bad.data.schema_version, 1);
  assert.equal(bad.data.ok, false);
  assert.equal(bad.data.error.code, "forbidden");

  const health = await h.worker.fetch(new Request("https://relay.test/health"), h.env, { waitUntil() {} });
  assert.equal(health.status, 200);
  const healthData = await health.json();
  assert.equal(healthData.ok, true);
  assert.equal(healthData.schema_version, 1);
  assert.equal(healthData.worker_version, "1.2.0");
});

test("wake-check ignores claimed, backoff, exhausted, done, dead, and recently woken rows", async (t) => {
  const h = await setupHarness(t);
  await registerKey(h);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const futureIso = new Date(nowMs + 3600_000).toISOString();
  const pastIso = new Date(nowMs - 3600_000).toISOString();

  insertQueue(h, 2, { status: "claimed", attempts: 1, claim_token: "tok", lease_expires_at: futureIso });
  insertQueue(h, 3, { next_attempt_at: futureIso });
  insertQueue(h, 4, { attempts: 3 });
  insertQueue(h, 5, { wake_at: nowIso });
  insertQueue(h, 6, { status: "done" });
  insertQueue(h, 7, { status: "dead" });

  const none = await wakeCall(h, WAKE_HEADER);
  assert.equal(none.status, 200);
  assert.deepEqual(Object.keys(none.data).sort(), ["schema_version", "wake"]);
  assert.equal(none.data.wake, false);
  const before = new Map(h.query("SELECT update_id, wake_at FROM queue ORDER BY update_id")
    .map(r => [r.update_id, r.wake_at]));
  assert.equal(before.get(2), null);
  assert.equal(before.get(3), null);
  assert.equal(before.get(4), null);
  assert.equal(before.get(5), nowIso);
  assert.equal(before.get(6), null);
  assert.equal(before.get(7), null);

  insertQueue(h, 8, { wake_at: pastIso });
  const yes = await wakeCall(h, WAKE_HEADER);
  assert.equal(yes.status, 200);
  assert.equal(yes.data.wake, true);

  const rows = new Map(h.query(
    "SELECT update_id, status, attempts, wake_at FROM queue ORDER BY update_id"
  ).map(r => [r.update_id, r]));
  for (const id of [2, 3, 4, 6, 7]) assert.equal(rows.get(id).wake_at, null, `row ${id} should not wake`);
  assert.equal(rows.get(5).wake_at, nowIso);
  assert.ok(rows.get(8).wake_at);
  assert.equal(rows.get(2).status, "claimed");
  assert.equal(rows.get(3).status, "pending");
  assert.equal(rows.get(4).status, "pending");
  assert.equal(rows.get(4).attempts, 3);
  assert.equal(rows.get(8).status, "pending");
  assert.equal(rows.get(8).attempts, 0);

  h.exec("UPDATE queue SET wake_at = ? WHERE update_id = 8", pastIso);
  assert.equal((await wakeCall(h, WAKE_HEADER)).data.wake, true);
});

test("wake-check reaps expired queue leases before checking due pending rows", async (t) => {
  const h = await setupHarness(t);
  await registerKey(h);
  const pastIso = new Date(Date.now() - 3600_000).toISOString();
  insertQueue(h, 1, {
    status: "claimed",
    attempts: 1,
    claim_token: "old-token",
    lease_expires_at: pastIso,
  });

  const res = await wakeCall(h, WAKE_HEADER);
  assert.equal(res.status, 200);
  assert.equal(res.data.wake, false);

  const row = h.query("SELECT status, next_attempt_at, last_error, wake_at, attempts FROM queue WHERE update_id=1")[0];
  assert.equal(row.status, "pending");
  assert.ok(row.next_attempt_at > new Date().toISOString());
  assert.equal(JSON.parse(row.last_error).code, "lease_expired");
  assert.equal(row.wake_at, null);
  assert.equal(row.attempts, 1);
});

test("wake-check while paused wakes only owner private /status or /resume pending rows", async (t) => {
  const h = await setupHarness(t);
  await registerKey(h);
  const nowIso = new Date().toISOString();
  h.exec("INSERT INTO settings (key, value, updated_at) VALUES ('paused', '1', ?)", nowIso);

  insertQueue(h, 21, { command: "status", sender_id: 42, chat_type: "private" });
  insertQueue(h, 22, { command: "resume", sender_id: 42, chat_type: "private" });
  insertQueue(h, 23, { command: null, sender_id: 42, chat_type: "private" });
  insertQueue(h, 24, { command: "status", sender_id: 42, chat_type: "group" });
  insertQueue(h, 25, { command: "status", sender_id: 99, chat_type: "private" });
  insertQueue(h, 26, { command: "pause", sender_id: 42, chat_type: "private" });

  const res = await wakeCall(h, WAKE_HEADER);
  assert.equal(res.status, 200);
  assert.equal(res.data.wake, true);
  const woken = h.query("SELECT update_id FROM queue WHERE wake_at IS NOT NULL ORDER BY update_id")
    .map(r => r.update_id);
  assert.deepEqual(woken, [21, 22]);
  assert.equal((await wakeCall(h, WAKE_HEADER)).data.wake, false);
});

test("wake-check fails closed with 503 when pause state cannot be read and leaves queue unchanged", async (t) => {
  const h = await setupHarness(t);
  await registerKey(h);
  await h.webhook(upd(1));

  h.failSetting("paused");
  let res;
  try {
    res = await wakeCall(h, WAKE_HEADER);
  } finally {
    h.failSetting("paused", false);
  }
  assert.equal(res.status, 503);
  assert.equal(res.data.schema_version, 1);
  assert.equal(res.data.ok, false);
  assert.equal(res.data.error.code, "pause_state_unavailable");
  let row = h.query("SELECT status, wake_at FROM queue WHERE update_id=1")[0];
  assert.equal(row.status, "pending");
  assert.equal(row.wake_at, null);

  h.failSetting("paused");
  try {
    const claim = await h.api("POST", "/claim", { body: {} });
    assert.equal(claim.status, 503);
    assert.equal(claim.data.error.code, "pause_state_unavailable");
  } finally {
    h.failSetting("paused", false);
  }
  row = h.query("SELECT status, wake_at FROM queue WHERE update_id=1")[0];
  assert.equal(row.status, "pending");
  assert.equal(row.wake_at, null);
});

test("wake-check marks at most 100 due pending rows per call in update_id order", async (t) => {
  const h = await setupHarness(t);
  await registerKey(h);
  for (let id = 1; id <= 105; id++) insertQueue(h, id);

  const first = await wakeCall(h, WAKE_HEADER);
  assert.equal(first.status, 200);
  assert.deepEqual(Object.keys(first.data).sort(), ["schema_version", "wake"]);
  assert.equal(first.data.wake, true);
  let woken = h.query("SELECT update_id FROM queue WHERE wake_at IS NOT NULL ORDER BY update_id")
    .map(r => r.update_id);
  assert.equal(woken.length, 100);
  assert.equal(woken[0], 1);
  assert.equal(woken[99], 100);

  const second = await wakeCall(h, WAKE_HEADER);
  assert.equal(second.data.wake, true);
  woken = h.query("SELECT update_id FROM queue WHERE wake_at IS NOT NULL ORDER BY update_id")
    .map(r => r.update_id);
  assert.equal(woken.length, 105);

  const third = await wakeCall(h, WAKE_HEADER);
  assert.equal(third.data.wake, false);
});
