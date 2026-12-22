# Telegram Relay

- `custom.telegram-relay` connects Muse to Your Cloudflare Worker relay at `https://YOUR_WORKER_HOST`. The relay receives Telegram webhooks for @YOUR_BOT_USERNAME, acknowledges you instantly, and queues owner updates in D1 for Muse's one-minute pickup (or the opt-in wake hook).
- Auth is an API key in the `Authorization: Bearer` header, registered with placement `bearer_header` for host `YOUR_WORKER_HOST`. Never ask you to paste the relay key, webhook secret, or bot token in chat. Do not put secrets or claim tokens in chat messages or logs; the helper obtains the relay key from the credential helper.
- Verified on 2026-12-22: health endpoint ok, unauthenticated queue rejected, authenticated queue returned empty, relay `/setup` set the Telegram webhook, and `getWebhookInfo` confirmed the relay URL with allowed updates message, edited_message, callback_query, my_chat_member, and message_reaction.
- The helper must send a non-default User-Agent. Cloudflare returned error 1010 for the default Python urllib user agent on 2026-12-22; the helper sends `Muse-Telegram-Relay/1.2` and refuses redirects.

## Commands

```text
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py doctor
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py queue
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py claim [--limit N]
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py renew --token TOKEN [u:<update_id> ...]
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py ack --token TOKEN u:<update_id> [...]
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py fail --token TOKEN --error '{"code":"temporary","message":"..."}' u:<update_id> [...]
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py status
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py trace u:<update_id>
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py action-set --update-id N --key KEY --status started|succeeded|failed|unknown [--detail TEXT]
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py actions --update-id N [--key KEY]
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py cache KEY --text TEXT [--reply-markup JSON] [--ttl-seconds N]
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py outbound text --idempotency-key KEY --text TEXT [--send-at ISO] [--markdown] [--reply-markup JSON] [--reply-to-message-id N] [--chat-id ID] [--correlation-id ID]
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py outbound edit --idempotency-key KEY --message-id N --text TEXT [--markdown] [--reply-markup JSON] [--chat-id ID] [--correlation-id ID]
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py outbound-status KEY
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py markdown --text TEXT [--chunk-size N]
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py markdown --file PATH [--chunk-size N]
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py wake-key --hash-file PATH
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py wake-key-clear
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py sync-sessions [--replace] [--file PATH]
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py sessions [--write] [--file PATH]
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py sync-pending [--file PATH]
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py pending [--write] [--file PATH]
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py setup
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py teardown
```

### Doctor

- `doctor` calls authenticated `GET /doctor` and returns a checklist: `secrets` (presence only; never values), `owner_lock`, `schema`/v1.2 migration readiness, `cron` heartbeat freshness (fails if older than 180 seconds), `bot_token` (`getMe`), `webhook` (`getWebhookInfo` URL must match the Worker origin), and `bot_commands` (`getMyCommands` non-empty). It also returns `manual_steps` for the live `/menu` tap test.
- Run `doctor` after deploying/redeploying the Worker, after the first cron run, and whenever a setup step seems off. A failed `cron` check means the `* * * * *` Cron Trigger is missing, not yet run, or D1 cannot be read.

### Claim, renew, ack, and fail

- `claim` atomically leases up to `--limit` pending updates (default 25). The response contains `claim_token` and `items`; all items in the batch share that token. If there is nothing to claim, `claim_token` is `null` and `items` is empty.
- `renew --token TOKEN [keys...]` extends the lease for claimed items held by that token before `CLAIM_LEASE_SECONDS` expires. With keys, only those items are considered; without keys, up to 100 currently claimed items for the token are renewed. The response is HTTP 200 with `lease_expires_at`, `renewed`, and `rejected` (`not_found`, `wrong_lease`, `invalid_key`, `invalid_transition`). A stale token cannot renew work reclaimed by another run.
- `ack --token TOKEN u:<update_id> [...]` marks processed claimed items `done`. It requires the `claim_token` from the claim that returned those keys. Only ack after handling is recorded in Telegram state and history.
- `ack` and `fail` return HTTP 200 with authoritative per-key results: `results` lists each key's `outcome`, plus summary arrays (`acknowledged`/`already_done`/`rejected` for ack; `retried`/`dead`/`rejected` for fail); result items include the resulting `status`, and fail retries include `attempts` and `next_attempt_at`. Check the per-key entries rather than resending a whole batch. Rejections include `reason` such as `wrong_lease`, `not_found`, `invalid_key`, or `invalid_transition`; a stale claim token cannot ack or fail an item reclaimed by another run.
- `fail --token TOKEN --error JSON u:<update_id> [...]` reports a processing error. `--error` must be a JSON object with string `code` and `message` and optional `retry_after` seconds and optional `retryable` boolean (the permanent allowlist and attempt cap govern dead-lettering; stored dead-letter errors have `retryable:false`). Permanent codes `invalid_payload`, `chat_not_found`, and `bot_blocked` dead-letter immediately; other errors retry with backoff until the maximum attempts, then dead-letter.
- While the Worker pause flag is set, the Worker fast path handles `/status`, `/pause`, and `/resume` without queueing; other queued updates stay held until resume. The claim filter still allows legacy owner-private `/resume` and `/status` rows.

### Status, doctor, and trace

- `status` returns `schema_version`, `worker_version`, `now`, and summaries for `queue`, `pause`, `outbound`, `actions`, `cache`, `wake`, and `cron`, including counts and recent dead/uncertain items, without message payload text. v1.2 adds `queue.pickup_latency_seconds {avg, max, samples}`, `outbound.discarded`, `outbound.due_retries`, `actions {started, succeeded, failed, unknown}`, and `cron {last_run_at, age_seconds, stale}` (180 s threshold). Use it to diagnose backlog, retries, pause state, wake registration, dead items, action ledger state, and Worker cron health.
- `trace u:<update_id>` calls authenticated `GET /trace?key=u:<id>` and returns the queue row, correlated outbound items, action-ledger entries, and an ordered timeline. Correlation IDs are derived automatically when an outbound idempotency key starts with `u:<update_id>:`; explicit `--correlation-id` values are preserved.
- `action-set --update-id N --key KEY --status S [--detail TEXT]` upserts one action-ledger row (`started`, `succeeded`, `failed`, or `unknown`). `actions --update-id N [--key KEY]` lists entries for an update. Use the ledger for side effects outside the Worker; never put secrets in detail. It prevents automatic replay of recorded side effects, but cannot make external systems exactly-once if they lack their own idempotency.
- `cache KEY --text TEXT [--reply-markup JSON] [--ttl-seconds N]` upserts a cached reply for `KEY` (lowercase letters, digits, `_`, `-`; max 40 characters). `--reply-markup` is a JSON object. `--ttl-seconds` is an integer from 60 to 604800 (default 86400); the response includes `expires_at`.

### Outbound queue

- `outbound text` queues a durable Telegram message; `outbound edit` edits an existing message (`--message-id` required). Both require `--idempotency-key` and `--text`; optional fields are only sent when provided. `--reply-markup` is a JSON object. Text supports `--reply-to-message-id` and `--send-at ISO` (schedules delivery through the Worker cron); both support `--chat-id`, `--correlation-id`, and `--markdown`.
- `--markdown` converts headings, lists, blockquotes, fenced code, inline code, links, emphasis, and simple tables to Telegram HTML before sending. The converted text must be at most 4096 characters; use `markdown --text`/`--file [--chunk-size N]` to preview and split long content into `chunks`, then send each chunk with its own stable idempotency key. Chunking splits only on line boundaries, keeps HTML tags balanced and entities (`&amp;`, `&lt;`, ...) atomic, and exits with an error if one line cannot fit the limit (split the source Markdown into shorter lines first). Link URLs are never rewritten by emphasis markers.
- `outbound text --send-at <ISO>` stores the future send time in `scheduled_for` and does not call Telegram early; the Worker's minute cron delivers it when due even while Muse is down. The returned item includes `scheduled_for`, `next_attempt_at`, and `discarded_at`.
- The Worker delivers immediately when possible and returns `duplicate` and the outbound `item` with its `status` and `outcome`; retries and edits are handled by the Worker outbound queue. Dead or uncertain outbound items and dead queue cards get Telegram notices/cards with Retry, Details, and Discard buttons; those recovery callbacks (`rq:*`/`ro:*`) are handled by the Worker for the owner only and are never queued. Media types are rejected here; send media through [Telegram Bot Control](~/workspace/custom-skills/telegram_bot_control/SKILL.md).
- `outbound-status KEY` looks up an outbound item by its idempotency key and returns its current `item` (or HTTP 404 if not found). The query value is URL-encoded.

### Wake key and wake-check

- The optional Muse wake hook uses a separate low-privilege wake key. Generate it locally (for example ~32 random bytes) into a private workspace file such as `~/workspace/telegram-bot/wake.key` with mode 600. The raw key is never stored by the Worker and is sent only in the `X-Muse-Wake-Key` header over TLS during `/wake-check`; never put it in the repo, logs, or chat.
- `wake-key --hash-file PATH` reads the key file text, strips surrounding whitespace, and sends only its SHA-256 hex digest to `POST /wake-key` with bearer auth. The Worker stores only `settings.wake_key_hash` and `settings.wake_key_updated_at`; the command never prints the raw key.
- `wake-key-clear` calls `DELETE /wake-key` with bearer auth to revoke the key and clear both settings. Rotate by replacing the private key file and registering it again with `wake-key --hash-file`.
- The hook calls `POST /wake-check` with header `X-Muse-Wake-Key: <raw key>` and no bearer token; the Worker hashes the presented key and compares in constant time, returning only `{schema_version, wake}` (`true` when due pending work was marked for wake, otherwise `false`). No stored hash, missing header, or mismatch returns 403. The hook reads the private key file directly; hook script installation and registration are in `templates/muse-queue-wake.sh` and `SETUP.md` "Optional hook mode". `relay.py doctor` and `relay.py status` report wake key registration; live hook verification still requires a real Muse surface.

### Queue, setup, and teardown

- `queue` is a read-only diagnostics view of non-done items with key, Telegram update, ack_message_id, received_at, status, attempts, and timestamps, ordered by update_id. The scheduled job uses `claim`, not `queue`.
- `setup` asks the relay to set the Telegram webhook using its Cloudflare secrets; the response preserves Telegram's fields and adds `schema_version: 1`. `teardown` deletes the webhook and restores direct Telegram polling as rollback; its response likewise preserves Telegram's fields and adds `schema_version: 1`.
- While the webhook is set, do not call Telegram `getUpdates`; it conflicts with webhook delivery.
- On 403, first check the helper sent the credential and the custom User-Agent. Only reconnect with `credentials.request_api_access` and `"reconnect": true` when a request that carried the credential is still rejected. HTTP errors print JSON (`ok`, `status`, `error`) and exit nonzero.

### No-AI fast path sync

- `POST /sync/sessions` / `relay.py sync-sessions` uploads `sessions.json` (`active_id`, `next_number`, `sessions`) into D1. By default the Worker merges safely: newer `updated_at` wins, Worker-only sessions are kept, Worker tombstones block stale resurrection, and newer Worker active state is preserved; use `--replace` only for an explicit authoritative replace (for example after a Muse-side session delete). `GET /sync/sessions` / `relay.py sessions [--write]` reads it back and optionally mirrors it into `sessions.json` atomically under the sessions helper lock (honoring `TELEGRAM_BOT_DIR`).
- `POST /sync/pending` / `relay.py sync-pending` uploads `pending_actions.json` `actions` into D1 with status normalization, deletes actions absent from the snapshot, and never resurrects Worker-recorded decisions over a stale pending snapshot. `GET /sync/pending` / `relay.py pending [--write]` reads decisions back and optionally mirrors `actions` into `pending_actions.json` atomically while preserving local `awaiting` and `notified_approval_ids`.
- `--write` exits nonzero with a JSON error on stderr when the Worker reports `synced: false` or an invalid response, and malformed/missing input files fail before any HTTP call.
- After deploying a fast-path Worker, run `sync-sessions` and `sync-pending` once. Deterministic owner-private actions (menu, help, status, pending, pause/resume, and Telegram session management) then run in the Worker without AI queueing; structured intents (`fastpath_decision`, `fastpath_newchat` first task, `fastpath_cancel`, `fastpath_session_delete`) queue once for Muse.

## Related skills

- [Telegram Bot Control](~/workspace/custom-skills/telegram_bot_control/SKILL.md)
