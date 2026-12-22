# Muse + personal Telegram bot + instant relay — complete setup

End state: Telegram is your main Muse controller. A Cloudflare relay receives the Telegram webhook, acknowledges you instantly with typing, a "Got it" card, instant menus, and cached Chats/Status/Approvals screens. Muse's one-minute scheduled job leases updates with `claim`, does the work, sends edits/replies through the outbound queue, and acks with the claim token. A one-minute Cron Trigger on the Worker reaps expired leases, retries outbound items, sends stale/failure card notices once, and purges old rows. Chat management, Approve/Deny buttons, approval notices, voice/photo/document handling, reminders, and group/channel management work from Telegram. Secure Muse approval cards, payments, and credential entry still need the Muse app.

## What is in this package

- `PROMPT_FOR_YOUR_MUSE.md` — paste this to your Muse with this zip attached. It tells your Muse exactly how to install and verify everything.
- `connectors/custom.telegram-bot/` — Telegram Bot API connector doc, descriptor, and Python helper (media upload/download).
- `connectors/custom.telegram-relay/` — relay queue connector doc, descriptor, and Python helper. Replace `YOUR_WORKER_HOST` in `bin/relay.py` and `CONNECTOR.md` with your Worker host after deploying.
- `skill/telegram_bot_control/` — the Muse skill with owner-lock, UX, chat management, confirmations, claims, outbound, pause mirroring, cache, and safety rules.
- `relay/worker.js` — Cloudflare Worker source: webhook verification, owner lock, instant ack/menu, D1 queue/outbound/cache/settings, pause flag, cron maintenance, setup/teardown.
- `templates/` — state, pending actions, bot commands, menu keyboards, and the one-minute scheduled job body.
- `docs/` — architecture, decision record, alternatives, and the v1.1 design spec.
- `tests/` — offline Worker and Python tests.

No secrets, tokens, chat history, or personal IDs are included. Never paste a bot token, webhook secret, relay key, or claim token into any chat.

## Step 1 — Create the Telegram bot

1. In Telegram, open @BotFather and send `/newbot`.
2. Choose a display name, for example `Your Muse`, and a unique username ending in `bot`.
3. BotFather gives you a token. Keep it only for secure entry pages and Cloudflare secrets. If you ever paste it in a chat, revoke it with `/revoke` and generate a new one.
4. Optional in BotFather: set a profile photo and description. Leave inline mode off and group privacy on unless you specifically want group reading.

## Step 2 — Connect the bot to Muse

Give this zip to your Muse with `PROMPT_FOR_YOUR_MUSE.md`. Your Muse will:

1. Install the connector and skill files into `~/workspace/custom-connectors/` and `~/workspace/custom-skills/`.
2. Register the Telegram credential through Muse's secure connection flow:
   - provider: `telegram-bot`
   - auth scheme: `api_key`
   - placement: `url_path_segment:/bot{}`
   - API host: `api.telegram.org`
   - You enter only the raw BotFather token, in `numbers:secret` shape, with no `bot` prefix, spaces, or quotes, on the secure page.
3. Verify with `getMe` and `getWebhookInfo`.
4. Ask you to send `/start` to your bot, read that update, and lock command access to your Telegram user ID in `~/workspace/telegram-bot/state.json`.
5. Set bot commands, description, short description, main menu, and persistent quick-action keyboard using `templates/bot-commands.json` and `templates/menu-keyboards.json`.
6. Create the one-minute scheduled check using `templates/scheduled-job.md`, initially polling Telegram directly.

At this point Telegram already works, with up to about a minute of delay before Muse starts. After the relay is deployed (Step 4), the scheduled job switches to `claim`/`ack`/`fail` with outbound replies.

## Step 3 — Deploy the Cloudflare instant relay

Free Cloudflare plan is enough.

1. Log in at dash.cloudflare.com.
2. Storage & Databases -> D1 SQL Database -> Create Database. Name: `muse-telegram-queue`.
3. Compute (Workers) -> Workers & Pages -> Create -> Start with Hello World. Name: `muse-telegram-relay`. Deploy.
4. Worker -> Settings -> Bindings -> Add -> D1 database. Variable name: `DB`. Database: `muse-telegram-queue`. Deploy the binding.
5. Worker -> Settings -> Variables and Secrets. Add:
   - Secret `BOT_TOKEN`: your BotFather token. Enter it only in Cloudflare.
   - Secret `WEBHOOK_SECRET`: generate a random 32+ character value using only A-Z a-z 0-9 _ -
   - Secret `RELAY_API_KEY`: generate a different random 32+ character value. Save it in your password manager.
   - Text variable `OWNER_ID`: your numeric Telegram user ID, which your Muse found from your `/start` message.
6. Worker -> Edit code. Delete the starter code, paste all of `relay/worker.js`, and Deploy.
7. Worker -> Settings -> Triggers -> Cron Triggers -> Add Cron Trigger. Enter `* * * * *` (every minute). This runs the maintenance handler: lease reaping, due outbound retries, stale/dead card notices through outbound, and retention cleanup. Without it, failed or stale work is not retried/noticed and old rows are not purged automatically.
8. Copy the Worker URL, like `https://muse-telegram-relay.<your-subdomain>.workers.dev`, and send only that URL to your Muse.

The D1 schema migrates automatically on the first request to the Worker (a fresh database or an already-deployed v1 database alike). There is no manual SQL step; redeploying `relay/worker.js` and sending any request is enough.

## Step 4 — Connect Muse to the relay and switch on the webhook

Your Muse will:

1. Replace `YOUR_WORKER_HOST` in the relay helper and connector doc with your Worker host.
2. Register the relay credential through Muse's secure connection flow:
   - provider: `telegram-relay`
   - auth scheme: `api_key`
   - placement: `bearer_header`
   - API host: your Worker host
   - You enter the same `RELAY_API_KEY` value on the secure page.
3. Verify `GET /health` (returns `schema_version: 1`; no auth) and authenticated `GET /status` (queue/pause/outbound/cache/wake summaries, no message text). The helper sends a custom User-Agent because Cloudflare blocks Python's default user agent with error 1010.
4. Verify `relay.py claim` works (it should return `claim_token: null` and `items: []` on an empty queue). `relay.py queue` remains available as a read-only diagnostics view only; the scheduled job uses `claim`.
5. Call relay `/setup`, which sets the Telegram webhook using the Cloudflare secrets, then verify with Telegram `getWebhookInfo`.
6. Switch the one-minute scheduled job to the relay claim/ack/fail flow (`templates/scheduled-job.md`), with outbound `edit`/`text` for replies and reminders. While the webhook is set, never call `getUpdates`.
7. Seed cached Chats, Status, and Approvals screens through relay `/cache`, send you a fresh menu in Telegram, and test a tap with you.
8. Verify pause/resume with you: send `/pause` in the private chat (Worker confirms and holds the backlog; `/status` and `/resume` stay claimable), inspect `relay.py status` for `pause.paused`/`paused_since`/`held`, then `/resume` (Worker confirms and work resumes; held items get a stale-notice grace period).
9. Verify outbound delivery: send one harmless test reply/update through `relay.py outbound text --idempotency-key setup:smoke:<date> --text ...`, inspect the returned outbound `item.status`/`outcome`, and check `relay.py outbound-status <key>`. Verify a card edit through `relay.py outbound edit --idempotency-key ... --message-id ... --text ...` when you have an ack card to target.
10. Verify media with the real bot when credentials are available: follow the live upload/download steps in `connectors/custom.telegram-bot/CONNECTOR.md` (a ~49 MiB document upload and a download at or under Telegram's 20 MB `getFile` cap), confirm the bytes, and record the date and observed limits there. Offline tests already cover multipart construction and download safety; live verification is still pending real-user execution.

Optional conditional hook pointer: a faster-than-one-minute pickup would require a Muse wake hook. It is **not shipped in v1.1 Phase 1** and no wake endpoints are active. If you want to explore it later, run the Phase 0 spike from the design spec (`docs/superpowers/specs/2026-12-22-queue-reliability-design.md` section 11) first; only on a go decision would Phase 2 add wake-key endpoints, a hook script template, a 15-minute backstop schedule, and the wake-key security exception. Otherwise keep the one-minute scheduled job.

## Daily use

- `/menu` control panel, `/today`, `/tasks`, `/chats`, `/pending`, `/status`
- `/newchat Title | first task`, `/chat 1`, `/sendchat 1 message`, `/renamechat 1 | New name`
- `/archivechat 1`, `/restorechat 1`, `/deletechat 1` with confirmation; delete is irreversible
- `/tgchats`, `/tgchat 1` for registered Telegram groups and channels
- `/pause`, `/resume`, `/help`
- `/pause` and `/resume` are handled instantly by the Worker on your private chat: while paused, other updates are queued and held without normal "Got it" cards (you get one "Paused — queued" notice per pause episode), and `/status` and `/resume` remain claimable. Muse mirrors the pause state from relay `/status`; it never flips the flag or sends a duplicate confirmation.
- `/status` can summarize relay queue health, due retries, dead updates, outbound dead/uncertain items, and pause state with the held count (no secrets or message text).
- Plain language, voice messages, photos, documents, video, location, and forwarded messages also work.
- Approve/Deny buttons handle chat-level confirmations. Muse secure approval cards, payments, and credential entry still require the Muse app; Telegram notifies you when one is waiting.

## Rollback and troubleshooting

- Rollback: Muse calls relay `/teardown`, which deletes the webhook. Then switch the scheduled job back to Telegram `getUpdates` polling. If you are removing the relay entirely, delete the `* * * * *` Cron Trigger in Worker -> Settings -> Triggers as well.
- Telegram 404: malformed token path or token shape. Keep the credential surrogate unquoted in the helper path.
- Telegram 401: token revoked or invalid. Generate a new BotFather token and re-enter it securely in Muse and Cloudflare.
- Telegram 409 on `getUpdates`: a webhook or another poller is active.
- Relay 403 with Cloudflare error 1010: default Python user agent blocked. The included helper already sends a custom User-Agent.
- Relay 403 with body `forbidden`: relay key mismatch between Cloudflare and Muse, or the Worker was not redeployed after adding secrets.
- Relay 503 `pause_state_unavailable` on `claim`: the Worker could not read the pause flag from D1, so it claimed nothing (fail closed). Check the D1 binding and try again.
- No stale/failure card notices, retries, or cleanup: confirm the `* * * * *` Cron Trigger exists in Worker -> Settings -> Triggers -> Cron Triggers and inspect `/status` (`queue.dead_items`, `outbound.dead_items`, `outbound.uncertain`, `cache.expired`).
- Outbound item `uncertain` with `ambiguous_send`: a text send timed out after Telegram may have delivered it, so the Worker did not auto-retry to avoid a duplicate. Check Telegram; if it did not arrive, send a new message with a new idempotency key. Edits retry safely instead.
- Instant ack but slow result: expected. The relay acknowledges instantly; Muse work starts on the one-minute pickup/claim. Cached read-only screens display instantly and refresh in the background. The optional wake hook is conditional and not part of v1.1 Phase 1.
- Media upload/download: offline tests cover the helper, but live verification with the real bot is still pending; run the steps in `connectors/custom.telegram-bot/CONNECTOR.md` and record the observed limits there. Uploads near Telegram's 50 MB limit may succeed while downloads over Telegram's lower `getFile` cap (about 20 MB) cannot be fetched.
- Keep the Muse app installed for secure approvals, payments, credential entry, account connections, and settings.
