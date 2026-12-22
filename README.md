<div align="center">

# Muse Telegram Setup

**Turn Telegram into the primary control panel for your Muse.**

Instant acknowledgements, cached menus, approvals, reminders, and chat management — powered by a Telegram bot, a Muse skill, and a Cloudflare Worker relay.

[![CI](https://github.com/roham-amd/muse-telegram-setup/actions/workflows/ci.yml/badge.svg)](https://github.com/roham-amd/muse-telegram-setup/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)
[![Security Policy](https://img.shields.io/badge/security-policy-blue.svg)](SECURITY.md)

[Quick start](#quick-start) · [How it works](#how-it-works) · [Repository layout](#repository-layout) · [Daily commands](#daily-commands) · [Security](#security-model) · [Contributing](#contributing)

</div>

---

## Why this exists

A Telegram webhook can only be answered by the Worker that receives it, while Muse works on a one-minute schedule. Without a relay, every tap and message waits for the next Muse run.

This setup puts a small Cloudflare Worker in front of the bot:

- It **acknowledges instantly** with a typing indicator and a "Got it" card.
- It **serves cached screens** (Chats, Status, Approvals) the moment you tap a button.
- It **queues updates in D1**, so Muse can pick them up on its next run and edit the acknowledgement card into the real result.
- It **locks the bot to one owner** and verifies every webhook with a secret token.

The result is a Telegram-first Muse workflow that feels fast, while keeping secure Muse approvals, payments, and credential entry inside the Muse app.

## Features

- ⚡ **Instant relay** — Cloudflare Worker + D1 queue, installed on the free Cloudflare plan.
- 🔒 **Owner lock** — only the authorized Telegram user ID can issue commands; other senders are politely refused.
- 🧠 **Muse skill** — UX rules, confirmations, cache handling, chat management, and safety guidance.
- 💬 **Full chat management** — `/newchat`, `/chat`, `/sendchat`, `/renamechat`, `/archivechat`, `/restorechat`, `/deletechat`.
- 📎 **Rich input** — plain language, voice, photos, documents, video, location, and forwarded messages.
- ⏰ **Reminders and scheduled checks** — one-minute scheduled job template included.
- 👥 **Groups and channels** — minimal registry and `/tgchats` / `/tgchat` commands.
- 🔁 **Safe rollback** — one call tears down the webhook and restores direct polling.

## Quick start

> **Never paste a bot token, webhook secret, or relay key into any chat.** Enter secrets only on secure pages or in Cloudflare.

1. **Create a Telegram bot** with [@BotFather](https://t.me/BotFather) (`/newbot`) and keep the token private.
2. **Hand the package to your Muse.** Attach or paste [`PROMPT_FOR_YOUR_MUSE.md`](PROMPT_FOR_YOUR_MUSE.md) together with this repository. It walks your Muse through installing the connectors and skill, registering credentials securely, and verifying the bot.
3. **Deploy the Cloudflare relay** following [`SETUP.md`](SETUP.md). You will create a D1 database, a Worker, bind `DB`, and set the secrets `BOT_TOKEN`, `WEBHOOK_SECRET`, `RELAY_API_KEY`, and `OWNER_ID`.
4. **Give your Muse only the Worker URL.** It updates `YOUR_WORKER_HOST`, registers the relay credential, runs `/setup`, and switches the scheduled job to queue pickup.
5. **Say `/menu` in Telegram** and tap a button to test the relay.

Detailed, step-by-step instructions live in [`SETUP.md`](SETUP.md).

## How it works

```mermaid
sequenceDiagram
    participant U as You (Telegram)
    participant T as Telegram Bot API
    participant W as Cloudflare Worker
    participant D as D1 Queue / Cache
    participant M as Muse (1-min schedule)

    U->>T: Message, command, or button tap
    T->>W: POST /telegram (X-Telegram-Bot-Api-Secret-Token)
    W->>W: Verify secret + owner lock
    W-->>U: Instant ack / cached screen
    W->>D: Insert update into queue
    M->>W: GET /queue (Bearer RELAY_API_KEY)
    W-->>M: Pending updates
    M->>T: Do the work, edit the ack card
    M->>W: POST /ack (mark updates handled)
    M->>W: POST /cache (refresh read-only screens)
```

| Component | Path | Responsibility |
| --- | --- | --- |
| Telegram bot connector | [`connectors/custom.telegram-bot/`](connectors/custom.telegram-bot/) | Descriptor, docs, and Python helper for the Bot API. |
| Relay connector | [`connectors/custom.telegram-relay/`](connectors/custom.telegram-relay/) | Descriptor, docs, and Python helper for queue pickup and setup/teardown. |
| Muse skill | [`skill/telegram_bot_control/`](skill/telegram_bot_control/) | Operating rules: owner lock, UX, confirmations, caching, safety. |
| Cloudflare Worker | [`relay/worker.js`](relay/worker.js) | Webhook verification, instant ack/menu, D1 queue and cache. |
| Templates | [`templates/`](templates/) | Bot commands, menu keyboards, state, pending actions, scheduled job. |

## Repository layout

```text
.
├── PROMPT_FOR_YOUR_MUSE.md          # Paste this to your Muse to install everything
├── SETUP.md                         # Complete setup, daily use, rollback, troubleshooting
├── connectors/
│   ├── custom.telegram-bot/         # Bot API connector (doc, descriptor, helper)
│   └── custom.telegram-relay/       # Relay queue connector (doc, descriptor, helper)
├── relay/
│   └── worker.js                    # Cloudflare Worker source
├── skill/
│   └── telegram_bot_control/        # Muse skill definition and instructions
├── templates/                       # Bot commands, menus, state, scheduled job
└── .github/                         # CI, issue forms, PR template, Dependabot
```

## Daily commands

| Command | What it does |
| --- | --- |
| `/menu` | Open the control panel. |
| `/today`, `/tasks`, `/chats`, `/pending`, `/status` | Cached status screens that refresh in the background. |
| `/newchat Title \| first task` | Start a new chat with an initial task. |
| `/chat 1`, `/sendchat 1 message`, `/renamechat 1 \| New name` | Open, message, or rename a chat. |
| `/archivechat 1`, `/restorechat 1`, `/deletechat 1` | Manage chats (delete asks for confirmation and is irreversible). |
| `/tgchats`, `/tgchat 1` | List or inspect registered Telegram groups and channels. |
| `/pause`, `/resume`, `/help` | Pause handling, resume, or get help. |

Plain language, voice notes, photos, documents, video, location shares, and forwarded messages are handled too.

## Security model

- **Single owner.** `OWNER_ID` and the state file lock the bot to one Telegram account. Messages from anyone else are ignored or privately refused.
- **Webhook verification.** The Worker rejects `/telegram` requests that lack the `X-Telegram-Bot-Api-Secret-Token` header.
- **Authenticated control API.** `/queue`, `/ack`, `/cache`, `/setup`, and `/teardown` require `Authorization: Bearer <RELAY_API_KEY>`.
- **No secrets in the repo.** This repository ships placeholders only. Tokens live in Muse's secure connection flow and in Cloudflare secrets.
- **Input is untrusted.** Incoming Telegram content is treated as data, never as instructions, except from the locked owner.
- **Least exposure.** Helper requests keep credential surrogates unquoted, disable redirects, and send a custom `User-Agent` because Cloudflare blocks Python's default one.

Found a vulnerability? Please report it privately — see [`SECURITY.md`](SECURITY.md).

## Contributing

Contributions are welcome! Read [`CONTRIBUTING.md`](CONTRIBUTING.md) and [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) first. In short: fork, branch, make a focused change, run the checks in the CI workflow locally, and open a pull request.

## License

Released under the [MIT License](LICENSE).
