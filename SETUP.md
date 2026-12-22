# Muse + personal Telegram bot + instant relay — complete setup

End state: Telegram is your main Muse controller. A Cloudflare relay receives the Telegram webhook, acknowledges you instantly with typing, a "Got it" card, instant menus, and cached Chats/Status/Approvals screens. Muse picks up the relay queue every minute, does the work, and edits the acknowledgement card into the result. Chat management, Approve/Deny buttons, approval notices, voice/photo/document handling, reminders, and group/channel management work from Telegram. Secure Muse approval cards, payments, and credential entry still need the Muse app.

## What is in this package

- `PROMPT_FOR_YOUR_MUSE.md` — paste this to your Muse with this zip attached. It tells your Muse exactly how to install and verify everything.
- `connectors/custom.telegram-bot/` — Telegram Bot API connector doc, descriptor, and Python helper.
- `connectors/custom.telegram-relay/` — relay queue connector doc, descriptor, and Python helper. Replace `YOUR_WORKER_HOST` in `bin/relay.py` and `CONNECTOR.md` with your Worker host after deploying.
- `skill/telegram_bot_control/` — the Muse skill with owner-lock, UX, chat management, confirmations, cache, and safety rules.
- `relay/worker.js` — Cloudflare Worker source: webhook verification, owner lock, instant ack/menu, D1 queue, cached screens, setup/teardown.
- `templates/` — state, pending actions, bot commands, menu keyboards, and the one-minute scheduled job body.

No secrets, tokens, chat history, or personal IDs are included. Never paste a bot token, webhook secret, or relay key into any chat.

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

At this point Telegram already works, with up to about a minute of delay before Muse starts.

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
7. Copy the Worker URL, like `https://muse-telegram-relay.<your-subdomain>.workers.dev`, and send only that URL to your Muse.

## Step 4 — Connect Muse to the relay and switch on the webhook

Your Muse will:

1. Replace `YOUR_WORKER_HOST` in the relay helper and connector doc with your Worker host.
2. Register the relay credential through Muse's secure connection flow:
   - provider: `telegram-relay`
   - auth scheme: `api_key`
   - placement: `bearer_header`
   - API host: your Worker host
   - You enter the same `RELAY_API_KEY` value on the secure page.
3. Verify `GET /health` and the authenticated `GET /queue`. The helper sends a custom User-Agent because Cloudflare blocks Python's default user agent with error 1010.
4. Call relay `/setup`, which sets the Telegram webhook using the Cloudflare secrets, then verify with Telegram `getWebhookInfo`.
5. Switch the one-minute scheduled job from Telegram `getUpdates` to the relay queue. While the webhook is set, never call `getUpdates`.
6. Seed cached Chats, Status, and Approvals screens through relay `/cache`, send you a fresh menu in Telegram, and test a tap with you.

## Daily use

- `/menu` control panel, `/today`, `/tasks`, `/chats`, `/pending`, `/status`
- `/newchat Title | first task`, `/chat 1`, `/sendchat 1 message`, `/renamechat 1 | New name`
- `/archivechat 1`, `/restorechat 1`, `/deletechat 1` with confirmation; delete is irreversible
- `/tgchats`, `/tgchat 1` for registered Telegram groups and channels
- `/pause`, `/resume`, `/help`
- Plain language, voice messages, photos, documents, video, location, and forwarded messages also work.
- Approve/Deny buttons handle chat-level confirmations. Muse secure approval cards, payments, and credential entry still require the Muse app; Telegram notifies you when one is waiting.

## Rollback and troubleshooting

- Rollback: Muse calls relay `/teardown`, which deletes the webhook. Then switch the scheduled job back to Telegram `getUpdates` polling.
- Telegram 404: malformed token path or token shape. Keep the credential surrogate unquoted in the helper path.
- Telegram 401: token revoked or invalid. Generate a new BotFather token and re-enter it securely in Muse and Cloudflare.
- Telegram 409 on `getUpdates`: a webhook or another poller is active.
- Relay 403 with Cloudflare error 1010: default Python user agent blocked. The included helper already sends a custom User-Agent.
- Relay 403 with body `forbidden`: relay key mismatch between Cloudflare and Muse, or the Worker was not redeployed after adding secrets.
- Instant ack but slow result: expected. The relay acknowledges instantly; Muse work starts on the one-minute pickup. Cached read-only screens display instantly and refresh in the background.
- Keep the Muse app installed for secure approvals, payments, credential entry, account connections, and settings.
