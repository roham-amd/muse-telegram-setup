# Queue reliability and wake hook — v1.1 design

Date: 2026-12-22
Status: Draft for approval
Repo: `roham-amd/muse-telegram-setup`

## 1. Intent and why

Keep the existing Cloudflare Worker + D1 relay as the backbone of the Telegram
setup. Harden its queue with the good ideas from the file-queue architecture
document without adopting the document's grammY bot, systemd service, or local
folders. The result should stay reliable when a Muse VM is replaced, avoid
duplicate or silently stuck messages, make outbound control messages durable,
make failures visible, and leave a clean path for an optional Muse wake hook
if the hook proves fast enough.

Success looks like:

- Two overlapping Muse runs can never process the same update twice.
- A crashed or stalled Muse run stops holding a request forever; the item is
  retried with backoff, then dead-lettered and surfaced.
- The user is told once when a "Got it" card has been waiting too long or has
  failed, even while Muse is down.
- Muse can queue text messages, edits, and reminders through the Worker with
  idempotency and delivery tracking.
- Approve/Deny taps are never overwritten by the generic loading state, typed
  status commands show cached screens immediately, and acknowledgement does
  not hit Cloudflare's per-request query limit.
- Connector media upload/download is verified and documented.
- If Muse hooks pass the Phase 0 spike, a hash-only wake key lets a 5-second
  hook ask the Worker whether work is waiting without reading messages; the
  one-minute scheduled job becomes a 15-minute backstop. If the spike fails,
  the one-minute job stays and no wake code ships enabled.

## 2. Goals

1. Atomic, lease-based claims on queued Telegram updates, with claim token
   checked by `/ack` and `/fail`.
2. Dead-letter path with bounded retries and backoff, plus a Cloudflare Cron
   Trigger sweeper that updates stale/dead acknowledgement cards once and
   cleans up retained rows/cache.
3. First-class outbound queue for text and edit items with idempotency keys,
   delivery state, retries, and a media-ready schema. Media itself stays on
   the Telegram bot connector in v1.1.
4. Versioned API envelopes, structured errors, timestamps, and `/status`
   visibility (queue/outbound/cache/wake health).
5. Fix the known repo bugs: approve/deny callback handling, cached screens
   for typed commands, handled-ID dedupe instead of skipping every lower ID,
   single-query acknowledge, and dedupe-before-ack webhook insertion.
6. Test/fix Telegram connector upload/download (including a near-50 MB
   upload case) and record verified results.
7. Ship behavioral tests in CI and the documentation set:
   `docs/ARCHITECTURE.md`, a decision record, `docs/ALTERNATIVES.md`,
   and updates to README/SETUP/PROMPT/SECURITY/connector docs/skill/templates.
8. Conditional Phase 2: wake-key registration, `/wake-check`, a hook script
   template, and a 15-minute backstop schedule, gated on the Phase 0 spike.

## 3. Non-goals and anti-goals

- No grammY/TypeScript bot process, systemd service, or local file queue in
  v1.1. No file-queue transport implementation now (documented as future work).
- No R2 binding or media uploads through the Worker in v1.1.
- No change to the single-owner security model or moving Muse's structured
  approvals, payments, or credential entry into Telegram.
- No attempt to make real reply latency lower than the Muse trigger allows:
  without the hook, pickup waits for the next one-minute scheduled run; with
  the hook, latency depends on Muse's hook implementation (measured in Phase 0).
- Do not exceed Cloudflare free-plan limits: 100,000 Worker requests/day,
  50 subrequests per Worker request, D1 row/query limits.
- Never store secrets in hook scripts, logs, or repo files. Wake key is
  hash-only on the Worker and lives in a private local file.

## 4. Constraints

- Muse is triggered by a one-minute scheduled job today. The Worker cannot
  call into Muse. The only possible faster trigger is Muse's hook mechanism
  (`hooks.add`, script ends in `silent` or `wake`), which is unverified and is
  Phase 0.
- Cloudflare Worker cron triggers run at one-minute granularity; the free plan
  allows them. D1 is SQLite; schema upgrades must work for a fresh database and
  for an already-deployed v1 database without manual SQL.
- The connector helpers run inside Muse with a credential surrogate for
  `custom.telegram-relay` (`Authorization: Bearer`) and
  `custom.telegram-bot`; hook scripts reportedly run without connector
  credentials.
- Bot API media limits apply; upload/download are currently marked untested.

## 5. Approaches considered

### 5.1 Backbone
- **Chosen: keep Cloudflare Worker + D1.** Stays up when the Muse VM is
  replaced, works from anywhere, already has owner lock and instant UX.
- Rejected: local file queue with grammY + systemd + `queue-wake.sh`. Needs a
  shared always-on machine and a second long-running service; loses the
  repo's portability. The document's queue engineering ideas are borrowed
  instead. Its "wake only when there's work" idea returns only as the
  conditional Phase 2 hook.

### 5.2 Outbound media (locked decision)
- **Chosen: option 1 — text/edit queue in the Worker, media via the Telegram
  connector.** Media is generated while Muse is online anyway; text, edits,
  and reminders gain durable retry/idempotency. Connector upload/download must
  be tested and fixed first (including near 50 MB); outbound schema must
  already carry media fields so R2 can be added later without migration.
- Rejected: option 2 R2 media bucket (new binding/setup/lifecycle/memory
  concerns, speculative infrastructure); option 3 direct multipart relay
  through Worker without storage (adds a hop without durability).
- Revisit R2 only if media sends start failing in practice, scheduled media
  must go out while Muse is down, or multiple Muse instances share one bot.

### 5.3 Retained vs deleted acknowledgements
- **Chosen: mark `done` in one query, retain briefly, purge with TTL.**
  Satisfies both "ack in one query" and "TTL for completed rows"; enables
  status/latency data and idempotent ack retries.
- Rejected: immediate delete (loses ack idempotency and metrics); keeping
  forever (unbounded D1 growth).

### 5.4 Wake hook
- **Chosen: conditional Phase 2.** Phase 0 spike decides. Fast/reliable hook
  → implement; slow (reported risk: 3–4 min) or unreliable → keep the
  one-minute scheduled job and do not enable wake endpoints.
- Rejected: assuming hooks work without testing; putting wake logic in v1.1
  core.

### 5.5 Local file-queue transport
- Deferred (P2). Record in `docs/ALTERNATIVES.md` as a future transport
  behind the same event schema for users who refuse Cloudflare. Not built.

## 6. Data model and migration

All timestamps are ISO 8601 UTC strings. `schema_version` in API responses is
the integer `1` for this design. D1 `settings` stores DB migration state and
wake-key hash.

### 6.1 `settings`

```sql
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

Keys: `db_schema_version` (`"1"`), `wake_key_hash` (64 lowercase hex SHA-256,
Phase 2 only), `wake_key_updated_at`.

### 6.2 `queue` (existing table, extended)

Existing columns: `update_id INTEGER PRIMARY KEY`, `payload TEXT NOT NULL`,
`ack_message_id INTEGER`, `received_at TEXT NOT NULL`.

New columns:
- `status TEXT NOT NULL DEFAULT 'pending'` — `pending`, `claimed`, `done`,
  `dead`.
- `claim_token TEXT` — token of the current/last claim; retained on `done`
  and `dead` rows for idempotent responses.
- `claimed_at TEXT`, `lease_expires_at TEXT`.
- `attempts INTEGER NOT NULL DEFAULT 0` — incremented when claimed.
- `next_attempt_at TEXT` — earliest time a pending row may be claimed again.
- `last_error TEXT` — JSON `{code, message, retryable?, at}`.
- `acked_at TEXT`.
- `stale_notified_at TEXT` — when the 10-minute "still working" card update
  was attempted.
- `dead_notified_at TEXT` — when the failure card update was attempted.
- `wake_at TEXT` — last time `/wake-check` returned yes because of this row
  (Phase 2).

Indexes:

```sql
CREATE INDEX IF NOT EXISTS idx_queue_claim
  ON queue(status, next_attempt_at, update_id);
CREATE INDEX IF NOT EXISTS idx_queue_lease
  ON queue(status, lease_expires_at);
```

### 6.3 `outbound` (new)

```sql
CREATE TABLE IF NOT EXISTS outbound (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  correlation_id TEXT,
  type TEXT NOT NULL,              -- text | edit | photo | document | video | audio | voice | animation
  chat_id TEXT,                    -- defaults to OWNER_ID when null
  text TEXT,
  message_id INTEGER,              -- edit target
  parse_mode TEXT DEFAULT 'HTML',
  reply_markup TEXT,               -- JSON string
  reply_to_message_id INTEGER,
  payload_ref TEXT,                -- opaque: local path in v1.1, R2 object key later
  sha256 TEXT,
  size INTEGER,
  mime TEXT,
  caption TEXT,
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | delivered | dead
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  claim_token TEXT,
  claimed_at TEXT,
  lease_expires_at TEXT,
  error TEXT,                      -- structured JSON error
  telegram_message_id INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  delivered_at TEXT,
  dead_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_outbound_due
  ON outbound(status, next_attempt_at);
```

In v1.1 `/outbound` accepts only `text` and `edit`; media types return `400`
with error code `media_via_connector`. Media metadata columns exist now so
R2 delivery later needs no schema migration.

### 6.4 `cache` (existing table, extended)

Add `expires_at TEXT`. `/cache` writes `expires_at = now + ttl_seconds`
(default 86400, allowed 60–604800). Lookup only treats a row as cached when
`expires_at IS NOT NULL AND expires_at > now`; existing rows after migration
have `NULL` and therefore behave as expired until refreshed. Cron purges
expired cache rows.

### 6.5 Migration

`ensureSchema(env)` runs before any route touches D1:

1. `CREATE TABLE IF NOT EXISTS settings (...)`.
2. Read `db_schema_version`; if `"1"`, return.
3. Create `queue`/`outbound`/`cache` with full schema if absent.
4. If `queue`/`cache` pre-exist, read `PRAGMA table_info(...)` and
   `ALTER TABLE ... ADD COLUMN` only missing columns. Existing queue rows keep
   their data, default to `status='pending'`, `attempts=0`; existing cache rows
   have no expiry.
5. Create indexes; upsert `settings.db_schema_version = "1"`.

Must be safe when two requests race a migration (tolerate duplicate-column
errors / re-check) and must be idempotent. This supports both a fresh Worker
and an already-deployed database with queued rows.

## 7. Queue lifecycle and API contracts

### 7.1 State machine

- Insert from webhook → `pending` (`attempts=0`, `next_attempt_at=null`).
- `/claim` → `claimed` (`attempts += 1`, `claim_token`, `claimed_at`,
  `lease_expires_at = now + CLAIM_LEASE_SECONDS`).
- `/ack` with matching token → `done` (`acked_at`, token retained;
  `lease_expires_at` cleared).
- `/fail` with matching token, or lease expiry: if `attempts >= MAX_ATTEMPTS`
  → `dead` (`dead_at`, `last_error`); else → `pending` with
  `next_attempt_at = now + backoff(attempts)` and `last_error`.
- `done` and `dead` are terminal; rows are purged by retention.

Defaults (Worker vars, optional with these defaults):
- `CLAIM_LEASE_SECONDS = 1800` (must exceed the longest expected task).
- `MAX_ATTEMPTS = 3`.
- `STALE_AFTER_SECONDS = 600`.
- `RETENTION_DAYS = 7` for done queue rows, delivered outbound rows, and cache
  is purged by expiry.
- `DEAD_RETENTION_DAYS = 30` for dead queue/outbound rows.
- `OUTBOUND_MAX_ATTEMPTS = 5`.
- `WAKE_RETRY_SECONDS = 600`.

Backoff: `min(3600, 30 * 2^(attempts-1))` seconds (30 s, 60 s, 120 s, …).

Structured error format (stored in `last_error` / `error`):

```json
{ "code": "lease_expired", "message": "Claim lease expired", "retryable": true, "at": "…" }
```

Claim/ack/fail errors: `{schema_version:1, ok:false, error:{code,message}}`
with HTTP 400 (validation) or 409 (`invalid_claim`).

### 7.2 Auth model

- `POST /telegram`: Telegram secret header (unchanged).
- `POST /wake-check`: `X-Muse-Wake-Key` raw key; SHA-256 compared to
  `settings.wake_key_hash` (Phase 2).
- Every other endpoint (`/queue`, `/claim`, `/ack`, `/fail`, `/cache`,
  `/outbound`, `/status`, `/setup`, `/teardown`, `/wake-key`):
  `Authorization: Bearer <RELAY_API_KEY>` (constant-time comparison preferred).
- `GET /health`: unauthenticated minimal `{ok:true, service, schema_version}`.

### 7.3 `POST /telegram` (fixes)

Order of operations:

1. Verify secret, parse update, require numeric `update_id`.
2. Owner check using existing `senderOf`/`chatOf`; non-owners never enter the
   queue. Private non-owner refusal "This is a private bot." remains.
3. `ensureSchema`; insert-first dedupe:
   `INSERT OR IGNORE INTO queue (update_id, payload, received_at, status) VALUES (?,?,?, 'pending')`.
   If not inserted (already handled/duplicate), return `ok` without sending any
   acknowledgement. This prevents duplicate ack cards on Telegram redelivery.
4. For the owner's private-chat updates, compute the immediate response and
   set `ack_message_id` on the row when a new message is sent. If sending the
   ack fails, the row still exists so Muse can respond with a new message later.
5. Return `ok`.

Immediate response rules (private chat):
- Normalize text: trim; for `/command@BotName`, strip the `@BotName` suffix;
  compare reply-keyboard labels exactly after trim.
- `/menu`, `/start`, `☰ Menu`: send the main menu as today.
- Screen commands and keyboard labels map to cache keys:
  `/today` and `📅 Today` → `today`; `/tasks` and `✓ Tasks` → `tasks`;
  `/chats` and `💬 Chats` → `chats`; `/pending` and `🔐 Approvals` →
  `pending`; `/status` and `● Status` → `status`. If a non-expired cache row
  exists, send it immediately as a new message (text + stored reply markup)
  and record its `message_id` as `ack_message_id`; still queue the update so
  Muse refreshes the screen. If no cache, send the normal
  "⏳ Got it — working on it." card.
- Callback queries:
  - `menu:*`: answer `Working on it…`; if non-expired cache exists for the
    action, edit the message to that screen; otherwise edit to
    `⏳ Loading…`. Queue the update for background refresh.
  - `approve:*`, `deny:*`, or any other callback data: answer
    `Got it — working on it.`; do **not** edit or replace the message. Queue
    the update. (`ack_message_id` stays null.)
- All other messages (text, media, voice, etc.): typing action + generic
  "⏳ Got it — working on it." card; queue the update.

All updates from the owner (including group messages permitted by the skill,
`my_chat_member`, `message_reaction`) are queued exactly once; only private
chat updates receive the immediate responses above. Allowed updates list in
`/setup` stays as is.

### 7.4 `POST /claim`

Auth required. Body optional `{limit?: 1..100}` (default 25).

1. Reap expired leases: for `claimed` rows with `lease_expires_at <= now`,
   move to `dead` if `attempts >= MAX_ATTEMPTS`, else to `pending` with
   `next_attempt_at = now + backoff(attempts)`, `last_error` =
   `{code:"lease_expired", message:"Claim lease expired", retryable:true, at:now}`.
2. Atomically claim up to `limit` rows where
   `status='pending' AND attempts < MAX_ATTEMPTS AND (next_attempt_at IS NULL OR next_attempt_at <= now)`
   ordered by `update_id ASC`. A single conditional `UPDATE … RETURNING` (or
   equivalent atomic D1 statement) must ensure two concurrent `/claim` calls
   cannot receive the same row: set `status='claimed'`, `claim_token`, new
   `claimed_at`, `lease_expires_at`, `attempts = attempts + 1`, clear
   `next_attempt_at`.
3. Response:

```json
{
  "schema_version": 1,
  "claim_token": "…",
  "lease_expires_at": "2026-12-22T…Z",
  "items": [
    {
      "key": "u:123",
      "update_id": 123,
      "update": { "…": "raw Telegram update" },
      "ack_message_id": 456,
      "received_at": "…",
      "status": "claimed",
      "attempts": 1,
      "claimed_at": "…",
      "lease_expires_at": "…"
    }
  ]
}
```

If no rows: `claim_token: null`, `lease_expires_at: null`, `items: []`.
All items in one call share the batch `claim_token`.

### 7.5 `POST /ack`

Auth required. Body: `{keys: ["u:123", …], claim_token: "…"}` (1–100 unique
valid keys; `claim_token` required).

- One SQL UPDATE marks all rows matching `update_id IN (…)` and
  `status='claimed'` and `claim_token = ?` as `status='done'`,
  `acked_at=now`, `lease_expires_at=null`; `claim_token` stays stored.
- If any requested key is not now `done` with that same token, return `409`
  `invalid_claim` with the offending keys in `error.keys`; rows already `done`
  with the same token count as success (retry-safe).
- Never loop per key. Response includes `acknowledged` and `already_done`
  arrays (or empty) and `ok:true`.

### 7.6 `POST /fail`

Auth required. Body: `{keys, claim_token, error: {code, message, retryable?}}`.
Same token validation as `/ack`.

- Matching claimed rows: if `attempts >= MAX_ATTEMPTS` → `dead` (`dead_at`,
  `last_error` normalized with `at`); else → `pending` with
  `next_attempt_at = now + backoff(attempts)`, `lease_expires_at=null`, and
  `last_error`.
- `claim_token` is retained on `dead` rows and cleared on returned `pending`
  rows. Response lists `retried` and `dead` keys. Invalid/missing token → 409.

### 7.7 `GET /queue` (diagnostics)

Auth required; read-only debug endpoint retained for compatibility. Returns
non-done items (unless `?include_done=1`) with the old `key`, `update`,
`ack_message_id`, `received_at` fields plus new metadata (`schema_version`,
`status`, `attempts`, timestamps). The scheduled job no longer uses it; it is
documented as diagnostics only.

### 7.8 `GET /status`

Auth required. Returns `schema_version`, `now`, and summaries (no message
payload text):

- `queue`: counts by status (pending, claimed, dead, retained done), oldest
  pending age in seconds, due-retry count, stale-notified count, and up to 10
  most recent dead items (key, dead_at, last_error, attempts).
- `outbound`: counts by status (pending, dead, retained delivered), and up to
  10 recent dead items (idempotency_key, dead_at, error, attempts).
- `cache`: key count, expired count.
- `wake`: key_registered boolean and last `wake_at` if Phase 2 columns exist.

### 7.9 Cache endpoint

`POST /cache` body `{key, text, reply_markup?, ttl_seconds?}`; key regex
`^[a-z0-9_-]{1,40}$`; text string; reply_markup optional; ttl optional integer
60–604800 (default 86400). Upserts `{text, reply_markup, updated_at,
expires_at}`. Response `{schema_version, ok:true, expires_at}`.

### 7.10 Outbound endpoints

`POST /outbound` (auth required):

- Required: `idempotency_key` (non-empty string ≤ 200 chars), `type`.
- `type: "text"`: requires `text` (string, ≤ 4096 chars); optional `chat_id`
  (defaults to `OWNER_ID`), `parse_mode` (default `HTML`), `reply_markup`
  (JSON object), `reply_to_message_id`, `correlation_id`.
- `type: "edit"`: requires `message_id` and `text`; optional `chat_id`
  (defaults to `OWNER_ID`), `parse_mode`, `reply_markup`, `correlation_id`.
- Media types: `400` error code `media_via_connector`.
- Duplicate idempotency key: return the existing row with `duplicate:true`
  without sending again.
- New item: insert `pending`, then immediately attempt delivery under a lease:
  - `text` → Telegram `sendMessage`; `edit` → `editMessageText`.
  - success → `status='delivered'`, `telegram_message_id` (when returned),
    `delivered_at`, `updated_at`.
  - failure → store structured `error` with `at`; transient errors (network,
    HTTP 429, 5xx) schedule `next_attempt_at = now + backoff(attempts)` and
    remain `pending`; permanent errors (other 4xx) → `dead`.

Response: `{schema_version:1, ok:true, duplicate:boolean, item:{id,
idempotency_key, correlation_id, type, status, attempts, error,
telegram_message_id, created_at, delivered_at, dead_at}}`.

`GET /outbound?idempotency_key=…` (auth required): returns the item or 404.

Delivery semantics are at-least-once: a Worker crash after Telegram accepted
a message but before D1 recorded delivery can cause a retry duplicate. Note
this in docs. Idempotency key prevents duplicates for repeated requests.

## 8. Cron maintenance (`scheduled()` handler)

Cloudflare Cron Trigger `* * * * *` (every minute), configured in the
dashboard and documented in SETUP.md. `scheduled()` runs, in order:

1. `ensureSchema`.
2. Reap expired queue leases (same logic as `/claim` step 1) and expired
   outbound delivery leases.
3. Deliver due outbound items (`status='pending' AND next_attempt_at <= now`
   or lease expired), limit ~20 per run, using the same claim-lease/send/mark
   logic; mark `dead` at `OUTBOUND_MAX_ATTEMPTS`.
4. Stale acknowledgement card update: for `queue` rows with
   `status IN ('pending','claimed')`, `ack_message_id IS NOT NULL`,
   `received_at <= now - STALE_AFTER_SECONDS`, `stale_notified_at IS NULL`:
   call `editMessageText` on the ack card once with a short "still working"
   notice; set `stale_notified_at` after the attempt (do not spam on edits of
   vanished messages).
5. Dead card update: for `dead` rows with `ack_message_id IS NOT NULL` and
   `dead_notified_at IS NULL`: edit the card once to a short failure notice
   (no secrets); set `dead_notified_at` after the attempt.
6. Retention purge:
   - queue `done` where `acked_at <= now - RETENTION_DAYS`;
   - queue `dead` where `dead_at <= now - DEAD_RETENTION_DAYS`;
   - outbound `delivered` older than `RETENTION_DAYS`; `dead` older than
     `DEAD_RETENTION_DAYS`;
   - cache rows with `expires_at <= now`.

Keep total D1 statements well under the 50-subrequest free-plan limit.
Sweeper works even when Muse is down.

## 9. Media via Telegram connector

Option 1 requires connector upload/download to be reliable first:

1. Add Python unit tests for `telegram_bot.py` upload/download with a mocked
   HTTP layer: multipart field construction, MIME detection, filename
   quoting/escaping, large payload (~49 MiB generated temp file) integrity,
   download path-traversal rejection and URL-segment handling, error parsing.
2. Fix any bugs the tests expose (e.g. unsafe filename quoting, URL encoding,
   error output), keeping the credential surrogate unquoted in the path.
3. Run a live verification against the real bot when credentials are
   available: upload a document near the Bot API 50 MB limit, confirm
   `ok:true`/message id; download a returned `file_id` and verify bytes;
   record the test date and observed limits. Note Telegram's Bot API has a
   separate lower limit for `getFile` downloads; document the observed cap
   rather than promising 50 MB downloads.
4. Update `connectors/custom.telegram-bot/CONNECTOR.md`: remove "untested",
   record verification results and limits. Media remains sent through the
   connector; text/edit/reminders use the Worker outbound queue.

## 10. Helper, skill, and template changes

### 10.1 `connectors/custom.telegram-relay/bin/relay.py`

Add subcommands (keep custom User-Agent, no redirects, bearer surrogate):
- `claim [--limit N]` → `POST /claim`.
- `ack --token TOKEN <keys...>` → `POST /ack` (requires claim token).
- `fail --token TOKEN --error '<json>' <keys...>` → `POST /fail`.
- `status` → `GET /status`.
- `cache KEY --text ... [--reply-markup ...] [--ttl-seconds N]`.
- `outbound text --idempotency-key KEY --text TEXT [--reply-markup J]
  [--reply-to-message-id N] [--chat-id ID]`.
- `outbound edit --idempotency-key KEY --message-id N --text TEXT
  [--reply-markup J] [--chat-id ID]`.
- `outbound-status KEY` → `GET /outbound?idempotency_key=…`.
- `wake-key --hash-file PATH` (Phase 2) → computes SHA-256 and calls
  `POST /wake-key`; plus `wake-key-clear` → `DELETE /wake-key`.
- Keep `queue`, `setup`, `teardown`.

### 10.2 `state.json` and handled IDs

Add `handled_update_ids: []` to `templates/state.json` (existing installs
start with an empty list). Keep `last_handled_update_id` for display but stop
using "skip all IDs ≤ last_handled_update_id".

Skill/scheduled-job rule: after handling or deliberately skipping an update,
append its `update_id` to `handled_update_ids` (dedupe, keep the most recent
200), save `state.json` atomically, then ack. On claim, an item whose
`update_id` is already in `handled_update_ids` is ack'd without repeating side
effects (covers an ack that failed after the work was done). Never skip an
unseen lower ID just because a higher ID was handled.

### 10.3 Skill and scheduled job

Update `skill/telegram_bot_control/SKILL.md` and
`templates/scheduled-job.md`:

- Fast path: read `state.json`, `relay.py claim`; if no items and no new
  pending approval notices, finish silently at once.
- Process claimed items in `update_id` order with the returned `claim_token`;
  edit the ack card through outbound `edit` (idempotency keys scoped to the
  update id, e.g. progress vs final) and send proactive text/reminders through
  outbound `text`; media still via Telegram connector upload. Ack with token
  after state is recorded; on a per-item failure call `fail --token` with a
  structured error. Do not ack before recording outcome. If relay calls fail,
  report in the final chat report; never silently fall back to getUpdates.
- Scheduled job cadence: default every **1 minute** (no-hook branch). In the
  Phase 2 hook branch, schedule the same job every **15 minutes** as a
  backstop and approval-card notice check, documenting that approval notices
  may then arrive up to 15 minutes later; the hook wakes workers in between.
- History rotation: keep reading the last 50 entries of `history.jsonl`; when
  the file exceeds 1,000 lines, atomically rewrite it to the most recent 200
  entries.
- Downloads cleanup: delete files under `~/workspace/telegram-bot/downloads/`
  older than 7 days and temporary files after the request completes.
- Update status command description to mention queue health/dead items from
  relay `/status` when useful; keep all existing UX, approval, chat-management,
  and security rules.
- Update `PROMPT_FOR_YOUR_MUSE.md`, `SETUP.md`, `README.md` to match: cron
  trigger creation, new helper commands, migration note, outbound usage,
  updated scheduled job, and optional hook setup.

## 11. Phase 2 — conditional wake hook

Gate: Phase 0 spike (below). If go, implement and enable; if no-go, keep the
one-minute job and do not register a wake key (endpoints may remain off/
undocumented or not ship; prefer shipping only on go).

### 11.1 Phase 0 spike protocol (throwaway, user-run)

1. Register a throwaway hook with Muse's `hooks.add`; confirm how the script
   is invoked and how it returns `silent` vs `wake`.
2. Confirm the script runs without connector credentials but can read a
   private file (e.g. `~/workspace/telegram-bot/wake.key`, mode 600).
3. Confirm returning `wake` starts a Muse worker that can use both connectors
   (`custom.telegram-bot`, `custom.telegram-relay`), the skill, and workspace
   files.
4. Measure latency across several messages: message arrival → hook tick →
   agent start → Telegram reply. Known risk: hook-woken workers have been
   reported taking 3–4 minutes, which would be worse than the one-minute job.
5. Decision: go if the hook reliably wakes and latency is acceptable
   (< ~60 s, ideally ~5–10 s) or saving agent runs is worth more than speed
   (5 s polling = 17,280 requests/day, 17.28% of the free 100k/day quota,
   before other traffic). Otherwise no-go: keep the 1-minute job, skip Phase 2.
6. Record the outcome in `docs/ARCHITECTURE.md` (and the hook script/template
   shape may be adjusted to the real hook contract found here).

### 11.2 Endpoints and key handling

- `POST /wake-key` (auth `RELAY_API_KEY`, body `{hash}`: 64 lowercase hex
  SHA-256) stores `settings.wake_key_hash` and `wake_key_updated_at`; returns
  `{ok:true}`. `DELETE /wake-key` clears both (revocation/rotation).
- Key generation is done by Muse: generate ≥ 32 random bytes, write to
  `~/workspace/telegram-bot/wake.key` with owner-only permissions
  (e.g. `chmod 600`), compute SHA-256, register only the hash via
  `relay.py wake-key --hash-file …`. The raw key never goes to the Worker,
  repo, logs, or chat.
- `POST /wake-check` with header `X-Muse-Wake-Key: <raw key>`:
  - If no hash stored → 403. Hash presented key with SHA-256; constant-time
    compare; mismatch → 403.
  - Atomically select/update up to 100 `pending` items that are due
    (`next_attempt_at IS NULL OR next_attempt_at <= now`) and not woken
    recently (`wake_at IS NULL OR wake_at <= now - WAKE_RETRY_SECONDS`), set
    `wake_at = now`; return `{schema_version:1, wake: true}` if any row was
    updated, else `{schema_version:1, wake: false}`.
  - Never returns message content, counts, or any other data.
  - "Yes once per message and retries only after ~10 minutes" is implemented
    by the `wake_at` window; items in backoff or already claimed do not wake.
- Hook script template (e.g. `templates/muse-queue-wake.sh`): every 5 seconds
  reads host + `wake.key` from the private workspace, calls `/wake-check` via
  curl (or a minimal Python one-liner if curl is unavailable—decide in
  Phase 0), and returns the hook's `wake` signal when `wake:true`, otherwise
  `silent`. No secrets hard-coded. Final I/O contract follows the Phase 0
  findings.
- Scheduled job in hook branch runs every 15 minutes as backstop and approval
  notice check (tradeoff documented as above).

### 11.3 Security documentation

Add a "Wake key exception" section to `SECURITY.md`: the hook is the one
component that runs without connector credentials and therefore gets a
separate low-privilege key; only its SHA-256 hash is stored in D1; it can only
ask "is there work?" and cannot read/ack/claim messages; the raw key lives in
a mode-600 workspace file; compromise response is rotation via `/wake-key`
(or `DELETE /wake-key` + replace file). Update the threat scope list for the
new endpoints/claim tokens.

## 12. Observability and latency budget

Timestamps stored: `received_at`, `claimed_at`, `acked_at`, `dead_at`,
`stale_notified_at`, `wake_at`; outbound `created_at`, `claimed_at`,
`delivered_at`, `dead_at`; cache `expires_at`.

README gets an honest latency budget table:

| Stage | Typical | Notes |
| --- | --- | --- |
| Webhook → immediate ack / cached screen | < 1 s | Worker inline |
| Message → Muse pickup (no hook) | 0–60 s | one-minute scheduled run |
| Message → Muse pickup (hook branch) | measured in Phase 0; 5 s poll + Muse wake time | risk: reported 3–4 min wake delay |
| Agent thinking/tools | variable | the real bottleneck |
| Outbound text/edit delivery | < 1 s typical; retries on transient failure | Worker sends; cron retries |
| Stale card notice | ~10 min | sweeper, once per item |

`/status` is the operational view; `/health` stays minimal.

## 13. Tests and CI

- Add minimal `package.json` (`private: true`, `type: module`, test script) if
  needed for ESM imports/no dependencies.
- Worker behavioral tests (`node:test`) with an in-memory SQLite-backed D1
  shim (Node 22 `node:sqlite`, or equivalent fake with the same D1 API) and a
  mocked `fetch`/Telegram recorder. Cover:
  - migration from legacy schema with existing rows, fresh install, idempotent
    re-run;
  - unauthorized sender/callback; duplicate update only acks/queues once;
  - callback `approve:`/`deny:` never overwritten; `menu:` cached screen;
    typed `/today`/labels serve cache and still queue;
  - claim atomicity (two claims never return same item), lease expiry →
    retry/backoff → dead, max attempts, limit/order;
  - ack token validation, idempotent ack retry, single-update query behavior,
    fail/backoff/dead;
  - cron stale-card edit once, dead-card edit once, retention purge, outbound
    retry and dead-letter;
  - outbound idempotency duplicate (no second Telegram call), edit type, media
    rejected with `media_via_connector`;
  - cache expiry/TTL;
  - status counts/dead items, auth on every endpoint;
  - schema_version in responses;
  - Phase 2 (when shipped): wake-key register/rotate/clear auth, wrong/missing
    key, wake true once then false, retry after `WAKE_RETRY_SECONDS`, backoff/
    claimed items not waking.
- Python helper tests (`unittest`) with stubbed credential module/HTTP layer
  for `telegram_bot.py` multipart upload (including near-50 MB generated
  payload), download safety, and `relay.py` subcommand/request shapes.
- CI workflows: run Node worker tests, Python unit tests, existing syntax/
  JSON/YAML/secret scans. Keep tests offline (no real Telegram/Worker calls).

## 14. Documentation deliverables

- `docs/ARCHITECTURE.md` — components, diagrams, queue state machine, API
  contracts, schema, cron/sweeper, retention, security model, latency budget,
  Phase 0 decision record reference.
- `docs/adr/0001-keep-cloudflare-relay-and-upgrade-queue.md` — short decision
  record: keep Worker backbone; D1 lease claims; outbound media option 1;
  conditional wake hook; file-queue transport deferred.
- `docs/ALTERNATIVES.md` — credit the file-queue document for the no-cloud /
  always-on-machine case and P2 one-product-two-transports idea; record R2
  revisit triggers from the locked media decision.
- Updates to `README.md`, `SETUP.md`, `SECURITY.md`,
  `PROMPT_FOR_YOUR_MUSE.md`, both `CONNECTOR.md` files, `SKILL.md`,
  `templates/state.json`, `templates/scheduled-job.md`, and (on go) the hook
  script template.

## 15. Order of work

1. **Phase 0 (parallel, user-run):** Muse hook spike and go/no-go decision.
2. **Phase 1a:** connector upload/download tests + fixes, including large-file
   case; live verification and CONNECTOR.md update.
3. **Phase 1b:** Worker schema migration + `/telegram` bug fixes + claim/ack/
   fail endpoints + outbound endpoints + status/cache TTL + cron maintenance.
4. **Phase 1c:** `relay.py` helper commands; skill/templates/state updates;
   docs (ARCHITECTURE, ADR, ALTERNATIVES, README, SETUP, PROMPT, SECURITY).
5. **Phase 1d:** worker + Python tests and CI wiring; full verification and
   free-plan query/subrequest audit.
6. **Phase 2 (only if Phase 0 says go):** wake-key endpoints, `/wake-check`,
   hook script template, 15-minute backstop schedule variant, SECURITY wake
   exception, tests. If no-go, record the decision and skip Phase 2.
7. **Phase 3 (deferred, docs only):** file-queue transport and R2 media queue
   remain documented future options.

## 16. What's left to the builder

- SQL details that fit D1's dialect (confirm `RETURNING` support; equivalent
  atomic batch if needed), exact index choices, and test shim design.
- Exact wording of ack/stale/dead Telegram notices and `/status` formatting.
- Phase 0-dependent pieces: final hook registration/invocation contract, hook
  script details, and whether Phase 2 ships; schedule job variant selection.
- Live Telegram verification runs require real bot credentials (done by the
  user/Muse after implementation); automated tests stay mocked.
- Dashboard steps/wording for Cron Triggers in SETUP.md.
