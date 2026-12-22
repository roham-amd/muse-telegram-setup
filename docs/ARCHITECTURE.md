# Architecture — Telegram relay and queue (v1.1)

This document describes how the `muse-telegram-setup` relay works in v1.1: the
Cloudflare Worker and D1 schema, queue and outbound lifecycles, pause behavior,
cron maintenance, HTTP contracts, security model, and latency expectations.

- Design spec: [`docs/superpowers/specs/2026-12-22-queue-reliability-design.md`](superpowers/specs/2026-12-22-queue-reliability-design.md)
- Decision record: [`docs/adr/0001-keep-cloudflare-relay-and-upgrade-queue.md`](adr/0001-keep-cloudflare-relay-and-upgrade-queue.md)
- Alternatives and future options: [`docs/ALTERNATIVES.md`](ALTERNATIVES.md)
- Security policy: [`SECURITY.md`](../SECURITY.md)

## 1. Components

| Component | Path | Responsibility |
| --- | --- | --- |
| Cloudflare Worker | [`relay/worker.js`](../relay/worker.js) | Single paste-deployable ES module with no imports. Verifies the Telegram webhook, enforces the owner lock, performs instant acknowledgements and cached-screen responses, owns the pause flag, serves queue/outbound/status APIs, delivers outbound text/edit messages to Telegram, and runs cron maintenance. |
| D1 database (`DB`) | Created in the Cloudflare dashboard | Stores `settings`, `queue`, `outbound`, and `cache`. |
| Telegram Bot API | `api.telegram.org` | Delivers webhook updates to the Worker and receives messages/edits and `setWebhook`/`deleteWebhook` calls from the Worker. |
| Relay connector helper | [`connectors/custom.telegram-relay/bin/relay.py`](../connectors/custom.telegram-relay/bin/relay.py) | Calls the Worker with the stored relay credential (`Authorization: Bearer`). Subcommands: `claim`, `ack`, `fail`, `status`, `cache`, `outbound text`, `outbound edit`, `outbound-status`, `wake-key`, `wake-key-clear`, `queue`, `setup`, `teardown`. |
| Telegram bot connector helper | [`connectors/custom.telegram-bot/bin/telegram_bot.py`](../connectors/custom.telegram-bot/bin/telegram_bot.py) | Calls arbitrary Bot API methods, uploads files, and downloads files. Media (photos, documents, voice, audio, video) stays on this connector in v1.1. |
| Muse skill | [`skill/telegram_bot_control/SKILL.md`](../skill/telegram_bot_control/SKILL.md) | Operating rules: owner lock, claim/ack/fail, outbound usage, pause mirroring, confirmations, cache, chat and group management. |
| Scheduled job | [`templates/scheduled-job.md`](../templates/scheduled-job.md) | Muse's relay-mode job body that calls `claim`, handles updates, edits cards through outbound, and acks with the claim token. Runs every minute by default, or every 15 minutes as an opt-in hook-mode backstop. |
| Wake hook template (opt-in) | [`templates/muse-queue-wake.sh`](../templates/muse-queue-wake.sh) | Optional Phase 2 Muse hook script: polls `POST /wake-check` every 5 seconds, applies local burst damping, and emits the runtime `wake` or `silent` signal. Off by default. |
| Tests | [`tests/`](../tests/) | Offline Node (`node:test` with an in-memory SQLite D1 shim) and Python (`unittest`) behavioral tests. No npm dependencies. |

The Worker cannot call into Muse. By default Muse pulls work by running its
one-minute scheduled job and calling `POST /claim`. In the optional opt-in
Phase 2 hook mode, a 5-second Muse hook script asks `POST /wake-check` whether
due work exists and wakes a Muse worker to run the same job body on demand,
while the scheduled job runs every 15 minutes as a backstop (section 12).

## 2. Flows

### 2.1 Inbound update, claim, and outbound reply

```mermaid
sequenceDiagram
    participant TG as Telegram
    participant W as Cloudflare Worker
    participant D as D1 (settings, queue, outbound, cache)
    participant M as Muse (1-min scheduled job)

    TG->>W: POST /telegram (X-Telegram-Bot-Api-Secret-Token)
    W->>W: Verify secret + owner check
    W->>D: ensureSchema()
    W->>D: INSERT OR IGNORE queue (update_id, payload, status='pending', sender_id, chat_type, command)
    alt duplicate update_id
        W-->>TG: 200 ok (no second ack)
    else new owner update
        W->>D: Read pause state; toggle flag on private /pause or /resume
        W->>TG: Immediate ack / cached screen / pause notice (or hold silently)
        W->>D: UPDATE queue SET ack_message_id
        W-->>TG: 200 ok
    end

    M->>W: relay.py claim (POST /claim, Bearer)
    W->>D: Reap expired leases, paused SQL filter, atomic UPDATE ... RETURNING
    W-->>M: claim_token, lease_expires_at, items
    M->>D: (Muse state/history) record handling
    M->>W: relay.py outbound edit / outbound text (idempotency_key)
    W->>D: Insert outbound item (+ supersede older pending edits on same card)
    W->>TG: editMessageText / sendMessage
    W->>D: Mark delivered / retry / dead / uncertain
    W-->>M: outbound item status
    M->>W: relay.py ack --token <claim_token> u:<id>
    W->>D: Fenced UPDATE status='done' WHERE status='claimed' AND claim_token=?
    W-->>M: Per-key results (HTTP 200)

    Note over W,D: Every minute scheduled() reaps leases, delivers due outbound,<br/>enqueues stale/dead card notices, and purges retained rows.
```

### 2.2 Outbound delivery

```mermaid
flowchart TD
    A[POST /outbound] --> B{Valid body?}
    B -- no --> E400[400 apiError, e.g. media_via_connector]
    B -- yes --> C{Duplicate idempotency_key?}
    C -- yes --> D[Return existing item, duplicate:true, no send]
    C -- no --> F[Insert pending item; edit also marks older pending same-card edits superseded]
    F --> G[Attempt delivery under a 300 s lease]
    G --> H{Telegram result}
    H -- 2xx ok --> S[delivered / outcome=delivered]
    H -- edit 400 'message is not modified' --> AA[delivered / outcome=already_applied]
    H -- 429 --> R[Retry with retry_after or backoff+jitter until cap]
    H -- permanent 4xx --> DEAD[dead + dead_at]
    H -- other 4xx/5xx --> R
    H -- network/timeout, text --> U[uncertain + ambiguous_send]
    H -- network/timeout, edit --> R
    R -- attempts >= OUTBOUND_MAX_ATTEMPTS --> DEAD
```

## 3. Queue lifecycle

### 3.1 State machine

```mermaid
stateDiagram-v2
    [*] --> pending: webhook insert (attempts=0)
    pending --> claimed: POST /claim (attempts += 1, claim_token, lease)
    claimed --> done: POST /ack with matching token
    claimed --> pending: POST /fail retryable, or lease expiry with attempts < cap
    claimed --> dead: POST /fail permanent code or attempts >= MAX_ATTEMPTS, or lease expiry at cap
    done --> [*]: retention purge (RETENTION_DAYS)
    dead --> [*]: retention purge (DEAD_RETENTION_DAYS)
```

- Status values are `pending`, `claimed`, `done`, and `dead`. `done` and `dead`
  are terminal; rows are retained briefly and purged by cron retention.
- `ack_message_id` is the Telegram message optionally sent by the Worker on the
  webhook. Holding updates while paused leaves it `null`, so later replies start
  a new message.
- `sender_id`, `chat_type`, and normalized `command` are stored at insert time so
  the paused claim filter runs in SQL, before claiming.

### 3.2 Claiming and lease fencing

- `POST /claim` first reads the pause flag. If that D1 read fails, the Worker
  responds `503` (`pause_state_unavailable`) and claims nothing (fail closed).
- Expired leases are reaped before claiming: a `claimed` row whose
  `lease_expires_at <= now` becomes `dead` if `attempts >= MAX_ATTEMPTS` or its
  stored error code is permanent; otherwise it returns to `pending` with
  `next_attempt_at = now + backoff(attempts)`, `last_error` set to
  `{code:"lease_expired", message:"Claim lease expired", retryable:true, at}`,
  and its old claim token cleared. Dead rows keep the token and prior error fields
  for diagnostics, with `retryable` normalized to `false` when dead-lettered by
  the attempt cap or a permanent code.
- Claims use one atomic conditional `UPDATE ... RETURNING` over a subquery
  ordered by `update_id ASC`, limited by the request (`limit` 1–100, default 25).
  The update sets `status='claimed'`, a fresh per-call `claim_token`,
  `claimed_at`, `lease_expires_at = now + CLAIM_LEASE_SECONDS`, increments
  `attempts`, and clears `next_attempt_at`. Two concurrent claims cannot receive
  the same row.
- Every item in one claim response shares one `claim_token`. If nothing was
  claimed, the response has `claim_token: null`, `lease_expires_at: null`,
  and `items: []`.
- While paused, the claim subquery adds
  `sender_id = OWNER_ID AND chat_type = 'private' AND command IN ('resume','status')`.
  All other rows stay `pending` without consuming an attempt, so control
  commands can never be buried behind a backlog.

### 3.3 Ack and fail

`POST /ack` and `POST /fail` accept 1–100 unique keys (`u:<update_id>` or a
numeric string) and a required `claim_token`. They mutate rows only where
`status = 'claimed'` and `claim_token = ?`, so a stale run can never ack or fail
a row reclaimed by another token.

Both endpoints return HTTP `200` with authoritative per-key results even for
partial success; malformed bodies return `400` error envelopes, missing/wrong
auth returns `403`. Top-level summaries:

- `/ack`: `acknowledged`, `already_done`, `rejected`, and `results`. A row
  already `done` with the same token is `already_done` (safe retry). Mutation
  sets `status='done'`, `acked_at`, clears `lease_expires_at`, and keeps the
  claim token; a single SQL statement handles the batch (using `json_each`) and
  a single follow-up `SELECT` classifies the rest.
- `/fail`: `retried`, `dead`, `rejected`, and `results`. Permanent codes are
  exactly `invalid_payload`, `chat_not_found`, and `bot_blocked` (decided by
  code allowlist, not the caller's `retryable` flag) → `dead` with `dead_at`.
  Otherwise if `attempts >= MAX_ATTEMPTS` → `dead`; else → `pending` with
  `next_attempt_at = now + retry_after` when a valid `retry_after` is supplied,
  or `now + backoff(attempts)` with jitter. Retries clear `claim_token`;
  retried results include `attempts` and `next_attempt_at`. Stored error is
  `{code, message, retryable, at}`; rows dead-lettered by a permanent code or
  the attempt cap store `retryable:false`, while retryable pending rows store
  `retryable:true`.

Rejection reasons are `invalid_key` (malformed or duplicated in the batch),
`not_found`, `wrong_lease` (missing or different token), and
`invalid_transition` (status not claimable for that operation, e.g. `pending`,
`dead`, or for `/fail` a `done` row).

Backoff is `min(3600, 30 * 2^(attempts-1))` seconds with a 0.5–1.5× random
multiplier, capped at 3600 seconds.

## 4. Outbound queue

### 4.1 Statuses and supersede rules

| Status | Meaning |
| --- | --- |
| `pending` | Queued or retrying; due when `next_attempt_at` is null or past and no delivery lease is held. |
| `delivered` | Telegram accepted the send/edit. `outcome` is `delivered`, or `already_applied` for the narrow edit case. |
| `dead` | Permanent or capped failure; `dead_at` set, structured `error` stored. |
| `superseded` | An older pending edit on the same card was replaced by a newer edit. Terminal. |
| `uncertain` | A `text` send hit a network/timeout ambiguity and was not retried automatically; `error.code = ambiguous_send`. Surfaced in `/status` and `GET /outbound`. |

- Callers may create only `type: "text"` and `type: "edit"` in v1.1. Media
  types return `400` with error code `media_via_connector`; media is sent via
  the Telegram bot connector. The schema already carries media columns
  (`payload_ref`, `sha256`, `size`, `mime`, `caption`) so R2 delivery could be
  added later without a migration.
- Every edit derives `supersede_key = card:<chat_id>:<message_id>` (callers
  cannot override it). Inserting a new item with a `supersede_key` marks older
  `pending` items with the same key `superseded` in the same D1 batch. If the
  insert lost an idempotency-key race, it supersedes nothing and returns the
  existing item with `duplicate: true`.
- A new item is inserted `pending` with `origin='api'` and is immediately
  attempted under a 300-second delivery lease (`claim_token`, `claimed_at`,
  `lease_expires_at`, `attempts += 1`). Cron retries due items and reaps expired
  outbound leases.
- Duplicate `idempotency_key` returns the existing item with `duplicate: true`
  and does not send again.

### 4.2 Delivery classification

| Telegram result | Outbound outcome |
| --- | --- |
| HTTP 2xx and `ok !== false` | `delivered` / `outcome='delivered'`; stores `telegram_message_id` when returned. |
| `edit` HTTP 400 whose description contains `message is not modified` | `delivered` / `outcome='already_applied'`; no retry counted. Other 400s are not swallowed by this rule. |
| HTTP 429 | Retryable (`rate_limited`); uses Telegram `parameters.retry_after` when numeric and ≥ 0, otherwise backoff + jitter. |
| HTTP 4xx mapped to a permanent code (`chat not found` → `chat_not_found`; bot blocked/kicked → `bot_blocked`; invalid payload patterns → `invalid_payload`) | `dead` immediately with `dead_at`. |
| Other HTTP 4xx | Retryable (`telegram_client_error`) with backoff until the attempt cap, then `dead`. |
| HTTP 5xx or unexpected status | Retryable (`telegram_server_error` / `telegram_http_error`) with backoff until `OUTBOUND_MAX_ATTEMPTS`, then `dead`. |
| Network error / timeout / broken response body, `type: "text"` | `uncertain` (`ambiguous_send`, `retryable:false`); not auto-retried because Telegram may already have delivered it. |
| Network error / timeout, `type: "edit"` | Safe to retry (`network_error`); backoff until the attempt cap, then `dead`. |

Expired delivery leases follow the same ambiguity rule: a leased `text` becomes
`uncertain` (`ambiguous_send`); a leased `edit` returns to `pending` with
backoff/jitter, or `dead` at the attempt cap (`lease_expired`, with
`retryable:false` stored). Outbound rows dead-lettered by a permanent Telegram
classification or the attempt cap normalize `error.retryable` to `false`; rows
waiting to retry keep `retryable:true`.

Limitations: text sends are at-least-once for definitive Telegram errors, and a
Worker crash after Telegram accepted a message but before D1 recorded delivery
can still cause a retry duplicate. Idempotency keys prevent duplicates for
repeated API requests. After an `uncertain` text, an explicit new send needs a
new idempotency key chosen by Muse or the user.

### 4.3 Sweeper notices and supersede race rules

Cron makes no direct Telegram calls for card updates outside the outbound
queue: it enqueues `origin='sweeper'` edit items through the outbound queue, and
the same outbound delivery path (run inline by `POST /outbound` or by cron for
due items) delivers them to Telegram:

- Stale notice: text "⏳ Still working on this — Muse hasn't finished yet. I'll
  update this card when it does." Idempotency key
  `sweep:stale:<chat_id>:<ack_message_id>`.
- Dead notice: text "⚠️ I couldn't complete this request. Check /status or try
  again." Idempotency key `sweep:dead:<update_id>`.

Both use the card's `supersede_key = card:<chat_id>:<message_id>`. The
conditional insert only succeeds when no `origin='api'` edit with status
`pending` or `delivered` exists for that card. Enqueueing also marks older
pending `origin='sweeper'` edits on the same card `superseded`.

| Existing API edit on the card | Sweeper result |
| --- | --- |
| `delivered` | Skip; mark the queue row notified (`stale_notified_at` / `dead_notified_at`). |
| `pending` (queued or retrying) | Defer; leave `stale_notified_at` / `dead_notified_at` null so the next cron run re-checks. |
| None, or all API edits `dead` / `superseded` / `uncertain` | Enqueue the sweeper edit, mark notified. If it later dead-letters, the dead notice still applies. |
| A later API edit arrives while a sweeper edit is pending | The API edit supersedes the pending sweeper edit, so a final result is never overwritten. |

## 5. Pause and resume lifecycle

The Worker-owned flag `settings.paused` is the single source of truth. The
skill never flips it; it records claimed `/pause` and `/resume` updates and
mirrors `paused` / `paused_since` from `/status`.

```mermaid
stateDiagram-v2
    [*] --> running
    running --> paused: owner private /pause webhook<br/>paused=1, paused_since=now, paused_notice_sent=0<br/>confirmation sent, command queued
    paused --> paused: other owner updates held, no ack/cache/menu<br/>first held update sends one notice per episode
    paused --> paused: /status and /resume still claimable (owner private)
    paused --> running: owner private /resume webhook<br/>paused=0, resumed_at=now, confirmation sent, command claimable
```

- On the owner's private `/pause` (also `/pause@BotName`), the webhook sets
  `paused='1'`, `paused_since=now`, `paused_notice_sent='0'`, sends one
  confirmation ("⏸ Paused — messages will be held until /resume."), records its
  message id as `ack_message_id`, and still queues the `/pause` update (held
  while paused). Repeated `/pause` while already paused is idempotent: no state
  reset, command queued/held.
- On the owner's private `/resume` while paused, the webhook sets `paused='0'`,
  `resumed_at=now`, sends "▶️ Resumed — working through queued messages.",
  records its message id, and queues the update, which is claimable immediately.
- While paused, other owner updates are still inserted and queued, but no "Got
  it" card is sent and no cached screen or menu is served. Callback queries are
  answered "Paused — queued" without editing the message. The first held owner
  update in an episode sends one "⏸ Paused — queued. Send /resume to continue."
  notice and sets `paused_notice_sent='1'` (one notice per episode, not per
  message); held items keep `ack_message_id` null. `/status` (including the
  `● Status` reply-keyboard label, which maps to command `status` at insert
  time) and `/resume` are the only claimable updates while paused.
- `/claim` returns `503` and claims nothing if reading the pause flag fails.
- Sweeper: stale notices are skipped entirely while paused. After a resume,
  the entire stale-notice sweep is skipped while `resumed_at` is newer than
  `now - STALE_AFTER_SECONDS`, so a held backlog is not immediately marked
  stale. Dead notices are unaffected by pause.
- `/status` reports `pause: {paused, paused_since, held}`, where `held` counts
  pending items excluded by the paused claim filter (0 when running).

## 6. Cron maintenance and subrequest budget

Add a Cloudflare Cron Trigger `* * * * *` (every minute) in the dashboard:
Workers → Settings → Triggers → Cron Triggers. The Worker's `scheduled()`
handler runs `runMaintenance(env)` in this order:

1. `ensureSchema` (idempotent migration).
2. Reap expired queue leases (see 3.2).
3. Reap expired outbound delivery leases (up to 50 per run).
4. Deliver due outbound items (`status='pending'`, due, unleased), capped at
   `MAINTENANCE_DELIVERY_LIMIT = 4`.
5. Unless paused, enqueue stale card notices for up to
   `MAINTENANCE_CANDIDATE_LIMIT = 4` candidates (rows in `pending`/`claimed`
   with a non-null `ack_message_id`, `stale_notified_at IS NULL`, and
   `received_at` at least `STALE_AFTER_SECONDS` old). Skipped globally while
   `resumed_at` is within the stale window.
6. Enqueue dead card notices for up to `MAINTENANCE_CANDIDATE_LIMIT = 4` `dead`
   rows with a non-null `ack_message_id` and `dead_notified_at IS NULL`.
7. Retention purge in one D1 batch: aged `queue` done/dead rows, aged `outbound`
   delivered/superseded/dead/uncertain rows, and expired `cache` rows.

Budget: the free plan allows 50 subrequests per Worker request and 100,000
Worker requests per day. The two maintenance caps above are fixed module
constants (4 deliveries, 4 stale candidates, 4 dead candidates; plus at most 50
outbound lease reaps), and the maintenance tests assert that a cron run at
capped backlog stays under 50 subrequests counted as D1 calls (a `batch()` call
counts once) plus Telegram fetches. Stale/dead notices are enqueued after due
deliveries in the same run, so a newly enqueued sweeper edit is delivered on a
later cron run (normally the next minute). The one-minute cron itself is 1,440
Worker invocations per day.

## 7. Data model and migration

All timestamps are ISO 8601 UTC strings. `/telegram` and every management
endpoint call `ensureSchema` before touching D1. Migration runs automatically on
the first request after deployment; no manual SQL is needed.

### 7.1 Tables

`settings`:

| Column | Type | Notes |
| --- | --- | --- |
| `key` | TEXT PRIMARY KEY | Setting name. |
| `value` | TEXT NOT NULL | Setting value (strings such as `"1"` / `"0"`). |
| `updated_at` | TEXT NOT NULL | Last update timestamp. |

Settings keys in use: `db_schema_version` (`"1"`), `queue_dead_at_v1` (`"1"`,
migration marker for already-v1 databases that predate `queue.dead_at`),
`paused` (`"1"`/`"0"`), `paused_since`, `paused_notice_sent` (`"1"`/`"0"`),
`resumed_at`, `wake_key_hash` (64 lowercase hex SHA-256 of the optional wake
key, written by `POST /wake-key` and cleared by `DELETE /wake-key`; absent until
hook mode registration), and `wake_key_updated_at` (same timestamp as the last
registration; `DELETE /wake-key` deletes both the hash and `wake_key_updated_at`
rows).

`queue`:

| Column | Type | Notes |
| --- | --- | --- |
| `update_id` | INTEGER PRIMARY KEY | Telegram update id; insert-first dedupe. |
| `payload` | TEXT NOT NULL | Raw update JSON. |
| `ack_message_id` | INTEGER | Telegram card sent by the Worker, if any. |
| `received_at` | TEXT NOT NULL | Webhook insert time. |
| `status` | TEXT NOT NULL DEFAULT `'pending'` | `pending` / `claimed` / `done` / `dead`. |
| `claim_token` | TEXT | Current/last claim token; retained on `done` and `dead`, cleared on returned `pending`. |
| `claimed_at` | TEXT | Last claim time. |
| `lease_expires_at` | TEXT | Claim lease expiry. |
| `attempts` | INTEGER NOT NULL DEFAULT 0 | Incremented on each claim. |
| `next_attempt_at` | TEXT | Earliest retry time for `pending`. |
| `last_error` | TEXT | JSON `{code, message, retryable, at}`; `retryable:false` once dead-lettered by a permanent code or attempt cap. |
| `acked_at` | TEXT | When acknowledged `done`. |
| `dead_at` | TEXT | When moved to `dead`. |
| `stale_notified_at` | TEXT | When the stale card notice was enqueued or skipped. |
| `dead_notified_at` | TEXT | When the dead card notice was enqueued or skipped. |
| `wake_at` | TEXT | Last `/wake-check` wake marker for this row; set when `/wake-check` marks due pending work, and suppresses re-waking the same row within `WAKE_RETRY_SECONDS`. Null until a wake key is registered and `/wake-check` runs. |
| `sender_id` | INTEGER | Sender id parsed at insert, used by the paused claim filter. |
| `chat_type` | TEXT | Chat type parsed at insert. |
| `command` | TEXT | Normalized lowercase command (trim, strip `@BotName`), `status` for the `● Status` reply-keyboard label, or null. |

`outbound`:

| Column | Type | Notes |
| --- | --- | --- |
| `id` | TEXT PRIMARY KEY | UUID. |
| `idempotency_key` | TEXT NOT NULL UNIQUE | Duplicate requests return the existing row. |
| `correlation_id` | TEXT | Optional caller-supplied correlation id. |
| `type` | TEXT NOT NULL | `text` or `edit` accepted in v1.1; media types are schema placeholders. |
| `chat_id` | TEXT | Defaults to `OWNER_ID` when omitted. |
| `text` | TEXT | Message or edit text (1–4096 chars). |
| `message_id` | INTEGER | Edit target. |
| `parse_mode` | TEXT DEFAULT `'HTML'` | Null disables parse mode. |
| `reply_markup` | TEXT | JSON string. |
| `reply_to_message_id` | INTEGER | Text replies only. |
| `payload_ref`, `sha256`, `size`, `mime`, `caption` | TEXT/INTEGER | Media-ready columns; unused in v1.1. |
| `status` | TEXT NOT NULL DEFAULT `'pending'` | `pending` / `delivered` / `dead` / `superseded` / `uncertain`. |
| `outcome` | TEXT | `delivered` or `already_applied` when delivered. |
| `origin` | TEXT NOT NULL DEFAULT `'api'` | `api` or `sweeper`. |
| `supersede_key` | TEXT | `card:<chat_id>:<message_id>` for edits. |
| `attempts` | INTEGER NOT NULL DEFAULT 0 | Delivery attempts. |
| `next_attempt_at` | TEXT | Scheduled retry time. |
| `claim_token`, `claimed_at`, `lease_expires_at` | TEXT | Delivery lease (300 s). |
| `error` | TEXT | Structured JSON error; `retryable:false` when dead-lettered by a permanent Telegram classification or attempt cap. |
| `telegram_message_id` | INTEGER | Returned message id when sent. |
| `created_at`, `updated_at`, `delivered_at`, `dead_at` | TEXT | Timestamps. |

`cache`:

| Column | Type | Notes |
| --- | --- | --- |
| `key` | TEXT PRIMARY KEY | `^[a-z0-9_-]{1,40}$`. |
| `value` | TEXT NOT NULL | JSON `{text, reply_markup}`. |
| `updated_at` | TEXT NOT NULL | Last write. |
| `expires_at` | TEXT | Written as `now + ttl_seconds` (default 86400, range 60–604800). Rows with null/expired `expires_at` are not served. |

Indexes:

```sql
CREATE INDEX IF NOT EXISTS idx_queue_claim ON queue(status, next_attempt_at, update_id);
CREATE INDEX IF NOT EXISTS idx_queue_lease ON queue(status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_outbound_due ON outbound(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_outbound_supersede ON outbound(supersede_key, status);
```

### 7.2 Migration behavior

- `ensureSchema` creates the `settings` table, then checks
  `db_schema_version` and the `queue_dead_at_v1` marker.
- Fresh databases get full `queue`, `outbound`, and `cache` schemas, indexes,
  and both markers set.
- Already-migrated v1 databases (`db_schema_version = "1"`) take a fast path:
  if `queue_dead_at_v1` is not `"1"`, it adds the missing `queue.dead_at`
  column and sets the marker, so databases created before that column existed
  upgrade in place on their first request.
- Legacy databases without a schema version have missing columns added via
  `PRAGMA table_info` + `ALTER TABLE ADD COLUMN` (duplicate-column errors from
  concurrent migrations are tolerated). Existing queue rows default to
  `status='pending'` and `attempts=0`. Existing cache rows have null
  `expires_at` and behave as expired until refreshed. Migration backfills
  `sender_id` and `chat_type` from `payload`; `command` is left null for legacy
  rows, so they do not match the paused control-command filter and stay held
  while paused.
- The migration is idempotent and safe if two requests race it.

## 8. HTTP endpoint and auth contracts

Auth model:

- `GET /health`: unauthenticated; minimal `{ok:true, service:"muse-telegram-relay", schema_version:1}`.
- `POST /telegram`: Telegram secret header
  `X-Telegram-Bot-Api-Secret-Token: <WEBHOOK_SECRET>`; mismatch returns `403`.
- Every other endpoint: `Authorization: Bearer <RELAY_API_KEY>`; missing or
  wrong returns `403` plain `forbidden`. Bearer comparison is constant-time and
  fails closed when `RELAY_API_KEY` is missing or empty (for example,
  `Authorization: Bearer undefined` is rejected). The one exception is
  `POST /wake-check`, which is authenticated only by the raw wake key in the
  `X-Muse-Wake-Key` header (no bearer token); its 403/503 errors are JSON
  `apiError` envelopes. A missing or empty wake-key header is rejected with JSON
  403 before `ensureSchema` or any D1 access.
- JSON API responses include `schema_version: 1` and ISO 8601 UTC timestamps.
  `/setup` and `/teardown` return Telegram's response fields unchanged and add
  `schema_version: 1`; if Telegram returns no object body, they return
  `{ok:false, schema_version:1}` safely. Error envelopes for management
  endpoints are `{schema_version:1, ok:false, error:{code, message}}` (the
  `/cache` 400 uses `{schema_version, ok:false, error:"invalid cache payload"}`).

| Method and path | Auth | Purpose |
| --- | --- | --- |
| `GET /health` | none | Minimal health check with `schema_version`. |
| `POST /telegram` | Telegram secret header | Webhook intake: owner lock, insert-first dedupe, instant ack/cache, pause toggle and notices. Non-owner private senders get "This is a private bot." and are never queued. |
| `POST /setup` | Bearer | Calls Telegram `setWebhook` to `${origin}/telegram` with the secret and allowed updates; returns Telegram's response fields with `schema_version:1` added (or `{ok:false, schema_version:1}` if Telegram returns no object body). |
| `POST /teardown` | Bearer | Calls Telegram `deleteWebhook`; returns Telegram's response fields with `schema_version:1` added (or `{ok:false, schema_version:1}` if Telegram returns no object body). |
| `GET /queue` | Bearer | Diagnostics only. Returns non-done items (all statuses with `?include_done=1`), ordered by `update_id`, limit 100, with `key`, `update`, `ack_message_id`, `received_at`, `status`, `attempts`, and timestamps/errors. Not used by the scheduled job. |
| `POST /claim` | Bearer | Lease pending items. Optional `{limit?: 1..100}` (default 25). Reaps expired leases; honors pause filter; returns `schema_version`, `claim_token`, `lease_expires_at`, `items`. `503 pause_state_unavailable` on pause-flag read failure. |
| `POST /ack` | Bearer | Body `{keys: [1..100], claim_token}`. Fenced transition to `done`; HTTP 200 per-key results (`acknowledged`, `already_done`, `rejected`, `results`). Malformed body → 400. |
| `POST /fail` | Bearer | Body `{keys, claim_token, error:{code, message, retryable?, retry_after?}}`. Fenced retry/dead decision; HTTP 200 per-key results (`retried`, `dead`, `rejected`, `results`). `retryable` must be boolean if present; permanent allowlist governs dead-lettering. Malformed body → 400. |
| `POST /cache` | Bearer | Body `{key, text, reply_markup?, ttl_seconds?}`; upserts cache with `expires_at = now + ttl_seconds`. Response `{schema_version, ok:true, expires_at}`; invalid payload → 400. |
| `POST /outbound` | Bearer | Body with `idempotency_key` (≤200 chars), `type` (`text`/`edit`), `text` (1–4096), optional `chat_id`, `parse_mode`, `reply_markup`, `reply_to_message_id`, `correlation_id`, `message_id` (required for edit). Inserts, supersedes older pending edits, attempts immediate delivery, returns `{schema_version, ok:true, duplicate, item}`. Media types → 400 `media_via_connector`. |
| `GET /outbound?idempotency_key=...` | Bearer | Returns `{schema_version, ok:true, item}` or 404 `not_found`; missing/too-long key → 400 `invalid_idempotency_key`. |
| `GET /status` | Bearer | Operational summary without message text: `now`; `queue` counts (`pending`, `claimed`, `dead`, `done_retained`, `oldest_pending_age_seconds`, `due_retries`, `stale_notified`, up to 10 `dead_items`); `pause` (`paused`, `paused_since`, `held`); `outbound` counts (`pending`, `delivered`, `dead`, `superseded`, `uncertain`, up to 10 recent dead/uncertain `dead_items`); `cache` (`keys`, `expired`); `wake` (`key_registered` from the stored wake key hash, `last_wake_at` from `MAX(queue.wake_at)`). Queue dead items have `{key, dead_at, error, attempts}` and outbound dead items have `{idempotency_key, dead_at, error, attempts}`; the queue item's parsed error is exposed as `error` (not `last_error`), matching the implementation and plan. |
| `POST /wake-key` | Bearer | Body `{hash}`: exactly 64 lowercase hex SHA-256 characters. Stores `settings.wake_key_hash` and `settings.wake_key_updated_at`; returns `{schema_version, ok:true}`. Invalid body → 400 `invalid_body`; invalid hash → 400 `invalid_hash`. |
| `DELETE /wake-key` | Bearer | Clears `wake_key_hash` and `wake_key_updated_at` (revocation/rotation); returns `{schema_version, ok:true}`. |
| `POST /wake-check` | `X-Muse-Wake-Key: <raw wake key>` only | Missing/empty header returns JSON 403 `forbidden` before schema/D1 work. Otherwise hashes the presented key and compares to the stored hash in constant time; missing stored hash or mismatch returns JSON 403 `forbidden`. On match: reaps expired leases, reads pause state (503 `pause_state_unavailable` fails closed with no wake update), then atomically marks up to 100 due pending items (not attempted to max, due `next_attempt_at`, not woken within `WAKE_RETRY_SECONDS`, honoring the paused filter) with `wake_at = now`. Returns only `{schema_version, wake:true|false}`; never message content, counts, claim, or ack. |

Outbound item JSON fields: `id`, `idempotency_key`, `correlation_id`, `type`,
`status`, `outcome`, `origin`, `supersede_key`, `attempts`, `error`,
`telegram_message_id`, `created_at`, `delivered_at`, `dead_at`.

`/telegram` immediate response rules (owner private chat, not paused):

- `/menu`, `/start`, `☰ Menu` → main menu card.
- Screen commands and keyboard labels map to cache keys: `/today` and `📅 Today`
  → `today`; `/tasks` and `✓ Tasks` → `tasks`; `/chats` and `💬 Chats` →
  `chats`; `/pending` and `🔐 Approvals` → `pending`; `/status` and `● Status`
  → `status`. A non-expired cached screen is sent immediately and its message id
  recorded; the update is still queued for background refresh. Without a cache,
  the normal "⏳ Got it — working on it." card is sent.
- `menu:*` callback queries answer "Working on it…" and edit the message to a
  non-expired cached screen or "⏳ Loading…"; the update is queued.
- `approve:*`, `deny:*`, or any other callback query answers "Got it — working
  on it." and never edits or replaces the message; the update is queued.
- Other messages get a typing action and the generic "⏳ Got it — working on
  it." card.
- All owner updates (including group messages and `my_chat_member` /
  `message_reaction`) are queued exactly once; only private-chat updates get the
  immediate responses. Duplicate `update_id` returns `ok` with no new message.

CLI helper mapping (`connectors/custom.telegram-relay/bin/relay.py`):

| Command | Worker call |
| --- | --- |
| `queue` | `GET /queue` |
| `claim [--limit N]` | `POST /claim` |
| `ack --token TOKEN KEYS...` | `POST /ack` |
| `fail --token TOKEN --error JSON KEYS...` | `POST /fail` |
| `status` | `GET /status` |
| `cache KEY --text TEXT [--reply-markup J] [--ttl-seconds N]` | `POST /cache` |
| `outbound text --idempotency-key K --text T [...]` | `POST /outbound` (`type: text`) |
| `outbound edit --idempotency-key K --message-id N --text T [...]` | `POST /outbound` (`type: edit`) |
| `outbound-status KEY` | `GET /outbound?idempotency_key=...` |
| `wake-key --hash-file PATH` | SHA-256 hex of the whitespace-stripped file text → `POST /wake-key` (raw key never sent or printed) |
| `wake-key-clear` | `DELETE /wake-key` |
| `setup`, `teardown` | `POST /setup`, `POST /teardown` |

The helper sends `User-Agent: Muse-Telegram-Relay/1.1`, refuses redirects,
attaches the bearer surrogate from the credential helper, URL-encodes the
`outbound-status` query value, and prints JSON (HTTP errors print
`{ok:false, status, error}` and exit nonzero). The wake hook script does not use
this helper or its credentials; it uses the mode-600 key file with
`X-Muse-Wake-Key` against `/wake-check`.

## 9. Configuration and retention defaults

Worker variables are optional; invalid or missing values fall back to defaults.

| Variable | Default | Meaning |
| --- | --- | --- |
| `CLAIM_LEASE_SECONDS` | `1800` | Queue claim lease duration; must exceed the longest expected task. |
| `MAX_ATTEMPTS` | `3` | Queue claims before dead-lettering. |
| `STALE_AFTER_SECONDS` | `600` | Age before a pending/claimed card without `stale_notified_at` gets one stale notice; also the post-resume stale grace window. |
| `RETENTION_DAYS` | `7` | Purge age for queue `done` rows and outbound `delivered`/`superseded` rows. |
| `DEAD_RETENTION_DAYS` | `30` | Purge age for queue `dead` rows and outbound `dead`/`uncertain` rows. |
| `OUTBOUND_MAX_ATTEMPTS` | `5` | Outbound delivery attempts before dead-lettering. |
| `WAKE_RETRY_SECONDS` | `600` | `/wake-check` re-wake window: a pending row woken within this many seconds is not marked `wake_at` again, so one message wakes once (plus retries after ~10 minutes). Unused until a wake key is registered. |

Fixed constants in `relay/worker.js`: outbound delivery lease `300` seconds;
maintenance delivery cap `MAINTENANCE_DELIVERY_LIMIT = 4`; stale candidate cap
`MAINTENANCE_CANDIDATE_LIMIT = 4`; dead candidate cap
`MAINTENANCE_CANDIDATE_LIMIT = 4`; outbound lease reap limit `50`. Cache TTL
defaults to `86400` seconds (allowed `60`–`604800`).

Retention purge details (section 6 step 7): queue `done` where
`acked_at <= now - RETENTION_DAYS`; queue `dead` where
`dead_at <= now - DEAD_RETENTION_DAYS`; outbound `delivered`/`superseded` where
`updated_at <= now - RETENTION_DAYS`; outbound `dead`/`uncertain` where
`updated_at <= now - DEAD_RETENTION_DAYS`; cache where
`expires_at <= now`.

## 10. Latency budget

Honest expectations; the Worker cannot shorten Muse's own wake/trigger time.

| Stage | Typical | Notes |
| --- | --- | --- |
| Webhook → immediate ack / cached screen | < 1 s | Worker inline. |
| Message → Muse pickup (no hook) | 0–60 s | One-minute scheduled run; default v1.1 mode. |
| Message → Muse pickup (optional hook mode) | Single wake 20.97 s hook → done in Phase 0 (hook → start 8.40 s) | Phase 2 opt-in, off by default; default remains the one-minute job. 5 s hook poll plus Muse wake time; 5 wakes serialized with max hook → start 97.76 s, so the hook template damps bursts to one wake per `MUSE_WAKE_MIN_INTERVAL_SECS` (default 20 s) using local hook state. 5 s polling = 17,280 Worker requests/day (17.28% of the free 100,000/day quota) before other traffic. In hook mode the scheduled backstop runs every 15 minutes, so approval notices may be up to 15 minutes late. |
| Agent thinking/tools | variable | The real bottleneck. |
| Outbound text/edit delivery | < 1 s typical; retries on transient failure | Worker sends inline on POST `/outbound`; cron retries due items. |
| Stale card notice | ~10 min | Sweeper, once per item (subject to the candidate cap); delivered on a subsequent cron run. |

`/status` is the operational view; `/health` stays minimal. Stored timestamps
for debugging: queue `received_at`, `claimed_at`, `acked_at`, `dead_at`,
`stale_notified_at`, `dead_notified_at`, `wake_at`; outbound
`created_at`, `claimed_at`, `delivered_at`, `dead_at`; cache `expires_at`.

## 11. Security summary

- Single-owner lock: non-owners are never queued; private non-owners get a
  short refusal. The webhook secret and relay bearer key are separate Cloudflare
  secrets; no secret is stored in the repo, logs, or chat.
- Claim/lease fencing: `/ack` and `/fail` only mutate rows matching both
  `status='claimed'` and the supplied `claim_token`; stale runs get
  `wrong_lease`. Outbound delivery uses the same lease/token pattern.
- Pause toggling is performed only by the Worker on the owner's private-chat
  `/pause` or `/resume` webhook. The skill never flips the flag. Pause-flag
  read failure fails closed with `503`.
- Outbound idempotency keys and supersede keys prevent duplicate sends for
  repeated requests and overwritten cards; ambiguous text sends park as
  `uncertain` instead of risking duplicate messages.
- Optional wake hook (Phase 2, opt-in): the hook runs without connector
  credentials and uses a separate low-privilege wake key. The Worker stores only
  the SHA-256 hash in D1 `settings`; the raw key lives in a mode-600 workspace
  file and is sent only in the `X-Muse-Wake-Key` header over TLS to
  `/wake-check`, which returns only a wake yes/no boolean and cannot read,
  claim, or ack messages. `/wake-key` requires bearer auth. Hook mode stays off
  by default; the one-minute scheduled job remains the default. Full policy:
  `SECURITY.md` "Wake key exception".

See [`SECURITY.md`](../SECURITY.md) for the full policy and reporting scope.

## 12. Wake hook: Phase 0 spike result and opt-in Phase 2 implementation

Status: **GO for Phase 2 (Tasks 14–15), conditional and opt-in.** Phase 2 is
implemented in the Worker, helper, and hook template; hook mode remains off
unless the owner registers a wake key, enables the hook, and switches the
scheduled job to the 15-minute backstop. The default remains the one-minute
scheduled job.

### 12.1 Hook spike result

Phase 0 was run as a throwaway hook in Muse (5 real wakes). The hook was
removed afterwards (`hooks.list` empty), along with the key, marker, and temp
files; repo, jobs, connectors, and credentials were untouched.

Runtime contract (observed in the Phase 0 spike; setup-time verification items
are called out):

- Hook scripts are bash (`set -euo pipefail`, source `$HATCH_HOOK_RUNTIME`),
  run with cwd `/home/hatch/workspace`, `argc 0`, a stdin pipe (no documented
  stdin payload), and `HATCH_*` environment variables.
- The helper prints a blank line, then
  `HATCH_HOOK_RESULT:{"decision":"silent|wake","reason":...,"payload":{...}}`
  on stdout, and exits 0.
- `hook_state_get` / `hook_state_set` persist JSON (writes are skipped on dry
  runs); `disable_after_run` auto-disables the hook.
- Lifecycle: `hooks.add({id,prompt,script,poll_interval_secs:5,script_timeout_secs:15})`
  → `hooks.dry_run({id})` → `hooks.enable({id})`; `hooks.remove` and
  `hooks.disable` are available.
- `hooks.*` tools were available in the main Muse chat but not in the Telegram
  poll scheduled worker, so hook registration must run from a Muse surface that
  exposes `hooks.*`.
- Setup-time verification: Phase 0 only confirmed that `hooks.dry_run` exists
  and that hook state writes are skipped on dry runs. The exact dry-run
  environment variable name/values (`HATCH_HOOK_DRY_RUN` in the template) and
  the runtime helper argument signatures (`silent <reason> <payload>`,
  `wake <reason> <payload>`, `log <message>`) were not confirmed; verify them
  when running `hooks.dry_run` during setup.

Permissions:

- The hook runs without connector credentials or secrets, but could read a
  mode-600 private file (`~/workspace/telegram-bot/wake-spike.key`, length 64;
  contents not logged).
- A woken worker could use both connectors (`custom.telegram-bot` `getMe`,
  `custom.telegram-relay` `queue`), read the Telegram skill, and read workspace
  files.

Latency (5 real wakes; hook fire → worker first action → done):

| Sequence | Hook → worker start | Worker start → done | Total (hook → done) |
| --- | --- | --- | --- |
| 1 | 8.398 s | 12.575 s | 20.973 s |
| 2 | 25.840 s | 6.297 s | 32.137 s |
| 3 | 42.542 s | 13.449 s | 55.991 s |
| 4 | 75.033 s | 10.763 s | 85.796 s |
| 5 | 97.757 s | 8.420 s | 106.177 s |

Summary: hook → start min/median/max 8.398 / 42.542 / 97.757 s; start → done
6.297 / 10.763 / 13.449 s; hook → done 20.973 / 55.991 / 106.177 s. Detector
script runtime was 44–54 ms live; a silent poll costs ~50 ms every 5 s
(~17,280 runs/day, 17.28% of the free 100,000/day Worker request quota) with no
agent/model turn when silent.

Coalescing and risk:

- No coalescing was observed: 5 wakes ran 5 full workers serially (done →
  next-start gaps 9.877–24.044 s; first hook fire → last done 126.181 s).
  Nothing in the API rate-limits wakes, so the detector must dedupe and wake
  only on new work.
- Hook-script HTTP reachability to the Worker was not tested in this spike and
  must be verified when hook mode is enabled.

### 12.2 Decision

**GO for Phase 2 (Tasks 14–15), conditional and opt-in.** Hooks woke reliably
(5/5), single-wake latency (hook → done 20.97 s, hook → start 8.40 s) beats the
one-minute scheduled pickup, and silent polls avoid agent turns. Bursts
serialize and degrade latency (max hook → start 97.76 s), so Phase 2 must:

- add burst damping in the hook script (minimum wake interval using hook state
  before calling `/wake-check`);
- keep the one-minute scheduled job as the default unless hook mode is
  explicitly enabled;
- document that hook registration requires a `hooks.*`-capable Muse surface;
- include hook-script HTTPS reachability verification in setup.

No-go does not apply.

### 12.3 Phase 2 implementation (opt-in)

- **Endpoints and key handling.** `POST /wake-key` (bearer `RELAY_API_KEY`,
  body `{hash}` = 64 lowercase hex SHA-256) stores `settings.wake_key_hash` and
  `wake_key_updated_at`; `DELETE /wake-key` clears both. `relay.py wake-key
  --hash-file PATH` hashes the whitespace-stripped file text locally and sends
  only the digest; `relay.py wake-key-clear` calls `DELETE /wake-key`. The raw
  key is never stored by the Worker, sent to it outside `X-Muse-Wake-Key` over
  TLS during `/wake-check`, or printed by the helper. `POST /wake-check` hashes
  the presented key, compares in constant time to the stored hash, and returns
  only `{schema_version, wake:true|false}` after marking up to 100 due pending
  rows (respecting attempts, due time, `WAKE_RETRY_SECONDS`, and the paused
  filter). Missing hash/header or mismatch returns 403 JSON; pause-state read
  failure returns 503 with no wake update. A wake key cannot read, claim, ack,
  or alter queue rows beyond `wake_at`, and is rejected everywhere else.
- **Hook script template.** `templates/muse-queue-wake.sh` is bash
  (`set -euo pipefail`, `source "$HATCH_HOOK_RUNTIME"`) with a `YOUR_WORKER_HOST`
  placeholder. It reads `~/workspace/telegram-bot/wake.key`, strips all
  whitespace to match the relay helper's stripped-file hash, validates that the
  key uses header-safe characters before use, never echoes/logs the key, and
  sends the header through a curl stdin config (`-K -`) with
  `--proto '=https' --connect-timeout 2 --max-time 4`, so the key is not in curl
  argv. A response matching `"wake":true` calls the runtime
  `wake "work-waiting" '{"wake":true}'`; otherwise it calls `silent` (reasons
  `no-work`, `damped`, `dry-run`, `no-key`, `bad-key`, `not-configured`, or
  `wake-check-failed`). Network/curl/non-2xx failures log a short non-secret
  message, return `silent`, and retry on the next 5-second poll. Missing key
  file returns `silent` without calling the Worker. A local state-write failure
  logs a short non-secret stderr note and still returns `wake`. When the runtime
  sets `HATCH_HOOK_DRY_RUN` to `1`, `true`, or `yes` (case-insensitive; confirm
  the env var name/semantics in `hooks.dry_run` during setup), it returns
  `silent` (`dry-run`) without calling the Worker or updating state, so a dry
  run does not consume the Worker's `wake_at` marker. The `silent`/`wake` helper
  signatures are likewise setup-time verification items (Phase 0 confirmed
  `hooks.dry_run` exists and state writes are skipped on dry runs).
- **Burst damping.** Before calling `/wake-check`, the script checks a local
  timestamp in `$HATCH_HOOK_STATE_DIR/queue-wake-last-wake` (fallback
  `~/.muse-queue-wake/`) and returns `silent` (`damped`) when less than
  `MUSE_WAKE_MIN_INTERVAL_SECS` (default 20 seconds) have passed since the last
  `"wake":true`. The timestamp is updated only when `/wake-check` returns
  `true`. This uses local hook state, not a Worker change. Tradeoff: an update
  arriving inside the window waits for the next allowed poll (or is claimed by
  the already-woken worker) instead of firing a separate wake, preventing the
  serial worker pile-up measured in Phase 0.
- **Schedule and backstop.** The default remains the one-minute scheduled job
  with no wake key registered and no hook enabled. In hook mode, the same
  relay-mode job body runs every 15 minutes as a backstop and approval-card
  notice check; hook-woken workers execute that same body on demand. Approval
  notices (`permissions.list_pending`) are checked only on the backstop, so
  they may arrive up to 15 minutes late. The Worker's own `* * * * *` Cron
  Trigger is unchanged. `templates/scheduled-job.md` documents the hook-mode
  section.
- **Registration, verification, and rollback.** Setup is in `SETUP.md`
  "Optional hook mode": generate ≥32 random bytes into `wake.key` (mode 600)
  without printing, register the hash, install the script with the host
  replaced, verify HTTPS reachability and the `/wake-check` response, then
  from a `hooks.*`-capable Muse surface (main chat, not the Telegram poll
  scheduled worker) `hooks.add({id,prompt,script,poll_interval_secs:5,
  script_timeout_secs:15})` → `hooks.dry_run` → `hooks.enable`, verify one
  wake, and move the scheduled job to 15 minutes. Rollback: `hooks.disable` or
  `hooks.remove`, `relay.py wake-key-clear`, restore the one-minute schedule,
  optionally delete `wake.key` and the installed script. Security policy:
  `SECURITY.md` "Wake key exception".
