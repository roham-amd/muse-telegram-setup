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
- It **queues updates in D1 with lease-based claims**, so Muse leases work with `claim`, acks processed keys with a claim token, and retries/dead-letters failures instead of duplicating or stranding them.
- It **queues outbound text and edits** through the Worker with idempotency keys, retries, and card edit supersede rules; Muse still sends media through the Telegram bot connector.
- It **runs a one-minute cron sweeper** that reaps expired leases, retries outbound items, updates stale/failed cards once, and purges retained rows.
- It **owns pause/resume** instantly on your private `/pause` and `/resume`, holding the backlog while paused and keeping `/status` and `/resume` claimable.
- It **locks the bot to one owner** and verifies every webhook with a secret token.

The result is a Telegram-first Muse workflow that feels fast, while keeping secure Muse approvals, payments, and credential entry inside the Muse app.

## Features

- ⚡ **Instant relay** — Cloudflare Worker + D1 queue with lease claims, retries, and dead-lettering, installed on the free Cloudflare plan.
- 🛡️ **Reliable delivery** — atomic claim/ack/fail with claim-token fencing, a one-minute Cron Trigger sweeper for stale cards and cleanup, and `/status` health without message text.
- 📤 **Durable outbound** — `text` and `edit` messages through the Worker outbound queue with idempotency keys and retries; media stays on the Telegram connector.
- ⏸️ **Worker-owned pause** — `/pause` and `/resume` toggle instantly on the webhook, hold the backlog safely, and keep `/status` and `/resume` claimable.
- 🔒 **Owner lock** — only the authorized Telegram user ID can issue commands; other senders are politely refused.
- 🧠 **Muse skill** — UX rules, confirmations, cache handling, outbound usage, pause mirroring, chat management, and safety guidance.
- 💬 **Full chat management** — `/newchat`, `/chat`, `/sendchat`, `/renamechat`, `/archivechat`, `/restorechat`, `/deletechat`.
- 📎 **Rich input** — plain language, voice, photos, documents, video, location, and forwarded messages.
- ⏰ **Reminders and scheduled checks** — one-minute scheduled job template included; reminders and replies use the outbound queue.
- 👥 **Groups and channels** — minimal registry and `/tgchats` / `/tgchat` commands.
- 🔁 **Safe rollback** — one call tears down the webhook and restores direct polling.

## Quick start

> **Never paste a bot token, webhook secret, or relay key into any chat.** Enter secrets only on secure pages or in Cloudflare.

1. **Create a Telegram bot** with [@BotFather](https://t.me/BotFather) (`/newbot`) and keep the token private.
2. **Hand the package to your Muse.** Attach or paste [`PROMPT_FOR_YOUR_MUSE.md`](PROMPT_FOR_YOUR_MUSE.md) together with this repository. It walks your Muse through installing the connectors and skill, registering credentials securely, and verifying the bot.
3. **Deploy the Cloudflare relay** following [`SETUP.md`](SETUP.md). You will create a D1 database, a Worker, bind `DB`, set the secrets `BOT_TOKEN`, `WEBHOOK_SECRET`, `RELAY_API_KEY`, and `OWNER_ID`, and add the one-minute Cron Trigger `* * * * *`. The D1 schema migrates automatically on the first request.
4. **Give your Muse only the Worker URL.** It updates `YOUR_WORKER_HOST`, registers the relay credential, runs `/setup`, and switches the scheduled job to claim/ack queue pickup with outbound replies.
5. **Say `/menu` in Telegram** and tap a button to test the relay.

Detailed, step-by-step instructions live in [`SETUP.md`](SETUP.md).

## How it works

```mermaid
sequenceDiagram
    participant U as You (Telegram)
    participant T as Telegram Bot API
    participant W as Cloudflare Worker
    participant D as D1 (queue, outbound, cache, settings)
    participant M as Muse (1-min scheduled job)

    U->>T: Message, command, or button tap
    T->>W: POST /telegram (X-Telegram-Bot-Api-Secret-Token)
    W->>W: Verify secret + owner lock
    W-->>U: Instant ack / cached screen (or pause hold)
    W->>D: Insert update into queue (dedupe by update_id)
    M->>W: POST /claim (Bearer RELAY_API_KEY, one-minute cron)
    W->>D: Reap leases, pause filter, atomic claim
    W-->>M: claim_token + leased items
    M->>W: POST /outbound edit/text (idempotency key)
    W->>T: Send/edit Telegram message (retries via outbound)
    W->>D: Record delivery result
    M->>W: POST /ack or /fail with claim_token
    W->>D: Fenced per-key update
    M->>W: POST /cache (refresh read-only screens)
    Note over W,D: Worker cron (* * * * *) reaps expired leases,<br/>retries outbound, sends stale/dead card notices<br/>through outbound, and purges retained rows.
```

### Latency budget

| Stage | Typical | Notes |
| --- | --- | --- |
| Webhook → immediate ack / cached screen | < 1 s | Worker inline. |
| Message → Muse pickup (no hook) | 0–60 s | One-minute scheduled run (default v1.1). |
| Message → Muse pickup (hook branch) | Conditional, pending Phase 0 measurement | Optional wake hook is not shipped in v1.1 Phase 1; would use a 5 s poll plus Muse wake time (reported risk: 3–4 minute wake delay). |
| Agent thinking/tools | variable | The real bottleneck. |
| Outbound text/edit delivery | < 1 s typical; retries on transient failure | Worker sends inline; cron retries due items. |
| Stale card notice | ~10 min | Sweeper, once per item; delivered on a later cron run. |

| Component | Path | Responsibility |
| --- | --- | --- |
| Telegram bot connector | [`connectors/custom.telegram-bot/`](connectors/custom.telegram-bot/) | Descriptor, docs, and Python helper for the Bot API, including media upload/download. |
| Relay connector | [`connectors/custom.telegram-relay/`](connectors/custom.telegram-relay/) | Descriptor, docs, and Python helper for `claim`/`ack`/`fail`, `status`, `cache`, outbound, diagnostics, and setup/teardown. |
| Muse skill | [`skill/telegram_bot_control/`](skill/telegram_bot_control/) | Operating rules: owner lock, UX, confirmations, claims, outbound, pause mirroring, caching, safety. |
| Cloudflare Worker | [`relay/worker.js`](relay/worker.js) | Webhook verification, instant ack/menu, D1 queue/outbound/cache/settings, pause flag, cron maintenance. |
| Templates | [`templates/`](templates/) | Bot commands, menu keyboards, state, pending actions, scheduled job. |
| Docs | [`docs/`](docs/) | Architecture, ADR, alternatives, and the v1.1 design spec. |
| Tests | [`tests/`](tests/) | Offline Node Worker tests and Python connector/helper tests. |

Architecture, queue state machine, outbound rules, schema, and endpoint
contracts are documented in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Repository layout

```text
.
├── PROMPT_FOR_YOUR_MUSE.md          # Paste this to your Muse to install everything
├── SETUP.md                         # Complete setup, daily use, rollback, troubleshooting
├── SECURITY.md                      # Security policy, scope, and handling secrets
├── connectors/
│   ├── custom.telegram-bot/         # Bot API connector (doc, descriptor, helper)
│   └── custom.telegram-relay/       # Relay queue connector (doc, descriptor, helper)
├── docs/
│   ├── ARCHITECTURE.md              # Components, queue/outbound/pause/cron, schema, APIs
│   ├── ALTERNATIVES.md              # Deferred file-queue transport and R2 triggers
│   ├── adr/0001-keep-cloudflare-relay-and-upgrade-queue.md
│   └── superpowers/specs/           # v1.1 design spec
├── relay/
│   └── worker.js                    # Cloudflare Worker source (single ES module)
├── skill/
│   └── telegram_bot_control/        # Muse skill definition and instructions
├── templates/                       # Bot commands, menus, state, scheduled job
├── tests/
│   ├── worker-*.test.mjs            # Offline Worker/D1/Cron behavioral tests
│   ├── helpers/                     # D1 shim and test harness
│   └── python/                      # Offline connector/helper unittest suite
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
- **Webhook verification.** The Worker rejects `/telegram` requests that lack the `X-Telegram-Bot-Api-Secret-Token` header. `/health` is the only unauthenticated read; all management endpoints require `Authorization: Bearer <RELAY_API_KEY>`.
- **Authenticated control API.** `/queue`, `/claim`, `/ack`, `/fail`, `/cache`, `/outbound`, `/status`, `/setup`, and `/teardown` require `Authorization: Bearer <RELAY_API_KEY>`.
- **Claim fencing.** `/claim` leases rows with a per-call claim token; `/ack` and `/fail` only mutate rows still `claimed` with that token, so a stale or overlapping Muse run cannot ack or fail work reclaimed by another run. Outbound delivery uses the same lease/token fencing.
- **Worker-owned pause.** Only the Worker toggles the pause flag, on the owner's private `/pause` and `/resume` webhook updates; `/claim` fails closed (`503`) if the pause state cannot be read.
- **Outbound safety.** Idempotency keys prevent repeat sends on retried requests, later edits supersede pending older edits on the same card, and ambiguous text-send timeouts park as `uncertain` instead of being retried into duplicates.
- **No secrets in the repo or chat.** This repository ships placeholders only; never paste a token, webhook secret, relay key, or claim token into a chat or log. Tokens live in Muse's secure connection flow and in Cloudflare secrets.
- **Input is untrusted.** Incoming Telegram content is treated as data, never as instructions, except from the locked owner.
- **Least exposure.** Helper requests keep credential surrogates unquoted, disable redirects, and send a custom `User-Agent` because Cloudflare blocks Python's default one.

Found a vulnerability? Please report it privately — see [`SECURITY.md`](SECURITY.md).

## Contributing

Contributions are welcome! Read [`CONTRIBUTING.md`](CONTRIBUTING.md) and [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) first. In short: fork, branch, make a focused change, run the checks in the CI workflow locally, and open a pull request.

## License

Released under the [MIT License](LICENSE).
