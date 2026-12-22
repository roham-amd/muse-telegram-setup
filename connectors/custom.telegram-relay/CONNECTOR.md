# Telegram Relay

- `custom.telegram-relay` connects Muse to Your Cloudflare Worker relay at `https://YOUR_WORKER_HOST`. The relay receives Telegram webhooks for @YOUR_BOT_USERNAME, acknowledges you instantly, and queues owner updates in D1 for Muse's one-minute pickup.
- Auth is an API key in the `Authorization: Bearer` header, registered with placement `bearer_header` for host `YOUR_WORKER_HOST`. Never ask you to paste the relay key, webhook secret, or bot token in chat. Do not put secrets or claim tokens in chat messages or logs; the helper obtains the relay key from the credential helper.
- Verified on 2026-12-22: health endpoint ok, unauthenticated queue rejected, authenticated queue returned empty, relay `/setup` set the Telegram webhook, and `getWebhookInfo` confirmed the relay URL with allowed updates message, edited_message, callback_query, my_chat_member, and message_reaction.
- The helper must send a non-default User-Agent. Cloudflare returned error 1010 for the default Python urllib user agent on 2026-12-22; the helper sends `Muse-Telegram-Relay/1.1` and refuses redirects.

## Commands

```text
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py queue
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py claim [--limit N]
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py ack --token TOKEN u:<update_id> [...]
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py fail --token TOKEN --error '{"code":"temporary","message":"..."}' u:<update_id> [...]
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py status
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py cache KEY --text TEXT [--reply-markup JSON] [--ttl-seconds N]
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py outbound text --idempotency-key KEY --text TEXT [--reply-markup JSON] [--reply-to-message-id N] [--chat-id ID] [--correlation-id ID]
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py outbound edit --idempotency-key KEY --message-id N --text TEXT [--reply-markup JSON] [--chat-id ID] [--correlation-id ID]
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py outbound-status KEY
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py wake-key --hash-file PATH
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py wake-key-clear
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py setup
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py teardown
```

### Claim, ack, and fail

- `claim` atomically leases up to `--limit` pending updates (default 25). The response contains `claim_token` and `items`; all items in the batch share that token. If there is nothing to claim, `claim_token` is `null` and `items` is empty.
- `ack --token TOKEN u:<update_id> [...]` marks processed claimed items `done`. It requires the `claim_token` from the claim that returned those keys. Only ack after handling is recorded in Telegram state and history.
- `ack` and `fail` return HTTP 200 with authoritative per-key results: `results` lists each key's `outcome`, plus summary arrays (`acknowledged`/`already_done`/`rejected` for ack; `retried`/`dead`/`rejected` for fail); result items include the resulting `status`, and fail retries include `attempts` and `next_attempt_at`. Check the per-key entries rather than resending a whole batch. Rejections include `reason` such as `wrong_lease`, `not_found`, `invalid_key`, or `invalid_transition`; a stale claim token cannot ack or fail an item reclaimed by another run.
- `fail --token TOKEN --error JSON u:<update_id> [...]` reports a processing error. `--error` must be a JSON object with string `code` and `message` and optional `retry_after` seconds and optional `retryable` boolean (the permanent allowlist and attempt cap govern dead-lettering; stored dead-letter errors have `retryable:false`). Permanent codes `invalid_payload`, `chat_not_found`, and `bot_blocked` dead-letter immediately; other errors retry with backoff until the maximum attempts, then dead-letter.
- While the Worker pause flag is set, `claim` returns only the owner's private `/resume` and `/status` updates; other queued updates stay held until resume.

### Status and cache

- `status` returns `schema_version`, `now`, and summaries for `queue`, `pause`, `outbound`, `cache`, and `wake` (`{key_registered, last_wake_at}`), including counts and recent dead/uncertain items, without message payload text. Use it to diagnose backlog, retries, pause state, wake registration, and dead items.
- `cache KEY --text TEXT [--reply-markup JSON] [--ttl-seconds N]` upserts a cached reply for `KEY` (lowercase letters, digits, `_`, `-`; max 40 characters). `--reply-markup` is a JSON object. `--ttl-seconds` is an integer from 60 to 604800 (default 86400); the response includes `expires_at`.

### Outbound queue

- `outbound text` queues a durable Telegram message; `outbound edit` edits an existing message (`--message-id` required). Both require `--idempotency-key` and `--text`; optional fields are only sent when provided. `--reply-markup` is a JSON object. Text supports `--reply-to-message-id`; both support `--chat-id` and `--correlation-id`.
- The Worker delivers immediately when possible and returns `duplicate` and the outbound `item` with its `status` and `outcome`; retries and edits are handled by the Worker outbound queue. Media types are rejected here; send media through [Telegram Bot Control](~/workspace/custom-skills/telegram_bot_control/SKILL.md).
- `outbound-status KEY` looks up an outbound item by its idempotency key and returns its current `item` (or HTTP 404 if not found). The query value is URL-encoded.

### Wake key and wake-check

- The optional Muse wake hook uses a separate low-privilege wake key. Generate it locally (for example ~32 random bytes) into a private workspace file such as `~/workspace/telegram-bot/wake.key` with mode 600. The raw key is never stored by the Worker and is sent only in the `X-Muse-Wake-Key` header over TLS during `/wake-check`; never put it in the repo, logs, or chat.
- `wake-key --hash-file PATH` reads the key file text, strips surrounding whitespace, and sends only its SHA-256 hex digest to `POST /wake-key` with bearer auth. The Worker stores only `settings.wake_key_hash` and `settings.wake_key_updated_at`; the command never prints the raw key.
- `wake-key-clear` calls `DELETE /wake-key` with bearer auth to revoke the key and clear both settings. Rotate by replacing the private key file and registering it again with `wake-key --hash-file`.
- The hook calls `POST /wake-check` with header `X-Muse-Wake-Key: <raw key>` and no bearer token; the Worker hashes the presented key and compares in constant time, returning only `{schema_version, wake}` (`true` when due pending work was marked for wake, otherwise `false`). No stored hash, missing header, or mismatch returns 403. The hook reads the private key file directly; hook script installation and registration are in `templates/muse-queue-wake.sh` and `SETUP.md` "Optional hook mode".

### Queue, setup, and teardown

- `queue` is a read-only diagnostics view of non-done items with key, Telegram update, ack_message_id, received_at, status, attempts, and timestamps, ordered by update_id. The scheduled job uses `claim`, not `queue`.
- `setup` asks the relay to set the Telegram webhook using its Cloudflare secrets; the response preserves Telegram's fields and adds `schema_version: 1`. `teardown` deletes the webhook and restores direct Telegram polling as rollback; its response likewise preserves Telegram's fields and adds `schema_version: 1`.
- While the webhook is set, do not call Telegram `getUpdates`; it conflicts with webhook delivery.
- On 403, first check the helper sent the credential and the custom User-Agent. Only reconnect with `credentials.request_api_access` and `"reconnect": true` when a request that carried the credential is still rejected. HTTP errors print JSON (`ok`, `status`, `error`) and exit nonzero.

## Related skills

- [Telegram Bot Control](~/workspace/custom-skills/telegram_bot_control/SKILL.md)
