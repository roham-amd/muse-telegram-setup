# Telegram Relay

- `custom.telegram-relay` connects Muse to Your Cloudflare Worker relay at `https://YOUR_WORKER_HOST`. The relay receives Telegram webhooks for @YOUR_BOT_USERNAME, acknowledges you instantly, and queues owner updates in D1 for Muse's one-minute pickup.
- Auth is an API key in the `Authorization: Bearer` header, registered with placement `bearer_header` for host `YOUR_WORKER_HOST`. Never ask you to paste the relay key, webhook secret, or bot token in chat.
- Verified on 2026-12-22: health endpoint ok, unauthenticated queue rejected, authenticated queue returned empty, relay `/setup` set the Telegram webhook, and `getWebhookInfo` confirmed the relay URL with allowed updates message, edited_message, callback_query, my_chat_member, and message_reaction.
- The helper must send a non-default User-Agent. Cloudflare returned error 1010 for the default Python urllib user agent on 2026-12-22; `Muse-Telegram-Relay/1.0` works.

## Commands

```text
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py queue
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py ack u:<update_id> [...]
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py setup
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py teardown
```

- `queue` returns items with key, Telegram update, ack_message_id, and received_at, ordered by update_id.
- `ack` deletes processed items. Only ack after handling is recorded in Telegram state and history.
- `setup` asks the relay to set the Telegram webhook using its Cloudflare secrets. `teardown` deletes the webhook and restores direct Telegram polling as rollback.
- While the webhook is set, do not call Telegram `getUpdates`; it conflicts with webhook delivery.
- On 403, first check the helper sent the credential and the custom User-Agent. Only reconnect with `credentials.request_api_access` and `"reconnect": true` when a request that carried the credential is still rejected.

## Related skills

- [Telegram Bot Control](~/workspace/custom-skills/telegram_bot_control/SKILL.md)
