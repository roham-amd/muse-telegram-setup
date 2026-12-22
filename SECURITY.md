# Security Policy

## Supported versions

This project is a setup package maintained on the `main` branch. Security fixes are applied there; the current release is v1.2.0 (see `CHANGELOG.md`).

## Reporting a vulnerability

**Please do not open a public issue for security problems.**

Use GitHub's private vulnerability reporting: go to the repository's **Security → Report a vulnerability** tab and include:

- A description of the issue and its impact.
- Steps to reproduce or a minimal proof of concept.
- Affected files or endpoints (for example `relay/src/`, `relay/worker.js`, the generated `relay/worker.bundle.js`, or a connector helper).
- Any suggested mitigation.

You can expect an acknowledgement within a few days. Please give the maintainer a reasonable window to fix the issue before public disclosure.

## Scope

In scope:

- Authentication or authorization bypasses in the Cloudflare Worker (`relay/src/`, `relay/worker.js`, generated `relay/worker.bundle.js`), including missing or bypassable bearer auth on `/claim`, `/renew`, `/ack`, `/fail`, `/outbound`, `/status`, `/doctor`, `/trace`, `/action`, `/actions`, `/cache`, `/queue`, `/sync/sessions`, `/sync/pending`, `/setup`, `/teardown`, `/wake-key` (POST/DELETE), or bypassing the `X-Muse-Wake-Key` check on `/wake-check`.
- Recovery callback bypasses: a non-owner or non-private callback triggering `rq:*`/`ro:*` actions, recovery callbacks being queued, automatic retry of a queue item whose action ledger has `started`/`unknown`/`succeeded`, or recovery notices looping.
- Secret exposure from `/doctor` (values instead of presence booleans), `/status`, helper output, action `detail`, or trace/recovery details.
- Wake key bypass or exposure: `/wake-check` accepting a relay bearer token or any key other than the registered wake key, returning message content, counts, or queue details, or permitting claim/ack/read; or leaking the raw wake key from the hook script, helper, logs, or repository.
- Owner-lock bypasses that let a non-owner control the bot or reach the queue.
- Webhook verification weaknesses on `/telegram`.
- Claim/lease fencing bypasses: a stale run acking, failing, or mutating work reclaimed by another claim token, or two concurrent claims receiving the same update.
- Pause-flag tampering or bypass: toggling pause/resume from a non-owner, non-private, or non-webhook path, or claiming held work while paused.
- Outbound idempotency or supersede bypasses that send a duplicate on a repeated idempotency key, overwrite a delivered/pending API card with a sweeper edit, or auto-retry an ambiguous text send.
- Credential or secret leakage in the helper scripts, templates, logs, or repository history.
- Injection or untrusted-input handling flaws in the relay or connectors.

Out of scope:

- Issues that require the attacker to already possess the bot token, relay key, webhook secret, owner Telegram account, or access to the owner's Muse workspace or Cloudflare account.
- Vulnerabilities in Telegram, Cloudflare, Muse, or other third-party services. Report those to the respective vendor.
- Rate-limiting or spam against a deployed bot that does not expose other users' data.

## Relay queue security (v1.1 and v1.2)

- **Endpoint authentication.** `GET /health` is the only unauthenticated read and returns only `ok`, service name, `schema_version`, and `worker_version`. `POST /telegram` requires the `X-Telegram-Bot-Api-Secret-Token` webhook secret. Every management endpoint — `/queue`, `/claim`, `/renew`, `/ack`, `/fail`, `/cache`, `/outbound` (POST and GET), `/status`, `/doctor`, `/trace`, `/action`, `/actions`, `/sync/sessions`, `/sync/pending`, `/setup`, `/teardown`, and `/wake-key` (POST and DELETE) — requires `Authorization: Bearer <RELAY_API_KEY>`. Missing or wrong auth returns `403`. Bearer comparison is constant-time and fails closed when `RELAY_API_KEY` is missing or empty. The one other endpoint, `POST /wake-check`, is not bearer-authenticated: it requires the separate `X-Muse-Wake-Key` wake-key header described under "Wake key exception"; a missing/empty header is rejected with JSON `403` before any D1 work.
- **Claim and lease fencing.** `POST /claim` leases up to the requested limit with a fresh per-call claim token, `claimed_at`, `first_claimed_at`, and `lease_expires_at`. `POST /ack` and `POST /fail` require that token and mutate only rows that are still `claimed` with the matching token; a stale or overlapping run receives `wrong_lease` and cannot ack, fail, or renew work reclaimed by another run. `POST /renew` extends only matching claimed rows for that token. Batch endpoints return HTTP 200 with per-key results; malformed bodies get 400 and bad auth gets 403. Outbound deliveries use the same lease/claim-token fencing; the 300-second outbound delivery lease prevents two workers from sending the same item concurrently.
- **Pause flag.** Only the Worker toggles the Worker-owned pause flag, and only when the owner's private-chat webhook carries `/pause` or `/resume` (with optional `@BotName` suffix). Non-owners never enter the queue; group messages cannot toggle pause; the Muse skill mirrors `/status` but never flips the flag. The Worker fast path handles `/pause`, `/resume`, and `/status` without queueing; other queued updates stay held while paused. The claim filter still allows legacy owner-private `/resume` and `/status` rows. If reading the pause state fails, `/claim` fails closed with HTTP 503 and claims nothing. The worker enforces one "Paused — queued" notice per pause episode.
- **Fast-path data and sync.** The Worker stores synced Telegram session metadata (`tg_sessions`, including titles and active chat), chat-level pending choices (`tg_pending`, including descriptions/options), fast-path update claims (`tg_seen`), and session deletion tombstones (`tg_session_tombstones`) in D1. `/sync/sessions` and `/sync/pending` require bearer auth like other management endpoints; pending action ids are capped at 56 characters for callback data, and payload text is HTML-escaped in Telegram cards. `tg_seen`, terminal/expired `tg_pending`, and aged tombstones are purged by maintenance; `/sync/pending` deletes actions absent from the uploaded snapshot. Worker fast-path actions are owner-private only, and private updates are claimed in `tg_seen` before handling to prevent redelivery duplication; structured intents (`fastpath_decision`, `fastpath_newchat`, `fastpath_cancel`, `fastpath_session_delete`) queue once for Muse.
- **Outbound idempotency and ambiguity.** `idempotency_key` is unique; a duplicate request returns the existing item (`duplicate: true`) without sending again. Edits derive `supersede_key = card:<chat_id>:<message_id>` so a newer edit marks older pending edits superseded in the same D1 batch, and sweeper notices never overwrite a delivered or pending API edit. Only an `edit` HTTP 400 containing `message is not modified` maps to `delivered`/`already_applied`; no other 400 is swallowed. A network error or timeout on a `text` send is ambiguous, so the item parks as `uncertain` (`ambiguous_send`) and is not retried automatically; edits retry safely. Text sends remain at-least-once for definitive Telegram errors, and a Worker crash after Telegram accepts a message but before D1 records delivery can still cause a retry duplicate. Media types are rejected by `/outbound` (`media_via_connector`) and use the Telegram bot connector; never place secrets in media paths or logs. `send_at` is accepted only for text, stored as `scheduled_for`/`next_attempt_at`, and delivered by cron; a duplicate idempotency key returns the existing scheduled item.
- **Tokens and logs.** Treat claim tokens as short-lived credentials: do not paste them into chat, history files, or logs beyond what the helper needs for the current ack/fail/renew call. `/status` omits message payload text and never exposes secrets; `GET /queue` and `GET /trace` return payload content (including message text) for diagnostics and are protected by bearer auth only. `GET /outbound` returns item metadata (status, idempotency key, error, timestamps) without the message body and also requires bearer auth. Helper HTTP errors truncate the response body to 500 characters.

### v1.2 operations, doctor, action ledger, and recovery

- **Doctor.** `GET /doctor` requires bearer auth and returns only presence booleans/details for `BOT_TOKEN`, `WEBHOOK_SECRET`, `RELAY_API_KEY`, and `OWNER_ID`; it never returns the secret values. It calls Telegram `getMe`, `getWebhookInfo`, and `getMyCommands` with the Worker's bot token; those responses are summarized, not echoed wholesale (webhook URL mismatch and a truncated `last_error_message` may appear). It checks the D1 schema marker and `cron_last_run_at` freshness (180 s threshold). Not every failure can be caught without Cloudflare API access (for example a deleted Cron Trigger is detected as a stale heartbeat, not configuration).
- **Trace.** `GET /trace?key=u:<update_id>` returns the queue payload, correlated outbound items, action-ledger rows, and a timeline; it is a bearer-only diagnostic endpoint and should be treated as sensitive as `/queue`. Correlation IDs are derived from `u:<update_id>:...` outbound idempotency keys or supplied explicitly.
- **Action ledger.** `POST /action` and `GET /actions` store/read `(update_id, action_key, status, detail)` where status is `started`, `succeeded`, `failed`, or `unknown`. Detail is free text up to 2000 characters; never put tokens, credentials, or unnecessary personal data in it. The ledger is a safety record, not a guarantee of exactly-once external side effects. Queue recovery retry is refused while an action for that update is `started`, `unknown`, or `succeeded`; `failed`/absent entries may be retried. Rows are purged after `DEAD_RETENTION_DAYS`.
- **Recovery buttons and notices.** Dead queue cards (`sweep:dead:*`) and outbound failure notices (`origin='recovery'`, one per dead/uncertain non-recovery item) carry inline `Retry`, `Details`, and `Discard` buttons with callback data `rq:<r|i|d>:<update_id>` or `ro:<r|i|d>:<outbound_id>`. The Worker intercepts `rq:*`/`ro:*` callbacks only after webhook-secret verification, owner verification, and `ensureSchema`, only in the owner's private chat, before queue insertion and regardless of pause. It never queues these callbacks. Details/answers HTML-escape stored error text; request/outbound text bodies are not included. Retry of an `uncertain` outbound text is an explicit owner action and may duplicate a message Telegram already delivered; the Details text warns about this. Discarding outbound sets status `discarded`. Recovery notices are excluded from generating further notices, so failures cannot loop.
- **Scheduled outbound and Markdown.** `send_at` accepts an ISO datetime string for text items; the Worker stores and delivers via cron. `relay.py --markdown` converts Markdown to escaped Telegram HTML with a 4096-character preflight; `relay.py markdown` previews/chunks. Incoming Markdown is treated as data; links are escaped for HTML attributes, and no raw HTML is passed through.

## Wake key exception (optional Phase 2 wake hook)

The optional Muse wake hook is the one component that runs without connector credentials, so it uses a separate low-privilege wake key instead of the relay API key. Hook mode is opt-in and off by default; the one-minute scheduled job remains the default unless the owner registers a wake key and enables the hook.

- **No connector credentials.** The hook script runs without connector credentials, the relay API key, or the bot token, and cannot read, claim, ack, fail, or send Telegram messages. It uses the wake key only to call `POST /wake-check`, which returns only `{schema_version, wake}` (a boolean) and never message content, counts, or queue details. The wake key is rejected on every management endpoint, and `/wake-check` rejects the relay bearer key and any missing, wrong, or unregistered key with `403` JSON.
- **Hash-only storage.** The Worker stores only the SHA-256 hex digest of the wake key in D1 `settings` (`wake_key_hash`, `wake_key_updated_at`). The raw key is never stored by the Worker and is sent only in the `X-Muse-Wake-Key` header over TLS during `POST /wake-check`.
- **Local key file.** The raw key lives in the owner's Muse workspace at `~/workspace/telegram-bot/wake.key` with mode `600`, generated locally as at least 32 random bytes without printing or pasting it into chat. The hook script reads it at runtime, strips all whitespace, validates that the key uses header-safe characters before use, never echoes or logs it, and keeps it out of curl argv by passing the header through a config on stdin. The repository template contains no key.
- **Registration and rotation.** `POST /wake-key` and `DELETE /wake-key` require `Authorization: Bearer <RELAY_API_KEY>`. The relay helper exposes `relay.py wake-key --hash-file PATH` (hashes the whitespace-stripped file text locally and sends only the SHA-256 digest) and `relay.py wake-key-clear` (calls `DELETE /wake-key`, clearing both settings). Rotate by replacing the private key file and registering its new hash; the old key stops working as soon as the stored hash is overwritten.
- **Compromise response.** A leaked wake key can at most cause extra `/wake-check` calls or wake marks (up to 100 due pending rows per call, within the `WAKE_RETRY_SECONDS` window), consuming Worker request quota and Muse worker runs; it cannot read, claim, ack, or alter messages, pause state, or outbound items. On suspected compromise: run `relay.py wake-key-clear`, replace `~/workspace/telegram-bot/wake.key` with a new at-least-32-random-byte key (mode `600`), register its hash with `relay.py wake-key --hash-file`, and check `relay.py status` and hook logs; disable or remove the hook if it is no longer wanted.

## Handling secrets

- Never include real tokens, relay keys, webhook secrets, claim tokens, chat IDs, Worker URLs, or personal data in issues, pull requests, logs, or screenshots.
- If you accidentally commit a secret, treat it as compromised: revoke it with BotFather, rotate the Cloudflare secrets, and purge it from git history.
- The repository intentionally contains placeholders such as `YOUR_WORKER_HOST`, `YOUR_BOT_USERNAME`, and `OWNER_ID`; replace them only in your own private deployment, never in pull requests.
