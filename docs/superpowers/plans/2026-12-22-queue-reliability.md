# Queue Reliability v1.1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Harden `muse-telegram-setup` with lease-based D1 queue claims, cron maintenance/sweeper, durable text/edit outbound queue, Worker-owned pause, upstream bug fixes, verified media connector, tests, docs, and a conditional Muse wake hook.

**Architecture:** Keep the single Cloudflare Worker (`relay/worker.js`) and D1 as the relay backbone. Extend `queue`, add `outbound` and `settings`, migrate idempotently, expose token-fenced queue/outbound/status endpoints, run maintenance from a one-minute Cron Trigger, and add wake endpoints only if the Phase 0 Muse hook spike passes.

**Tech Stack:** Cloudflare Worker ES module + D1 (SQLite), Node 22+ built-in test runner + `node:sqlite` for the D1 shim, Python 3.12+ stdlib (`unittest`, `urllib`), Bash/curl hook template.

**Spec:** `docs/superpowers/specs/2026-12-22-queue-reliability-design.md`

## Global Constraints

- `relay/worker.js` remains a single paste-deployable ES module with no imports or runtime dependencies (SETUP.md tells users to paste it into the Cloudflare dashboard).
- No R2 binding, no Worker media upload, no grammY/systemd/file queue in v1.1. Media goes through `connectors/custom.telegram-bot/`.
- All JSON API responses include `schema_version: 1` and ISO 8601 UTC timestamps. Batch `/ack` and `/fail` return HTTP 200 with authoritative per-key results; only malformed bodies get 400 and bad/missing auth gets 403.
- Exact defaults: `CLAIM_LEASE_SECONDS=1800`, `MAX_ATTEMPTS=3`, `STALE_AFTER_SECONDS=600`, `RETENTION_DAYS=7`, `DEAD_RETENTION_DAYS=30`, `OUTBOUND_MAX_ATTEMPTS=5`, `WAKE_RETRY_SECONDS=600`. Backoff base `min(3600, 30 * 2^(attempts-1))` seconds with 0.5–1.5× jitter (final cap 3600 s). Outbound delivery lease is 300 s.
- Permanent error allowlist is exactly `invalid_payload`, `chat_not_found`, `bot_blocked`.
- Stay inside Cloudflare free plan: 100,000 Worker requests/day, 50 subrequests per Worker request; `/ack` and `/fail` must not loop one query per key.
- No secrets in repo, tests, logs, or hook script. Tests are offline (mock Telegram fetch and fake credential module).
- `tests/` uses only Node/Python built-ins; no npm dependencies and no lockfile.
- Phase 2 tasks 14–15 run only if Task 13 records a go decision.

## Review Focus

- Concurrent claim/ack/fail races: a stale run must never ack or fail an item reclaimed by another token.
- Duplicate webhook delivery: the same `update_id` must queue and ack exactly once.
- Paused state with a backlog larger than the claim limit, and pause-flag D1 read failure (must return 503 and claim nothing).
- Outbound ambiguous network failure: `text` parks as `uncertain`; `edit` retries safely; "message is not modified" is `already_applied` only on edit 400s.
- Sweeper racing a Muse final edit: sweeper edit is deferred while an API edit is pending, skipped once delivered, enqueued if it dead-lettered, and superseded by a later API edit.

---

### Task 1: Telegram connector upload/download verification and fixes

**Files:**
- Modify: `connectors/custom.telegram-bot/bin/telegram_bot.py`
- Modify: `connectors/custom.telegram-bot/CONNECTOR.md`
- Create: `tests/python/_fakes.py`
- Create: `tests/python/test_telegram_bot.py`
- Modify: `.github/workflows/ci.yml`

**Interfaces:**
- Produces: `safe_upload_filename(path: str) -> str` — basename with `\r`, `\n`, and `"` replaced by `_`.
- Produces: `file_url(file_path: str) -> str` — keeps the credential surrogate unquoted in `/file/bot{}/...`, rejects `..`, percent-encodes path segments (`urllib.parse.quote(seg, safe="")`).
- CLI behavior unchanged: `call`, `upload`, `download`.

- [ ] **Step 1: Write failing unit tests.**

In `tests/python/_fakes.py` provide `install_fake_credentials(surrogate="surr:test")` that inserts a fake `dynamic_credentials` module into `sys.modules` with `dynamic_credential_entry(cred)` returning `{"surrogate": surrogate, "placement": {"url_path_segment": True}}` and `read_json_response(response)` returning `json.loads(response.read())`. In `tests/python/test_telegram_bot.py` add:

```python
class UploadDownloadTests(unittest.TestCase):
    def test_safe_upload_filename(self):
        self.assertEqual(telegram_bot.safe_upload_filename('/tmp/we"ird\r\nname.bin'),
                         "we_ird__name.bin")

    def test_file_url_quotes_segments_but_not_surrogate(self):
        self.assertEqual(telegram_bot.file_url("photos/a b#1.jpg"),
                         "https://api.telegram.org/file/botsurr:test/photos/a%20b%231.jpg")
        with self.assertRaises(SystemExit):
            telegram_bot.file_url("photos/../secret")

    def test_upload_49mib_multipart_is_complete(self):
        # 49 MiB generated temp file; fake opener captures Request.data and returns
        # {"ok": true, "result": {"message_id": 7}}; assert body includes every byte
        # of the file, the filename header, and the closing multipart boundary.

    def test_download_writes_bytes(self):
        # First opener response is getFile {"ok":true,"result":{"file_path":"docs/a b.bin"}};
        # second returns b"hello"; assert destination contains b"hello" and URL path is
        # quoted while the surrogate path segment stays unquoted.
```

- [ ] **Step 2: Run tests to verify they fail.**

Run: `python -m unittest discover -s tests/python -v`
Expected: FAIL (`safe_upload_filename` missing; `file_url` does not percent-encode).

- [ ] **Step 3: Implement fixes in `telegram_bot.py`.**

Add `safe_upload_filename` (use `os.path.basename`, replace banned chars via regex) and use it in `cmd_upload`'s `Content-Disposition` filename. Add `from urllib.parse import quote`; in `file_url` encode each non-empty path segment with `quote(segment, safe="")` and keep the `url_with_surrogate(...)` path shape. Keep the multipart field order and 49 MiB handling as-is if the test passes.

- [ ] **Step 4: Run tests to verify they pass.**

Run: `python -m unittest discover -s tests/python -v`
Expected: PASS (4 tests).

- [ ] **Step 5: Update docs and CI.**

In `connectors/custom.telegram-bot/CONNECTOR.md` remove "This operation is untested" from upload/download, document the 49 MiB upload test, note Telegram's lower Bot API download cap, and add the live verification procedure (upload a near-50 MB document, then download a returned `file_id` and verify bytes; record date/result). Add a CI step running `python -m unittest discover -s tests/python -v` after the Python syntax check.

- [ ] **Step 6: Live verification (user/Muse-assisted, after merging or with real credentials).**

Run the documented upload/download commands inside Muse with the real bot: upload a ~49 MiB document, download a returned file, verify byte count. Update `CONNECTOR.md` with the observed date and limits. Never paste tokens into chat.

- [ ] **Step 7: Commit.**

```bash
git add connectors/custom.telegram-bot/bin/telegram_bot.py connectors/custom.telegram-bot/CONNECTOR.md tests/python/_fakes.py tests/python/test_telegram_bot.py .github/workflows/ci.yml
git commit -m "verify and harden telegram connector upload/download"
```

---

### Task 2: Worker test harness, package.json, schema migration

**Files:**
- Create: `package.json`
- Create: `tests/helpers/worker-harness.mjs`
- Create: `tests/worker-migration.test.mjs`
- Modify: `relay/worker.js`
- Modify: `.github/workflows/ci.yml`

**Interfaces:**
- `package.json`: `{"private": true, "type": "module", "scripts": {"test": "node --test tests/"}}` (no dependencies).
- Worker named exports: `ensureSchema(env): Promise<void>`, `cfg(env): {claimLeaseSeconds, maxAttempts, staleAfterSeconds, retentionDays, deadRetentionDays, outboundMaxAttempts, wakeRetrySeconds}`, default `{ fetch, scheduled }` (`scheduled` exists as a no-op stub until Task 7).
- `tests/helpers/worker-harness.mjs` exports `createHarness(envOverrides = {})` returning:
  - `env` (`DB`, `BOT_TOKEN: "test-bot-token"`, `WEBHOOK_SECRET: "hook-secret"`, `RELAY_API_KEY: "relay-key"`, `OWNER_ID: "42"`, optional overrides)
  - `api(method, path, { body, token = "relay-key" } = {})` → `{ status, data }` (sets `Authorization: Bearer <token>` when token non-null; JSON body/content-type)
  - `webhook(update, { secret = "hook-secret" } = {})` → `{ status, text }`
  - `scheduled()` → awaits `worker.scheduled({}, env, ctx)`
  - `telegramCalls`: array of `{ method, params }`; assignable `onTelegram(method, params)` handler returning `{ status?, body }` or throwing; default `{status: 200, body: {ok: true, result: {message_id: 100 + calls.length}}}`
  - `worker`: the imported Worker default export
  - `failSetting(key, enabled = true)`: when enabled, any D1 statement whose SQL touches `settings` and whose bound params include `key` rejects with `Error("d1 down")` (used to test fail-closed behavior)
  - `ensureSchema()`; `exec(sql, ...params)` → `{ changes }`; `query(sql, ...params)` → rows; `close()`
- Harness D1 shim: SQLite-backed via `node:sqlite` `DatabaseSync`, supporting `prepare(sql).bind(...args).first()/all()/run()`, `DB.batch(stmts)` (transactional, returns per-statement `{success, meta:{changes}, results?}`), `.run()` returning `{success:true, meta:{changes}}`, `.all()` returning `{success:true, results}`.
- D1 helpers in worker: `getSetting(env, key): Promise<string|null>`, `setSetting(env, key, value, nowIso?): Promise<void>`, `deleteSetting(env, key): Promise<void>`.
- Schema per spec section 6 (`settings`, extended `queue`/`cache`, `outbound`, indexes; `settings.db_schema_version = "1"`).

- [ ] **Step 1: Create harness and write failing migration tests.**

`tests/worker-migration.test.mjs`:

```js
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "./helpers/worker-harness.mjs";

test("fresh schema has v1 tables, columns and version", async (t) => {
  const h = createHarness(); t.after(() => h.close());
  await h.ensureSchema();
  assert.equal((await h.query("SELECT value FROM settings WHERE key='db_schema_version'"))[0].value, "1");
  const qcols = (await h.query("PRAGMA table_info(queue)")).map(r => r.name);
  for (const c of ["status","claim_token","lease_expires_at","attempts","next_attempt_at","last_error","acked_at","stale_notified_at","dead_notified_at","wake_at","sender_id","chat_type","command"]) assert.ok(qcols.includes(c), c);
  const ocols = (await h.query("PRAGMA table_info(outbound)")).map(r => r.name);
  for (const c of ["idempotency_key","outcome","origin","supersede_key","payload_ref","sha256","size","mime","caption","status","lease_expires_at"]) assert.ok(ocols.includes(c), c);
  assert.ok((await h.query("PRAGMA table_info(cache)")).some(r => r.name === "expires_at"));
});

test("legacy v1 database migrates in place and migration is idempotent", async (t) => {
  const h = createHarness(); t.after(() => h.close());
  h.exec("CREATE TABLE queue (update_id INTEGER PRIMARY KEY, payload TEXT NOT NULL, ack_message_id INTEGER, received_at TEXT NOT NULL)");
  h.exec("CREATE TABLE cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)");
  h.exec("INSERT INTO queue VALUES (1, ?, 5, '2026-01-01T00:00:00.000Z')", JSON.stringify({message:{text:"hi",from:{id:42},chat:{id:42,type:"private"}}}));
  h.exec("INSERT INTO cache VALUES ('today', '{\"text\":\"x\"}', '2026-01-01T00:00:00.000Z')");
  await h.ensureSchema();
  await h.ensureSchema(); // idempotent
  const row = (await h.query("SELECT * FROM queue WHERE update_id=1"))[0];
  assert.equal(row.status, "pending"); assert.equal(row.attempts, 0); assert.equal(row.ack_message_id, 5);
  assert.equal(row.sender_id, 42); assert.equal(row.chat_type, "private");
  assert.equal((await h.query("SELECT expires_at FROM cache WHERE key='today'"))[0].expires_at, null);
});
```

- [ ] **Step 2: Run tests to verify they fail.**

Run: `npm test` (or `node --test tests/`)
Expected: FAIL — `ensureSchema` not exported / columns missing.

- [ ] **Step 3: Implement schema migration and helpers in `relay/worker.js`.**

Add `API_SCHEMA_VERSION`, `DEFAULTS`, `cfg(env)` (parse numeric env vars, positive finite fallback to default), `getSetting/setSetting/deleteSetting`, and `export async function ensureSchema(env)`. Migration sequence per spec 6.5: create `settings`; read `db_schema_version`; if `"1"` return; create missing tables with full columns; `PRAGMA table_info` then `ALTER TABLE ... ADD COLUMN` for missing queue/cache columns; backfill legacy `sender_id`/`chat_type` via `json_extract` from `message.from.id`/`message.chat.type` (ignore rows with incompatible JSON; command remains null for legacy rows); create indexes; set schema version. Tolerate duplicate-column races (re-check or catch duplicate column errors). Keep existing `tg`, `senderOf`, `chatOf` helpers.

- [ ] **Step 4: Implement the harness.**

Build `tests/helpers/worker-harness.mjs` exactly to the interface above. Install `globalThis.fetch` stub in `createHarness`; `close()` restores it and closes SQLite. `api()` must call `worker.fetch(new Request("https://relay.test"+path, {...}), env, ctx)` with `ctx = {waitUntil(p){ promises.push(p); }}` and await collected promises. `webhook()` posts `/telegram` with `X-Telegram-Bot-Api-Secret-Token` and JSON body. `failSetting` is enforced inside the D1 shim statement execution: when enabled for a key and the SQL mentions `settings` and bound params include that key, `first/all/run` reject with `Error("d1 down")`.

- [ ] **Step 5: Run tests to verify they pass.**

Run: `npm test`
Expected: PASS (2 tests).

- [ ] **Step 6: Add Node tests to CI.**

Add a step after Worker syntax check: `node --test tests/`. Commit.

```bash
git add package.json tests/helpers/worker-harness.mjs tests/worker-migration.test.mjs relay/worker.js .github/workflows/ci.yml
git commit -m "add worker test harness and v1 schema migration"
```

---

### Task 3: Webhook immediate-UX fixes and cache TTL

**Files:**
- Modify: `relay/worker.js`
- Create: `tests/worker-webhook.test.mjs`

**Interfaces:**
- `normalizeCommand(text): string | null` (trim; `/cmd@Bot` → lowercase `cmd`).
- `screenCacheKey(text): string | null` (commands `today/tasks/chats/pending/status` and reply-keyboard labels `📅 Today`, `✓ Tasks`, `💬 Chats`, `🔐 Approvals`, `● Status`; case-insensitive trim).
- `lookupCache(env, key): Promise<{text, reply_markup}|null>` (only `expires_at > now`).
- `storeCache(env, key, text, replyMarkup, ttlSeconds): Promise<string>` (returns `expires_at`).
- `tgRequest(env, method, params, timeoutMs=10000): Promise<{httpStatus:number|null, body:object|null, networkError:boolean}>`; `tg(env, method, params): Promise<object>` wrapper (`body ?? {ok:false}`).
- Routes: `GET /health` → `{ok:true, service:"muse-telegram-relay", schema_version:1}`; `POST /cache` body `{key,text,reply_markup?,ttl_seconds?}` (ttl default 86400, min 60, max 604800) → `{schema_version:1, ok:true, expires_at}` or 400 error envelope; `POST /telegram` fixed per spec 7.3 (non-paused behavior).
- Webhook insertion stores `sender_id`, `chat_type`, `command`; insert-first `INSERT OR IGNORE` dedupe using `run().meta.changes`; no ack if not inserted.

- [ ] **Step 1: Write failing tests (`tests/worker-webhook.test.mjs`).**

```js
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
```

- [ ] **Step 2: Run tests to verify they fail.**

Run: `node --test tests/worker-webhook.test.mjs`
Expected: FAIL (missing routes/behavior).

- [ ] **Step 3: Implement webhook/cache changes in `relay/worker.js`.**

Implement helpers and routes per spec 7.3/7.9. Immediate response order for owner private non-paused updates: menu (`/menu`, `/start`, `☰ Menu`) → send `MENU`; screen commands/labels with live cache → send cached screen text + reply_markup (store returned `message_id` as `ack_message_id`) and still queue; otherwise generic "⏳ Got it — working on it." card. Callback `menu:*` answers `Working on it…` then edits cached screen or `⏳ Loading…`; `approve:*`, `deny:*`, or other callback data answers `Got it — working on it.` and never edits. Update `ack_message_id` on the queue row after sending via `UPDATE queue SET ack_message_id=? WHERE update_id=?`. All owner updates queue; non-owner private gets one refusal and is not queued. Use `await` for Telegram calls needed for ids/assertions. Store parsed metadata at insert.

- [ ] **Step 4: Run tests to verify they pass.**

Run: `node --test tests/worker-webhook.test.mjs`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit.**

```bash
git add relay/worker.js tests/worker-webhook.test.mjs
git commit -m "fix webhook callbacks, cached typed commands, and cache ttl"
```

---

### Task 4: Queue claim, ack, fail, lease reaping

**Files:**
- Modify: `relay/worker.js`
- Create: `tests/worker-queue.test.mjs`

**Interfaces:**
- Routes: `POST /claim`, `POST /ack`, `POST /fail`, `GET /queue` (spec 7.4–7.7).
- `parseQueueKey(key): number|null` accepts `u:<positive int>` (or bare positive int).
- `nextBackoffIso(attempts, nowMs=Date.now()): string` — base `min(3600, 30*2^(attempts-1))` s, final seconds `min(3600, base*(0.5+Math.random()))`.
- `reapExpiredQueueLeases(env, nowIso): Promise<number>` — claimed rows with `lease_expires_at <= nowIso`: `attempts >= cfg.maxAttempts` or permanent `last_error.code` → `dead` (+ `dead_at`, keep token); else `pending` with `next_attempt_at = nextBackoffIso(attempts, Date.parse(nowIso))`, `last_error = {code:"lease_expired", message:"Claim lease expired", retryable:true, at:nowIso}`, `last_error`, clear lease/token? keep spec: clear claim_token on returned pending.
- `POST /claim` default limit 25, clamp/validate 1–100; response items `{key:"u:<id>", update_id, update, ack_message_id, received_at, status:"claimed", attempts, claimed_at, lease_expires_at}`; `claim_token` shared per batch (retained on done/dead rows; cleared on returned pending).
- `POST /ack` and `POST /fail` response bodies per spec 7.5/7.6 (fields `schema_version`, `ok:true`, arrays and `results`); reasons `invalid_key`, `not_found`, `wrong_lease`, `invalid_transition`.
- `GET /queue` auth read-only diagnostics; `?include_done=1`; old `key`/`update`/`ack_message_id`/`received_at` plus metadata.

- [ ] **Step 1: Write failing tests (`tests/worker-queue.test.mjs`).**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "./helpers/worker-harness.mjs";

const upd = (id, text = "hello") => ({ update_id: id, message: { message_id: 1000 + id, text, from: { id: 42 }, chat: { id: 42, type: "private" } } });

test("claim is exclusive, ordered, and lease expiry retries with backoff then dead", async (t) => {
  const h = createHarness({ MAX_ATTEMPTS: "2", CLAIM_LEASE_SECONDS: "60" }); t.after(() => h.close());
  await h.ensureSchema();
  for (const id of [1, 2, 3]) await h.webhook(upd(id));
  const a = await h.api("POST", "/claim", { body: { limit: 2 } });
  assert.deepEqual(a.data.items.map(i => i.update_id), [1, 2]); assert.ok(a.data.claim_token);
  const rest = await h.api("POST", "/claim", { body: {} });
  assert.deepEqual(rest.data.items.map(i => i.update_id), [3]);
  assert.equal((await h.api("POST", "/claim", { body: {} })).data.items.length, 0);
  h.exec("UPDATE queue SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE update_id=1");
  const b = await h.api("POST", "/claim", { body: {} });
  assert.equal(b.data.items.length, 0); // item 1 reaped into backoff; 2/3 still leased
  // claim reaped item 1 only after backoff: set next_attempt_at past, then reclaim once; expire again -> dead
  h.exec("UPDATE queue SET next_attempt_at='2000-01-01T00:00:00.000Z' WHERE update_id=1");
  const row = (await h.api("POST", "/claim", { body: {} })).data.items.find(i => i.update_id === 1);
  assert.equal(row.attempts, 2);
  h.exec("UPDATE queue SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE update_id=1");
  await h.api("POST", "/claim", { body: {} });
  const dead = (await h.query("SELECT status, last_error FROM queue WHERE update_id=1"))[0];
  assert.equal(dead.status, "dead"); assert.equal(JSON.parse(dead.last_error).code, "lease_expired");
});

test("ack is fenced by claim token, partial success is 200 with reasons, retry is already_done", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await h.webhook(upd(10)); await h.webhook(upd(11));
  const claim = (await h.api("POST", "/claim", { body: {} })).data;
  const res = await h.api("POST", "/ack", { body: { keys: ["u:10", "u:999", "bad", "u:11"], claim_token: claim.claim_token } });
  assert.equal(res.status, 200); assert.equal(res.data.ok, true);
  assert.deepEqual([...res.data.acknowledged].sort(), ["u:10", "u:11"]);
  assert.equal(res.data.rejected.find(r => r.key === "u:999").reason, "not_found");
  assert.equal(res.data.rejected.find(r => r.key === "bad").reason, "invalid_key");
  const done = (await h.query("SELECT status, claim_token, acked_at FROM queue WHERE update_id=10"))[0];
  assert.equal(done.status, "done"); assert.equal(done.claim_token, claim.claim_token); assert.ok(done.acked_at);
  const again = await h.api("POST", "/ack", { body: { keys: ["u:10"], claim_token: claim.claim_token } });
  assert.deepEqual(again.data.already_done, ["u:10"]);
  // reclaim with a different token, old token must be rejected as wrong_lease
  await h.webhook(upd(12));
  const c1 = (await h.api("POST", "/claim", { body: {} })).data;
  h.exec("UPDATE queue SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE update_id=12");
  await h.api("POST", "/claim", { body: {} }); // reaps expired lease into backoff
  h.exec("UPDATE queue SET next_attempt_at='2000-01-01T00:00:00.000Z' WHERE update_id=12");
  const c2 = (await h.api("POST", "/claim", { body: {} })).data;
  assert.notEqual(c1.claim_token, c2.claim_token);
  const stale = await h.api("POST", "/ack", { body: { keys: ["u:12"], claim_token: c1.claim_token } });
  assert.equal(stale.status, 200);
  assert.equal(stale.data.rejected[0].reason, "wrong_lease");
});

test("fail uses permanent allowlist, retry_after, and per-key resulting state", async (t) => {
  const h = createHarness({ MAX_ATTEMPTS: "2" }); t.after(() => h.close()); await h.ensureSchema();
  for (const id of [20, 21]) await h.webhook(upd(id));
  const claim = (await h.api("POST", "/claim", { body: {} })).data;
  const t0 = Date.now();
  const res = await h.api("POST", "/fail", { body: {
    keys: ["u:20", "u:21"], claim_token: claim.claim_token,
    error: { code: "chat_not_found", message: "no chat", retryable: true }
  }});
  assert.equal(res.data.results.every(r => r.outcome === "dead"), true);
  assert.equal((await h.query("SELECT status FROM queue WHERE update_id=20"))[0].status, "dead");

  await h.webhook(upd(22)); await h.webhook(upd(23));
  const c = (await h.api("POST", "/claim", { body: {} })).data;
  const r = await h.api("POST", "/fail", { body: { keys: ["u:22"], claim_token: c.claim_token, error: { code: "rate_limited", message: "slow", retry_after: 45 } } });
  assert.equal(r.data.results[0].outcome, "retried");
  const next = Date.parse(r.data.results[0].next_attempt_at);
  assert.ok(Math.abs(next - (t0 + 45000)) < 5000);
  const r2 = await h.api("POST", "/fail", { body: { keys: ["u:23"], claim_token: c.claim_token, error: { code: "temporary", message: "oops", retryable: false } } });
  assert.equal(r2.data.results[0].outcome, "retried"); // retryable:false is not trusted
  assert.equal(r2.data.results[0].status, "pending");
});

test("GET /queue stays a read-only diagnostics view with auth", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await h.webhook(upd(30));
  assert.equal((await h.api("GET", "/queue", { token: "wrong" })).status, 403);
  const res = await h.api("GET", "/queue");
  assert.equal(res.data.schema_version, 1);
  assert.equal(res.data.items[0].key, "u:30");
  assert.equal(res.data.items[0].update.update_id, 30);
  assert.equal((await h.query("SELECT status FROM queue WHERE update_id=30"))[0].status, "pending");
});
```

- [ ] **Step 2: Run tests to verify they fail.**

Run: `node --test tests/worker-queue.test.mjs`
Expected: FAIL (404 for /claim etc.).

- [ ] **Step 3: Implement queue routes and helpers in `relay/worker.js`.**

Implement per spec 7.1/7.4–7.7. Use one conditional `UPDATE queue ... RETURNING` subquery for claim; `env.DB.batch` for per-key fail updates after selecting rows; ack in one UPDATE + one SELECT for classification. Error envelope `{schema_version:1, ok:false, error:{code,message}}`; validation errors 400; missing/bad bearer 403. Validate keys 1–100 unique; malformed individual keys get `invalid_key` in results rather than failing the whole batch. `/ack` response includes `acknowledged`, `already_done`, `rejected`, `results`; `/fail` results include `status`, `attempts`, `next_attempt_at` for retried keys. Ensure `GET /queue` maps stored JSON payloads and honours `include_done`.

- [ ] **Step 4: Run tests to verify they pass.**

Run: `node --test tests/worker-queue.test.mjs`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit.**

```bash
git add relay/worker.js tests/worker-queue.test.mjs
git commit -m "add token-fenced claim, ack, and fail queue endpoints"
```

---

### Task 5: Worker-owned pause and resume

**Files:**
- Modify: `relay/worker.js`
- Create: `tests/worker-pause.test.mjs`

**Interfaces:**
- `readPauseState(env): Promise<{paused:boolean, pausedSince:string|null, noticeSent:boolean}>` using settings `paused`, `paused_since`, `paused_notice_sent`; throws on D1 error.
- Webhook confirmation strings: pause `"⏸ Paused — messages will be held until /resume."`; resume `"▶️ Resumed — working through queued messages."`; first held notice `"⏸ Paused — queued. Send /resume to continue."`; callback answer `"Paused — queued"`.
- `/claim` pauses read wrapped so D1 read failure returns HTTP 503 error code `pause_state_unavailable` and claims nothing; paused claim SQL adds `sender_id = ? AND chat_type='private' AND command IN ('resume','status')` (`OWNER_ID` bound) inside the claim subquery.
- Pause settings updates on webhook: pause sets `paused="1"`, `paused_since=now`, `paused_notice_sent="0"`; resume sets `paused="0"`, `resumed_at=now`.

- [ ] **Step 1: Write failing tests (`tests/worker-pause.test.mjs`).**

```js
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
  assert.ok((await h.query("SELECT resumed_at FROM settings WHERE key='resumed_at'"))[0].resumed_at);
  const resumed = await h.api("POST", "/claim", { body: { limit: 100 } });
  assert.equal(resumed.data.items[0].update_id, 1);
  assert.ok(resumed.data.items.some(i => i.update_id === 31));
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
```

- [ ] **Step 2: Run tests to verify they fail.**

Run: `node --test tests/worker-pause.test.mjs`
Expected: FAIL (pause not implemented).

- [ ] **Step 3: Implement pause/resume in `relay/worker.js`.**

Per spec 7.11. Webhook: after insert, for owner private messages handle `/pause` toggle (if not already paused), `/resume` toggle (if paused), confirmations with `ack_message_id`; while paused serve `/status` normally (cache/ack), hold everything else (no ack/menu/cache, callbacks answered `Paused — queued` without edit, one held notice per episode via `paused_notice_sent`, held rows keep `ack_message_id=null`). `/claim` reads pause state inside try/catch (503 on error) and adds the SQL predicate when paused. Note: `/resume` is applied in the same webhook before returning, so the claim following a resume is unpaused and returns backlog in `update_id` order.

- [ ] **Step 4: Run tests to verify they pass.**

Run: `node --test tests/worker-pause.test.mjs`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit.**

```bash
git add relay/worker.js tests/worker-pause.test.mjs
git commit -m "add worker-owned pause and resume handling"
```

---

### Task 6: Outbound queue and delivery engine

**Files:**
- Modify: `relay/worker.js`
- Create: `tests/worker-outbound.test.mjs`

**Interfaces:**
- Routes: `POST /outbound`, `GET /outbound?idempotency_key=...` per spec 7.10.
- `deliverOutboundItem(env, id, nowIso = new Date().toISOString()): Promise<object|null>` — atomically claims a pending due item (`claim_token`, `claimed_at`, `lease_expires_at=now+300s`, `attempts+=1`), sends via Telegram, applies classification, returns updated item (or `null` if not claimable).
- Outbound item JSON response fields: `id, idempotency_key, correlation_id, type, status, outcome, origin, supersede_key, attempts, error, telegram_message_id, created_at, delivered_at, dead_at`.
- Edit items get `supersede_key = card:<chat_id>:<message_id>`; creating an edit marks older `pending` rows with same key (excluding the new row) `superseded`. Media types (`photo`, `document`, `video`, `audio`, `voice`, `animation`) return 400 `{code:"media_via_connector"}`. Invalid/missing body fields → 400. Duplicate idempotency key returns existing row with `duplicate:true` and does not call Telegram.
- Classification exact: edit HTTP 400 description containing `message is not modified` → `delivered`/`outcome="already_applied"`; HTTP 429 uses Telegram `parameters.retry_after` if numeric else backoff; HTTP 5xx retries backoff+jitter; network exception/timeout → edit retries, text `status="uncertain"` error code `ambiguous_send` (no auto-retry); known Telegram 400/403 messages map to allowlist codes → dead; other 4xx retry until `OUTBOUND_MAX_ATTEMPTS` then dead.

- [ ] **Step 1: Write failing tests (`tests/worker-outbound.test.mjs`).**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "./helpers/worker-harness.mjs";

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
```

- [ ] **Step 2: Run tests to verify they fail.**

Run: `node --test tests/worker-outbound.test.mjs`
Expected: FAIL (404 `/outbound`).

- [ ] **Step 3: Implement outbound endpoints and delivery in `relay/worker.js`.**

Implement validation, insert + idempotency duplicate handling + supersede batch, `deliverOutboundItem`, Telegram sending with `tgRequest`, classification, `GET /outbound` lookup, response envelope. Ensure delivery claim uses conditional status/lease so concurrent callers cannot both send; final update fenced by `claim_token`/lease. Store error JSON `{code,message,retryable,at}` (include `retry_after`? keep in error if valid). For text network errors never schedule retry; edits do. For 4xx mapping, map Telegram descriptions containing "chat not found" → `chat_not_found`, "bot was blocked"/"bot was kicked" → `bot_blocked`, `message is not modified` (edit only) → success, otherwise non-allowlisted 4xx → retry.

- [ ] **Step 4: Run tests to verify they pass.**

Run: `node --test tests/worker-outbound.test.mjs`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit.**

```bash
git add relay/worker.js tests/worker-outbound.test.mjs
git commit -m "add outbound queue with idempotency, retries, and edit supersede"
```

---

### Task 7: Cron maintenance, sweeper notices, retention

**Files:**
- Modify: `relay/worker.js`
- Create: `tests/worker-maintenance.test.mjs`

**Interfaces:**
- `export async function runMaintenance(env): Promise<void>`; default `scheduled(event, env, ctx)` awaits it. Steps in spec section 8 order:
  1. `ensureSchema`.
  2. `reapExpiredQueueLeases` + expired outbound lease handling (edit → pending with backoff or dead at cap; text → `uncertain`, error `ambiguous_send`).
  3. `deliverDueOutbound(env, nowIso, 20)` via `deliverOutboundItem` for due pending items.
  4. Stale notice candidates → outbound sweeper edit (see exact rules below).
  5. Dead card candidates → outbound sweeper edit.
  6. Retention purge.
- Stale/dead sweeper insertion: `enqueueSweeperEdit(env, {idempotencyKey, chatId, messageId, text, nowIso})` returns `"enqueued" | "skipped" | "deferred"`:
  - supersede key `card:<chatId>:<messageId>`;
  - if any `outbound` row with that key and `origin='api'` and `status='delivered'` → `"skipped"`;
  - else if any such row `status='pending'` → `"deferred"`;
  - else conditional `INSERT ... SELECT ... WHERE NOT EXISTS (api pending/delivered)` as `origin='sweeper'`, `type='edit'`, `status='pending'`; if changed, mark older pending `origin='sweeper'` rows same key `superseded`; return `"enqueued"`.
- Heap/string copy: stale text `"⏳ Still working on this — Muse hasn't finished yet. I'll update this card when it does."`; dead text `"⚠️ I couldn't complete this request. Check /status or try again."`. Idempotency keys `sweep:stale:<chatId>:<ackMessageId>`, `sweep:dead:<updateId>`.
- Stale candidates: queue `status IN ('pending','claimed')`, `ack_message_id IS NOT NULL`, `stale_notified_at IS NULL`, skip entirely while paused, `received_at <= now - STALE_AFTER_SECONDS`, and `(resumed_at IS NULL OR resumed_at <= now - STALE_AFTER_SECONDS)`; chat id from payload chat id else `OWNER_ID`. Set `stale_notified_at` on enqueued or skipped; leave null on deferred.
- Dead candidates: queue `status='dead'`, `ack_message_id IS NOT NULL`, `dead_notified_at IS NULL`; chat id likewise; set `dead_notified_at` on enqueued or skipped; leave null on deferred. Not skipped by pause.

- [ ] **Step 1: Write failing tests (`tests/worker-maintenance.test.mjs`).**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "./helpers/worker-harness.mjs";

const seedQueue = (h, o) => h.exec(
  "INSERT INTO queue (update_id,payload,ack_message_id,received_at,status) VALUES (?,?,?,?,?)",
  o.id, JSON.stringify({ message: { chat: { id: 42, type: "private" }, from: { id: 42 } } }),
  o.ack ?? null, o.received ?? "2026-01-01T00:00:00.000Z", o.status ?? "pending");

test("stale notice goes through outbound, defers on pending API edit, skips on delivered, sends on dead", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  seedQueue(h, { id: 1, ack: 501 });
  await h.scheduled();
  const item = (await h.query("SELECT origin,type,message_id,status,text FROM outbound WHERE idempotency_key='sweep:stale:42:501'"))[0];
  assert.equal(item.origin, "sweeper"); assert.equal(item.status, "pending"); assert.match(item.text, /Still working/);
  assert.ok((await h.query("SELECT stale_notified_at FROM queue WHERE update_id=1"))[0].stale_notified_at);
  await h.scheduled(); // delivers the pending sweeper edit
  assert.equal((await h.query("SELECT status FROM outbound WHERE idempotency_key='sweep:stale:42:501'"))[0].status, "delivered");
  assert.ok(h.telegramCalls.some(c => c.method === "editMessageText" && c.params.message_id === 501));
  // deferred when an api edit is pending; enqueued after it is dead
  seedQueue(h, { id: 2, ack: 502, received: "2026-01-01T00:00:01.000Z" });
  h.exec("INSERT INTO outbound (id,idempotency_key,type,chat_id,message_id,text,status,origin,supersede_key,created_at,updated_at,next_attempt_at) VALUES ('api2','api2','edit','42',502,'result','pending','api','card:42:502','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','2999-01-01T00:00:00.000Z')");
  await h.scheduled();
  assert.equal((await h.query("SELECT COUNT(*) n FROM outbound WHERE idempotency_key='sweep:stale:42:502'"))[0].n, 0);
  assert.equal((await h.query("SELECT stale_notified_at FROM queue WHERE update_id=2"))[0].stale_notified_at, null);
  h.exec("UPDATE outbound SET status='dead' WHERE id='api2'");
  await h.scheduled();
  assert.equal((await h.query("SELECT COUNT(*) n FROM outbound WHERE idempotency_key='sweep:stale:42:502'"))[0].n, 1);
});

test("pause excludes held stale items; post-resume grace applies; dead notices enqueue", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  seedQueue(h, { id: 10, ack: 601 });
  h.exec("INSERT INTO settings VALUES ('paused','1','2026-01-01T00:00:00.000Z')");
  await h.scheduled();
  assert.equal((await h.query("SELECT COUNT(*) n FROM outbound"))[0].n, 0);
  h.exec("INSERT INTO settings VALUES ('paused','0','2026-01-01T00:00:01.000Z') ON CONFLICT(key) DO UPDATE SET value='0'");
  h.exec("INSERT INTO settings VALUES ('resumed_at',?, '2026-01-01T00:00:01.000Z') ON CONFLICT(key) DO UPDATE SET value=excluded.value", new Date().toISOString());
  await h.scheduled();
  assert.equal((await h.query("SELECT COUNT(*) n FROM outbound WHERE origin='sweeper'"))[0].n, 0);
  h.exec("UPDATE settings SET value='2020-01-01T00:00:00.000Z' WHERE key='resumed_at'");
  await h.scheduled();
  assert.equal((await h.query("SELECT COUNT(*) n FROM outbound WHERE origin='sweeper'"))[0].n, 1);
  seedQueue(h, { id: 11, ack: 602, status: "dead" });
  await h.scheduled();
  assert.ok((await h.query("SELECT COUNT(*) n FROM outbound WHERE idempotency_key='sweep:dead:11'"))[0].n === 1);
});

test("retention purges aged done/dead/outbound/cache; expired outbound leases handled", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  seedQueue(h, { id: 20, status: "done", received: "2020-01-01T00:00:00.000Z" });
  h.exec("UPDATE queue SET acked_at='2020-01-01T00:00:00.000Z' WHERE update_id=20");
  seedQueue(h, { id: 21, status: "dead", received: "2020-01-01T00:00:00.000Z" });
  h.exec("UPDATE queue SET dead_at='2020-01-01T00:00:00.000Z' WHERE update_id=21");
  h.exec("INSERT INTO cache (key,value,updated_at,expires_at) VALUES ('old','{}','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z')");
  h.exec("INSERT INTO outbound (id,idempotency_key,type,chat_id,text,status,origin,created_at,updated_at,delivered_at) VALUES ('d1','d1','text','42','x','delivered','api','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z')");
  h.exec("INSERT INTO outbound (id,idempotency_key,type,chat_id,text,status,origin,created_at,updated_at,claim_token,lease_expires_at) VALUES ('t1','t1','text','42','x','pending','api','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z','tok','2000-01-01T00:00:00.000Z')");
  h.exec("INSERT INTO outbound (id,idempotency_key,type,chat_id,message_id,text,status,origin,supersede_key,created_at,updated_at,claim_token,lease_expires_at) VALUES ('e1','e1','edit','42',70,'x','pending','api','card:42:70','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z','tok2','2000-01-01T00:00:00.000Z')");
  await h.scheduled();
  assert.equal((await h.query("SELECT COUNT(*) n FROM queue WHERE update_id IN (20,21)"))[0].n, 0);
  assert.equal((await h.query("SELECT COUNT(*) n FROM cache WHERE key='old'"))[0].n, 0);
  assert.equal((await h.query("SELECT status FROM outbound WHERE id='d1'"))[0].status, undefined);
  assert.equal((await h.query("SELECT status FROM outbound WHERE id='t1'"))[0].status, "uncertain");
  assert.equal((await h.query("SELECT status FROM outbound WHERE id='e1'"))[0].status, "pending");
  assert.ok((await h.query("SELECT next_attempt_at FROM outbound WHERE id='e1'"))[0].next_attempt_at);
});

test("due outbound retry hits the attempt cap and dead-letters", async (t) => {
  const h = createHarness({ OUTBOUND_MAX_ATTEMPTS: "2" }); t.after(() => h.close()); await h.ensureSchema();
  h.onTelegram = () => ({ status: 500, body: { ok: false, error_code: 500, description: "Internal" } });
  const r = await h.api("POST", "/outbound", { body: { idempotency_key: "cap", type: "text", text: "x" } });
  assert.equal(r.data.item.status, "pending"); assert.equal(r.data.item.attempts, 1);
  h.exec("UPDATE outbound SET next_attempt_at='2000-01-01T00:00:00.000Z' WHERE idempotency_key='cap'");
  await h.scheduled();
  const dead = (await h.query("SELECT status, attempts, dead_at FROM outbound WHERE idempotency_key='cap'"))[0];
  assert.equal(dead.status, "dead"); assert.equal(dead.attempts, 2); assert.ok(dead.dead_at);
});
```

- [ ] **Step 2: Run tests to verify they fail.**

Run: `node --test tests/worker-maintenance.test.mjs`
Expected: FAIL (scheduled is a no-op).

- [ ] **Step 3: Implement `runMaintenance` and `scheduled` in `relay/worker.js`.**

Implement steps 1–6 per spec section 8 and the rules above. Use `readPauseState` to skip stale step while paused; read `resumed_at` setting for grace. Retention SQL uses `cfg`. Sweeper enqueue uses conditional single `INSERT OR IGNORE ... SELECT ... WHERE NOT EXISTS(...)` and updates older pending sweeper rows to `superseded`. Cron delivery executes before sweeper enqueue (new sweeper edits deliver on the next run). Limit candidate loops (e.g. 20 stale/dead per run) and batch D1 statements to stay well under 50 subrequests.

- [ ] **Step 4: Run tests to verify they pass.**

Run: `node --test tests/worker-maintenance.test.mjs`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit.**

```bash
git add relay/worker.js tests/worker-maintenance.test.mjs
git commit -m "add cron maintenance, sweeper notices, and retention"
```

---

### Task 8: Status endpoint

**Files:**
- Modify: `relay/worker.js`
- Create: `tests/worker-status.test.mjs`

**Interfaces:**
- `GET /status` (bearer auth) returns `schema_version:1, ok:true, now, queue:{pending, claimed, dead, done_retained, oldest_pending_age_seconds, due_retries, stale_notified, dead_items:[{key,dead_at,error,attempts}]}, pause:{paused, paused_since, held}, outbound:{pending,delivered,dead,superseded,uncertain, dead_items:[{idempotency_key,dead_at,error,attempts}]}, cache:{keys,expired}, wake:{key_registered,last_wake_at}`.
- `dead_items` capped at 10; no message payload text in response.

- [ ] **Step 1: Write failing tests (`tests/worker-status.test.mjs`).**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "./helpers/worker-harness.mjs";

test("status reports queue/pause/outbound/cache/wake summaries without payload text", async (t) => {
  const h = createHarness(); t.after(() => h.close()); await h.ensureSchema();
  await h.webhook({ update_id: 1, message: { message_id: 2, text: "TOP SECRET BODY", from: { id: 42 }, chat: { id: 42, type: "private" } } });
  h.exec("UPDATE queue SET status='dead', dead_at=?, last_error=? WHERE update_id=1", new Date().toISOString(), JSON.stringify({ code: "bad", message: "no", at: new Date().toISOString() }));
  h.exec("INSERT INTO settings VALUES ('paused','1',?) ON CONFLICT(key) DO UPDATE SET value='1'", new Date().toISOString());
  await h.webhook({ update_id: 2, message: { message_id: 3, text: "held", from: { id: 42 }, chat: { id: 42, type: "private" } } });
  h.exec("INSERT INTO outbound (id,idempotency_key,type,chat_id,text,status,origin,created_at,updated_at) VALUES ('o1','k1','text','42','x','uncertain','api',?,?)", new Date().toISOString(), new Date().toISOString());
  h.exec("INSERT INTO cache (key,value,updated_at,expires_at) VALUES ('old','{}',?,?)", new Date().toISOString(), "2000-01-01T00:00:00.000Z");
  const res = await h.api("GET", "/status");
  assert.equal(res.status, 200); assert.equal(res.data.schema_version, 1);
  assert.equal(res.data.queue.dead, 1); assert.equal(res.data.queue.dead_items.length, 1);
  assert.equal(res.data.pause.paused, true); assert.ok(res.data.pause.paused_since); assert.equal(res.data.pause.held, 1);
  assert.equal(res.data.outbound.uncertain, 1); assert.equal(res.data.cache.keys, 1); assert.equal(res.data.wake.key_registered, false);
  assert.equal(JSON.stringify(res.data).includes("TOP SECRET BODY"), false);
  assert.equal((await h.api("GET", "/status", { token: "wrong" })).status, 403);
});
```

- [ ] **Step 2: Run tests to verify they fail.**

Run: `node --test tests/worker-status.test.mjs`
Expected: FAIL (404).

- [ ] **Step 3: Implement `GET /status` in `relay/worker.js`.**

Query counts/aggregates as listed; compute `oldest_pending_age_seconds` from `MIN(received_at)` among pending; `due_retries` = pending with `next_attempt_at <= now`; `stale_notified` = queue rows with `stale_notified_at IS NOT NULL`; `held` only when paused = pending rows not matching paused control-command predicate; `cache.expired` = rows with `expires_at <= now`; `wake.key_registered` = setting `wake_key_hash` non-empty; `last_wake_at` = max `wake_at` or null. Return 403 on bad auth.

- [ ] **Step 4: Run tests to verify they pass.**

Run: `node --test tests/worker-status.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit.**

```bash
git add relay/worker.js tests/worker-status.test.mjs
git commit -m "add authenticated status endpoint"
```

---

### Task 9: Relay helper CLI and connector doc

**Files:**
- Modify: `connectors/custom.telegram-relay/bin/relay.py`
- Modify: `connectors/custom.telegram-relay/CONNECTOR.md`
- Create: `tests/python/test_relay.py`

**Interfaces:**
- CLI subcommands: `queue`, `claim [--limit N]`, `ack --token TOKEN KEYS...`, `fail --token TOKEN --error JSON KEYS...`, `status`, `cache KEY --text TEXT [--reply-markup JSON] [--ttl-seconds N]`, `outbound text --idempotency-key KEY --text TEXT [--reply-markup JSON] [--reply-to-message-id N] [--chat-id ID] [--correlation-id ID]`, `outbound edit --idempotency-key KEY --message-id N --text TEXT [--reply-markup JSON] [--chat-id ID] [--correlation-id ID]`, `outbound-status KEY`, `setup`, `teardown`. (Wake commands added in Task 14.)
- HTTP mapping: `claim` POST `/claim`; `ack` POST `/ack` `{keys, claim_token}`; `fail` POST `/fail` `{keys, claim_token, error}`; `status` GET `/status`; `cache` POST `/cache` with optional `ttl_seconds`; `outbound text/edit` POST `/outbound` with `type` and only non-null fields; `outbound-status` GET `/outbound?idempotency_key=<urlencoded>`; `keywords`: URL-quote query value with `urllib.parse.quote`.
- Keep custom `User-Agent: Muse-Telegram-Relay/1.1`, redirects disabled, surrogate auth via `add_surrogate_to_request(request, "custom.telegram-relay", allowed_hosts=[HOST])`, JSON printed response, HTTP errors print `{ok:false,status,error}` and exit 1.

- [ ] **Step 1: Write failing tests (`tests/python/test_relay.py`).**

Use a fake `dynamic_credentials` module (add `add_surrogate_to_request(request, credential, allowed_hosts=None)` setting `Authorization: Bearer hsurr:test`) and patch `urllib.request.build_opener` with an opener that records `request.full_url`, `request.get_method()`, and parsed JSON body, returning a fake JSON response. Tests assert payloads for: `claim --limit 5` → `{"limit":5}`; `ack --token tok u:1 u:2`; `fail --token tok --error '{"code":"temporary","message":"x"}' u:1`; `status`; `cache today --text '<b>x</b>' --ttl-seconds 120`; `outbound text --idempotency-key k --text hi --reply-to-message-id 9`; `outbound edit --idempotency-key e --message-id 55 --text new`; `outbound-status a b` URL-encodes the query; malformed `--error` exits nonzero before HTTP.

- [ ] **Step 2: Run tests to verify they fail.**

Run: `python -m unittest discover -s tests/python -v`
Expected: FAIL (subcommands missing).

- [ ] **Step 3: Implement CLI in `relay.py`.**

Refactor `main()` with nested subparsers for `outbound` (`text`/`edit`). Reuse a `request(method, path, payload=None)` helper that performs the HTTP call and prints JSON; on `HTTPError` print error JSON and `SystemExit(1)`. Parse `--error` JSON as object. Build payloads omitting unset options. Keep `BASE = "https://YOUR_WORKER_HOST"` / `HOST = "YOUR_WORKER_HOST"` placeholders. Update `CONNECTOR.md` commands/examples and response notes (per-key result arrays for ack/fail; claim token required).

- [ ] **Step 4: Run tests to verify they pass.**

Run: `python -m unittest discover -s tests/python -v`
Expected: PASS.

- [ ] **Step 5: Commit.**

```bash
git add connectors/custom.telegram-relay/bin/relay.py connectors/custom.telegram-relay/CONNECTOR.md tests/python/test_relay.py
git commit -m "extend relay helper for claim, ack, fail, status, and outbound"
```

---

### Task 10: Skill, templates, state, scheduled job

**Files:**
- Modify: `skill/telegram_bot_control/SKILL.md`
- Modify: `templates/state.json`
- Modify: `templates/scheduled-job.md`

**Interfaces:**
- `templates/state.json` gains `"handled_update_ids": []` (retain existing keys).
- Skill/scheduled-job contract: pickup via `relay.py claim`; use returned `claim_token` for `ack`/`fail`; inspect per-key results; use outbound `edit`/`text` for user-visible text, edits, reminders; media via `telegram_connector upload`; handle `handled_update_ids` dedupe; Worker-owned pause; history rotation; downloads cleanup.

- [ ] **Step 1: Update `templates/state.json`.**

Add `"handled_update_ids": []` after `last_handled_update_id`.

- [ ] **Step 2: Rewrite affected `SKILL.md` rules.**

Replace "Receive and handle updates" queue/ack instructions with: call `python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py claim`; if empty and no new approval notices finish silently; process items in `update_id` order; skip/ack immediately items whose `update_id` is in `state.json.handled_update_ids` without repeating side effects; append handled IDs (cap 200 most recent), save state atomically, then `relay.py ack --token <claim_token> <keys...>`; inspect per-key results; on per-item failure call `relay.py fail --token ... --error '<json>'` using allowlisted codes only for permanent failures; never blindly resend whole batches; edit ack cards and send texts/reminders through `relay.py outbound edit|text` (idempotency keys namespaced by update id); media through Telegram connector upload. Add pause rule: Worker owns `/pause`/`/resume`; record queued commands, mirror `paused`/`paused_since` from `relay.py status`, never re-toggle or duplicate confirmations; `/status` still handled when paused. Update history rule: read last 50 entries; when `history.jsonl` exceeds 1,000 lines rewrite atomically to last 200. Add download cleanup: delete files in `~/workspace/telegram-bot/downloads/` older than 7 days and temporary files after each request. Update `/status` text to mention queue health/dead-letter via relay `status`. Keep approval, chat-management, groups/channels, and security rules unchanged.

- [ ] **Step 3: Update `templates/scheduled-job.md`.**

Relay-mode body: fast path `state.json` then `relay.py claim`; if empty and no new pending approvals, finish silently (no chat report/tracking); do not fall back to getUpdates; read connector docs/skill/pending_actions/history only when there are items or approval notices; handle claimed items per skill; edit ack card via outbound edit; record handled IDs/state atomically before ack; call ack/fail with token; never repeat completed actions; log only handled authorized requests or failures. Schedule stays every 1 minute for v1.1. Mention pause semantics and outbound/media routing briefly. Update direct-polling mode: keep getUpdates flow but use `handled_update_ids` dedupe and outbound edits where practical.

- [ ] **Step 4: Validate JSON and check stale references.**

Run: `python -c "import json; json.load(open('templates/state.json', encoding='utf-8'))"` and `python -c "import json; json.load(open('templates/pending_actions.json', encoding='utf-8'))"` (both exit 0). Ensure no skill/scheduled-job text still says to call plain `relay.py queue` as the pickup path or `relay.py ack <keys>` without a token.

- [ ] **Step 5: Commit.**

```bash
git add skill/telegram_bot_control/SKILL.md templates/state.json templates/scheduled-job.md
git commit -m "update skill and templates for claims, outbound, pause, and cleanup"
```

---

### Task 11: Phase 1 documentation set

**Files:**
- Create: `docs/ARCHITECTURE.md`
- Create: `docs/adr/0001-keep-cloudflare-relay-and-upgrade-queue.md`
- Create: `docs/ALTERNATIVES.md`
- Modify: `README.md`, `SETUP.md`, `SECURITY.md`, `PROMPT_FOR_YOUR_MUSE.md`

**Interfaces:** documentation only; must match implemented endpoints, CLI, defaults, and schema.

- [ ] **Step 1: Create the three docs.**

`docs/ARCHITECTURE.md`: components, flow diagrams, queue state machine, outbound statuses/supersede rules, pause lifecycle, cron sweeper, schema tables/columns, endpoint contracts, auth model, latency budget table (spec section 12), retention/config defaults, security notes, link to spec and ADR.
`docs/adr/0001-keep-cloudflare-relay-and-upgrade-queue.md`: context, decision (keep Worker+D1; D1 lease claims; outbound media option 1; Worker-owned pause; conditional wake hook; file-queue transport deferred), consequences/alternatives.
`docs/ALTERNATIVES.md`: credit the file-queue document for the no-cloud/always-on-machine case; describe P2 one-product-two-transports as future work behind same event schema; record R2 revisit triggers from the locked media decision.

- [ ] **Step 2: Update README/SETUP/PROMPT.**

README: update features/how-it-works sequence diagram (claim/ack/outbound/cron), latency table, repo layout including `docs/` and `tests/`, security bullets for claim fencing/new endpoints, remove "D1 queue" wording that implies read-only `/queue` pickup. SETUP: add dashboard step for Cron Trigger `* * * * *` (Workers → Settings → Triggers → Cron Triggers), note automatic schema migration on first request, update daily/setup verification to claim/status, mention outbound, pause behavior, media verified note, and Phase 2 hook optional pointer. PROMPT_FOR_YOUR_MUSE: add cron trigger user step, migration automatic, claim/claim-token schedule job, outbound usage, pause behavior, and optional hook-spike step; keep no-secrets-in-chat rule.

- [ ] **Step 3: Update SECURITY.md (non-wake scope).**

Add scope/notes for `/claim`, `/ack`, `/fail`, `/outbound`, `/status` bearer auth, claim/lease token fencing, pause flag toggling only for owner private `/pause`/`/resume`, outbound idempotency/ambiguous text behavior, and that wake key exception is documented when Phase 2 ships. Keep existing sections.

- [ ] **Step 4: Cross-check docs against code.**

Run: `node --test tests/` and `python -m unittest discover -s tests/python -v`; read docs quickly against `relay/worker.js` route list and `relay.py` subcommands; fix discrepancies.

- [ ] **Step 5: Commit.**

```bash
git add docs/ARCHITECTURE.md docs/adr/0001-keep-cloudflare-relay-and-upgrade-queue.md docs/ALTERNATIVES.md README.md SETUP.md SECURITY.md PROMPT_FOR_YOUR_MUSE.md
git commit -m "document v1.1 queue architecture, setup, and alternatives"
```

---

### Task 12: Phase 1 full verification

**Files:** all Phase 1 files; fix any failures found.

**Interfaces:** none new.

- [ ] **Step 1: Run the full offline checks.**

```bash
node --test tests/
python -m unittest discover -s tests/python -v
python -m py_compile connectors/custom.telegram-bot/bin/telegram_bot.py connectors/custom.telegram-relay/bin/relay.py
node --input-type=module --check < relay/worker.js
git status --short
```

Expected: all Node/Python tests pass; py_compile and node syntax check exit 0; no unexpected staged/untracked files.

- [ ] **Step 2: Run the CI-equivalent JSON/YAML/secret checks.**

Run the inline Python blocks from `.github/workflows/ci.yml` (JSON validation, YAML validation, committed secret scan) locally or push a branch to let CI run them. Expected: all pass.

- [ ] **Step 3: Fix failures and commit.**

If any check revealed a bug, fix it with a focused test change/add and commit; otherwise this task is complete with no commit.

---

### Task 13: Phase 0 Muse hook spike (user-run, gate for Phase 2)

**Files:**
- Modify: `docs/ARCHITECTURE.md` (add "Hook spike result" section after running)

**Interfaces:** none; decision output is go/no-go.

- [ ] **Step 1: Run the throwaway hook spike (spec 11.1).**

Register a throwaway hook with Muse `hooks.add`; confirm script invocation and `silent` vs `wake` return contract; confirm the script can read a private file (`~/workspace/telegram-bot/wake.key`, mode 600) without connector credentials; confirm a `wake` result starts a Muse worker that can use `custom.telegram-bot`, `custom.telegram-relay`, the skill, and workspace files; measure message-arrival → hook tick → agent start → Telegram reply latency across at least 5 messages.

- [ ] **Step 2: Apply the go/no-go rule.**

Go if the hook reliably wakes and latency is acceptable (< ~60 s, ideally ~5–10 s) or saving agent runs outweighs speed; 5 s polling is 17,280 requests/day, 17.28% of the free 100k/day quota. No-go if wake latency is ~3–4 min or unreliable.

- [ ] **Step 3: Record the result and commit.**

Add the outcome, measured latencies, and chosen branch to `docs/ARCHITECTURE.md`. If no-go, skip Tasks 14–15 and keep the 1-minute scheduled job.

```bash
git add docs/ARCHITECTURE.md
git commit -m "record Muse hook spike result and decision"
```

---

### Task 14: Wake endpoints and helper commands (only if Task 13 says go)

**Files:**
- Modify: `relay/worker.js`
- Modify: `connectors/custom.telegram-relay/bin/relay.py`
- Modify: `connectors/custom.telegram-relay/CONNECTOR.md`
- Create: `tests/worker-wake.test.mjs`
- Modify: `tests/python/test_relay.py`

**Interfaces:**
- `POST /wake-key` (bearer) body `{hash}` exactly 64 lowercase hex chars → stores settings `wake_key_hash`, `wake_key_updated_at`; returns `{schema_version:1, ok:true}`; invalid hash → 400. `DELETE /wake-key` (bearer) clears both → `{schema_version:1, ok:true}`.
- `POST /wake-check` header `X-Muse-Wake-Key: <raw key>`: no stored hash or missing/mismatched key → 403; hash presented key with SHA-256 hex via WebCrypto and compare constant-time. On match: call `reapExpiredQueueLeases`, read pause state (503 on DB error), then atomically `UPDATE queue SET wake_at=? WHERE update_id IN (SELECT ... pending due, attempts<MAX, (wake_at IS NULL OR wake_at <= now - WAKE_RETRY_SECONDS), and paused predicate when paused ... LIMIT 100) RETURNING update_id`; body is only `{schema_version:1, wake: boolean}`; no counts or content.
- CLI: `relay.py wake-key --hash-file PATH` (read text, strip whitespace, SHA-256 hex, POST `/wake-key {"hash": ...}`), `relay.py wake-key-clear` (DELETE `/wake-key`).

- [ ] **Step 1: Write failing tests (`tests/worker-wake.test.mjs`).**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "./helpers/worker-harness.mjs";
import { createHash } from "node:crypto";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const upd = (id, text = "hello") => ({ update_id: id, message: { message_id: id, text, from: { id: 42 }, chat: { id: 42, type: "private" } } });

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
```

Add assertions/tests: claimed/backoff items do not wake; while paused only owner `/status`/`/resume` pending rows wake; cleanup `DELETE /wake-key` clears; relay.py `wake-key --hash-file` payload + `wake-key-clear` DELETE.

- [ ] **Step 2: Run tests to verify they fail.**

Run: `node --test tests/worker-wake.test.mjs` and `python -m unittest discover -s tests/python -v`
Expected: FAIL.

- [ ] **Step 3: Implement endpoints and CLI.**

Implement `sha256Hex(text)`, constant-time hex compare, routes `/wake-key` (POST/DELETE), `/wake-check`; reuse pause-filter builder and `reapExpiredQueueLeases`. Add relay.py subcommands and tests. Update relay `CONNECTOR.md` with wake-key/wake-check docs (hash only; raw key stays in private file).

- [ ] **Step 4: Run tests to verify they pass.**

Run: `node --test tests/worker-wake.test.mjs` and `python -m unittest discover -s tests/python -v`
Expected: PASS.

- [ ] **Step 5: Commit.**

```bash
git add relay/worker.js connectors/custom.telegram-relay/bin/relay.py connectors/custom.telegram-relay/CONNECTOR.md tests/worker-wake.test.mjs tests/python/test_relay.py
git commit -m "add hash-only wake key and wake-check endpoints"
```

---

### Task 15: Hook script template, 15-minute backstop, wake security docs (only if Task 13 says go)

**Files:**
- Create: `templates/muse-queue-wake.sh`
- Modify: `templates/scheduled-job.md`, `SECURITY.md`, `SETUP.md`, `PROMPT_FOR_YOUR_MUSE.md`, `docs/ARCHITECTURE.md`, `README.md`

**Interfaces:**
- Hook script template reads host placeholder `YOUR_WORKER_HOST` and raw key from `~/workspace/telegram-bot/wake.key` at runtime; POSTs `https://YOUR_WORKER_HOST/wake-check` with `X-Muse-Wake-Key` and short timeout; prints the hook's `wake` signal when JSON contains `"wake":true`, else `silent` (adjust final output wording to the confirmed Phase 0 hook contract). No secrets hard-coded.
- Scheduled-job hook branch: schedule the relay-mode job every 15 minutes as backstop and approval-card notice check (document tradeoff: approval notices may be up to 15 minutes late); hook-woken workers run the relay-mode body on demand.

- [ ] **Step 1: Create the hook script template.**

Write `templates/muse-queue-wake.sh` with `#!/usr/bin/env bash`, `set -euo pipefail`, key path `$HOME/workspace/telegram-bot/wake.key`, `curl -fsS --max-time 4 -X POST -H "X-Muse-Wake-Key: $(cat "$KEY_FILE")" "https://YOUR_WORKER_HOST/wake-check"`; if response matches `"wake"[[:space:]]*:[[:space:]]*true` output the wake token else the silent token. Mark executable in repo if Git tracks mode (`git update-index --chmod=+x`).

- [ ] **Step 2: Update scheduled job, security, setup, and architecture docs.**

Add hook-mode section to `templates/scheduled-job.md`. Add `SECURITY.md` "Wake key exception": hook runs without connector credentials, only SHA-256 hash stored in D1, key only answers work-waiting yes/no, raw key in mode-600 workspace file, rotation via `/wake-key` or `DELETE /wake-key`, scope update. Update SETUP/PROMPT/ARCHITECTURE/README with optional hook setup: generate ≥32 random bytes, write key file mode 600, compute SHA-256, register via `relay.py wake-key --hash-file`, register hook via Muse `hooks.add` (use the confirmed Phase 0 mechanism), switch scheduled job to 15-minute backstop, rollback by deleting hook + `relay.py wake-key-clear` + restore 1-minute schedule. Record hook spike result reference.

- [ ] **Step 3: Verify script syntax and offline checks.**

Run: `bash -n templates/muse-queue-wake.sh` (exit 0), `node --test tests/`, `python -m unittest discover -s tests/python -v`, and the CI JSON/YAML/secret checks. Expected: all pass. Optionally run a manual local smoke test against a mock `/wake-check` server confirming `wake` and `silent` outputs if the shell supports it.

- [ ] **Step 4: Commit.**

```bash
git add templates/muse-queue-wake.sh templates/scheduled-job.md SECURITY.md SETUP.md PROMPT_FOR_YOUR_MUSE.md docs/ARCHITECTURE.md README.md
git commit -m "add optional Muse wake hook template and backstop docs"
```

---

## Deferred (documented only, not built)

- P2 local file-queue transport behind the same event schema (documented in `docs/ALTERNATIVES.md`).
- R2 media queue: revisit only if media sends fail in practice, scheduled media must go out while Muse is down, or multiple Muse instances share one bot.
