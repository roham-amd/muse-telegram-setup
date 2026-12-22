<div align="center">

# Muse Telegram Setup

**Turn Telegram into the primary control panel for your Muse.**

Instant acknowledgements, cached menus, approvals, reminders, and chat management — powered by a Telegram bot, a Muse skill, and a Cloudflare Worker relay.

[![CI](https://github.com/roham-amd/muse-telegram-setup/actions/workflows/ci.yml/badge.svg)](https://github.com/roham-amd/muse-telegram-setup/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/roham-amd/muse-telegram-setup?display_name=tag)](https://github.com/roham-amd/muse-telegram-setup/releases/latest)
[![Node.js >=22.19](https://img.shields.io/badge/node-%3E%3D22.19-339933?logo=node.js&logoColor=white)](package.json)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)
[![Security Policy](https://img.shields.io/badge/security-policy-blue.svg)](SECURITY.md)

[Quick start](#quick-start) · [How it works](#how-it-works) · [Repository layout](#repository-layout) · [Daily commands](#daily-commands) · [Security](#security-model) · [Contributing](#contributing) · [فارسی](README.fa.md) · [Changelog](CHANGELOG.md)

</div>

---

## No-AI fast path

Deterministic actions — menu, help, status, pending choices, pause/resume, and
Telegram session management — are handled in the Cloudflare Worker before
queueing, so they are instant and spend no AI tokens. Structured intents
(decisions, `/newchat` first tasks, `/cancel` cleanup, and history deletion)
queue once for Muse. See `docs/NO_AI_ACTIONS.md`.

## Why this exists

A Telegram webhook can only be answered by the Worker that receives it, while Muse works on a one-minute schedule. Without a relay, every tap and message waits for the next Muse run.

This setup puts a small Cloudflare Worker in front of the bot:

- It **acknowledges instantly** with a typing indicator and a "Got it" card.
- It **serves cached Today and Tasks screens** the moment you tap a button, and renders Chats, Status, and Approvals directly from D1 without AI.
- It **queues updates in D1 with lease-based claims**, so Muse leases work with `claim`, acks processed keys with a claim token, and retries/dead-letters failures instead of duplicating or stranding them.
- It **queues outbound text and edits** through the Worker with idempotency keys, retries, and card edit supersede rules; Muse still sends media through the Telegram bot connector.
- It **runs a one-minute cron sweeper** that reaps expired leases, retries outbound items, updates stale/failed cards once, and purges retained rows.
- It **owns pause/resume** instantly on your private `/pause` and `/resume`, holding the backlog while paused while `/status` fast-paths.
- It **handles deterministic actions without AI** — menu, help, status, pending choices, and Telegram session management run in the Worker and never queue, with structured intents for decisions, first tasks, cancel cleanup, and history deletion.
- It **locks the bot to one owner** and verifies every webhook with a secret token.

The result is a Telegram-first Muse workflow that feels fast, while keeping secure Muse approvals, payments, and credential entry inside the Muse app.

## Features

- ⚡ **Instant relay** — Cloudflare Worker + D1 queue with lease claims, retries, and dead-lettering, installed on the free Cloudflare plan.
- 🛡️ **Reliable delivery** — atomic claim/ack/fail with claim-token fencing, lease renewal for long tasks, a one-minute Cron Trigger sweeper for stale cards, scheduled outbound, and cleanup, plus `/status` health without message text.
- 🩺 **Self-diagnosing** — `relay.py doctor` checks secrets presence, owner lock, schema/migration, cron heartbeat, bot identity, webhook URL, and bot commands without revealing values; finish with a live `/menu` tap.
- 🔎 **Traceable** — automatic `correlation_id` from `u:<update_id>:...` outbound keys, `relay.py trace u:<id>` timeline across queue/outbound/actions, worker version, pickup-latency metrics, and cron heartbeat in `/status`.
- 📒 **Action ledger** — `action-set`/`actions` records side effects keyed by update and action key (`started`, `succeeded`, `failed`, `unknown`) so recovery retries do not automatically repeat recorded side effects. This is a safety record, not a guarantee that external systems are exactly-once.
- 🩹 **Recovery buttons** — dead queue cards and dead/uncertain outbound notices get Retry, Details, and Discard buttons handled immediately by the Worker for the owner; recovery callbacks are never queued.
- 📤 **Durable outbound** — `text` and `edit` messages through the Worker outbound queue with idempotency keys and retries; text can be scheduled with `--send-at` so reminders fire from the Worker cron even while Muse is down; `--markdown` renders safe Telegram HTML. Media stays on the Telegram connector.
- ⏸️ **Worker-owned pause** — `/pause` and `/resume` are handled instantly by the Worker fast path and never queued; the backlog is held safely and `/status` fast-paths while paused.
- 🔒 **Owner lock** — only the authorized Telegram user ID can issue commands; other senders are politely refused.
- 🧠 **Muse skill** — UX rules, confirmations, action-ledger usage, cache handling, outbound usage, pause mirroring, chat management, and safety guidance.
- 💬 **Telegram chat sessions** — multiple named chats inside the bot, each with isolated history, managed from the `💬 Chats` button and `/chats` (new, switch, rename, archive/restore, delete with confirmation and queued history cleanup). A legacy `history.jsonl` moves into session 1; session metadata and pending choices sync to Worker D1 for the no-AI fast path.
- 🗂️ **Muse app chat management** — the existing `chat.*` chat list and controls stay available under the `Muse app chats` button and `/appchats`, `/appchat`, `/appsend`, `/appnew`, `/apprename`, `/apparchive`, `/apprestore`, `/appdelete`.
- 📎 **Rich input** — plain language, voice, photos, documents, video, location, and forwarded messages.
- ⏰ **Reminders and scheduled checks** — one-minute scheduled job template and Worker-cron scheduled outbound; reminders and replies use the outbound queue.
- ⚡ **Optional wake hook (Phase 2, opt-in)** — a 5-second Muse wake hook template plus 15-minute backstop schedule; off by default, with a hash-only wake key, burst damping, and a documented security exception.
- 👥 **Groups and channels** — minimal registry and `/tgchats` / `/tgchat` commands.
- 🔁 **Safe rollback** — one call tears down the webhook and restores direct polling.

## Quick start

> **Never paste a bot token, webhook secret, or relay key into any chat.** Enter secrets only on secure pages or in Cloudflare.

1. **Create a Telegram bot** with [@BotFather](https://t.me/BotFather) (`/newbot`) and keep the token private.
2. **Hand the package to your Muse.** Either attach this repository as a zip, or send your Muse the repository link, and paste [`PROMPT_FOR_YOUR_MUSE.md`](PROMPT_FOR_YOUR_MUSE.md) naming the release tag or commit to install (pin a version such as `v1.0.1`). It walks your Muse through installing the connectors and skill, registering credentials securely, and verifying the bot. Your Muse needs custom connectors/skills, secure credential entry, scheduled jobs, and chat tools; keep the Muse app for secure approvals, payments, and credential entry. Already running an older setup? Follow the upgrade path in [`SETUP.md`](SETUP.md#upgrading-or-replacing-an-existing-setup) instead — it preserves credentials, owner lock, history, and pending choices.
3. **Deploy the Cloudflare relay** following [`SETUP.md`](SETUP.md). CLI deploy requires Node.js 22.19+ and `OWNER_ID` in the environment; on the first CLI deploy run `npx cf deploy --secrets-file .dev.vars`, which creates Worker `roham-muse-relay`, D1 `roham-muse-queue`, binds `DB`, stores the secrets `BOT_TOKEN`, `WEBHOOK_SECRET`, `RELAY_API_KEY`, sets `OWNER_ID`, and adds the one-minute Cron Trigger `* * * * *`. Dashboard users paste `relay/worker.bundle.js` and create the D1 database, Worker, `DB` binding, secrets, `OWNER_ID` text variable, and Cron Trigger manually as listed in `SETUP.md`. The D1 schema migrates automatically on the first request.
4. **Give your Muse only the Worker URL.** It updates `YOUR_WORKER_HOST`, registers the relay credential, runs `/setup`, switches the scheduled job to claim/ack queue pickup with outbound replies, and runs `relay.py doctor` after the first cron tick (schema migrates automatically on the first request; the cron heartbeat needs up to a minute).
5. **Say `/menu` in Telegram** and tap a button to test the relay; confirm `relay.py doctor` is all green and `relay.py status` shows `worker_version: "1.0.1"` and a fresh `cron.last_run_at`.

Detailed, step-by-step instructions live in [`SETUP.md`](SETUP.md).

## How it works

```mermaid
sequenceDiagram
    participant U as You (Telegram)
    participant T as Telegram Bot API
    participant W as Cloudflare Worker
    participant D as D1 (queue, outbound, actions, cache, settings)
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
    Note over W,D: Worker cron (* * * * *) records heartbeat, reaps leases,<br/>delivers scheduled/retry outbound, sends stale/dead and recovery notices,<br/>and purges retained rows/actions.
```

### Latency budget

| Stage | Typical | Notes |
| --- | --- | --- |
| Webhook → immediate ack / cached screen | < 1 s | Worker inline. |
| Message → Muse pickup (no hook) | 0–60 s | One-minute scheduled run (default). |
| Message → Muse pickup (optional hook mode) | Single wake: 8.4 s hook → worker start, ~21 s hook → done (Phase 0) | Opt-in Phase 2 mode; default remains the one-minute job. 5 s `/wake-check` poll plus Muse wake time. Back-to-back wakes serialize (up to 97.8 s hook → start in Phase 0), so the hook template damps bursts to one wake per `MUSE_WAKE_MIN_INTERVAL_SECS` (default 20 s). |
| Agent thinking/tools | variable | The real bottleneck. |
| Outbound text/edit delivery | < 1 s typical; retries on transient failure | Worker sends inline; cron retries due items. |
| Scheduled outbound text | Due time + 0–60 s | Stored in `scheduled_for`; Worker cron delivers when due even while Muse is down. |
| Stale card notice | ~10 min | Sweeper, once per item; delivered on a later cron run. |
| Dead/failed recovery notice | Next cron run (~1 min) | Dead card buttons or outbound failure notice; buttons handled by Worker. |

### Optional wake hook mode (Phase 2, opt-in)

By default Muse polls the relay on a one-minute scheduled job. Optionally, you can enable a Muse wake hook (`templates/muse-queue-wake.sh`) that polls `POST /wake-check` every 5 seconds; when due pending work exists, the hook wakes a Muse worker that runs the same relay-mode job body on demand, and the scheduled job drops to a 15-minute backstop and approval-card notice check. Wake endpoints (`/wake-key`, `/wake-check`) are deployed with the Worker, but hook mode stays off until you register a wake key and enable the hook.

- **Security:** the hook has no connector credentials; the Worker stores only the wake key's SHA-256 hash in D1, the raw key lives in a mode-600 `~/workspace/telegram-bot/wake.key` file, and `/wake-check` returns only `{schema_version, wake}` — no message content, counts, claim, or ack. See [`SECURITY.md`](SECURITY.md) "Wake key exception".
- **Cost and risk:** 5-second polling is 17,280 Worker requests/day (~17.3% of the free 100,000/day quota) before other traffic; silent polls start no agent turns. Phase 0 latency and burst risk are in the table above; the template damps bursts using local hook state updated only on `"wake":true`.
- **Tradeoff:** approval notices may arrive up to 15 minutes late in hook mode because the backstop job runs every 15 minutes.
- **Registration:** `hooks.*` tools are available in the main Muse chat, not in the Telegram poll scheduled worker. Phase 0 confirmed `hooks.dry_run` exists and that hook state writes are skipped on dry runs; HTTPS reachability from the hook, the runtime helper argument signatures, and the dry-run environment variable name/semantics remain setup-time verification.
- **Setup and rollback:** key generation, hash-only registration, reachability check, `hooks.add`/`dry_run`/`enable`, and rollback (`hooks.disable`/`remove`, `relay.py wake-key-clear`, restore the one-minute job) are in [`SETUP.md`](SETUP.md) "Optional hook mode". The Phase 0 spike result and decision are in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) section 12.

### Components

| Component | Path | Responsibility |
| --- | --- | --- |
| Telegram bot connector | [`connectors/custom.telegram-bot/`](connectors/custom.telegram-bot/) | Descriptor, docs, and Python helper for the Bot API, including media upload/download. |
| Relay connector | [`connectors/custom.telegram-relay/`](connectors/custom.telegram-relay/) | Descriptor, docs, and Python helpers (`relay.py` with `relay_state.py`, `relay_markdown.py`, `relay_client.py`) for `claim`/`ack`/`fail`, `status`, `cache`, outbound, diagnostics, `wake-key`/`wake-key-clear`, `sync-sessions`/`sessions`, `sync-pending`/`pending`, and setup/teardown. |
| Muse skill | [`skill/telegram_bot_control/`](skill/telegram_bot_control/) | Operating rules: owner lock, UX, Telegram chat sessions, Muse app chats, confirmations, claims, outbound, pause mirroring, caching, safety. |
| Cloudflare Worker | [`relay/src/`](relay/src/), [`relay/worker.js`](relay/worker.js), [`relay/worker.bundle.js`](relay/worker.bundle.js) | Webhook verification, instant ack/menu, D1 queue/outbound/cache/settings/actions, pause flag, cron maintenance, hash-only wake key, doctor/trace/recovery endpoints (worker version `1.0.1`). |
| Templates | [`templates/`](templates/) | Bot commands, menu keyboards, state, pending actions, sessions helper (`sessions.py` + `sessions_store.py`), scheduled job, optional wake hook script. |
| Docs | [`docs/`](docs/) | Architecture, ADR, alternatives, demo, design specs, and release notes/changelog. |
| Tests | [`tests/`](tests/) | Offline Node Worker tests and Python connector/helper tests (including sessions helper). |

Architecture, queue state machine, outbound rules, schema, and endpoint
contracts are documented in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

### Telegram chat sessions

The owner's private Telegram chat holds switchable chats stored in
`~/workspace/telegram-bot/sessions.json`, with one JSONL history file per chat
under `~/workspace/telegram-bot/sessions/<id>.jsonl`. `templates/sessions.py`
with `templates/sessions_store.py` (installed alongside it in
`~/workspace/telegram-bot/`) manages the registry,
history paths, atomic writes, invariant checks, and migration of a legacy
`history.jsonl` into session 1 "Main". Each queued private message carries
`fastpath_session_id` captured at enqueue time; history rotation stays
read-last-50 / rewrite-to-200 above 1,000 lines. `💬 Chats` / `/chats` renders
from D1 in the Worker fast path with tap-first buttons (`sess:*` callbacks are
handled without AI; deletion queues `fastpath_session_delete` so Muse removes
the history file). Session metadata and chat-level pending choices sync through
`/sync/sessions` (merge-safe) and `/sync/pending`; `relay.py sessions --write`
and `pending --write` mirror them atomically.

## Repository layout

```text
.
├── PROMPT_FOR_YOUR_MUSE.md          # Paste this to your Muse to install everything
├── README.fa.md                     # Persian overview and quick start
├── CHANGELOG.md                     # Release history (v1.0.1)
├── SETUP.md                         # Complete setup, daily use, rollback, troubleshooting
├── SECURITY.md                      # Security policy, scope, and handling secrets
├── connectors/
│   ├── custom.telegram-bot/         # Bot API connector (doc, descriptor, helper)
│   └── custom.telegram-relay/       # Relay queue connector (doc, descriptor, helper)
├── docs/
│   ├── ARCHITECTURE.md              # Components, queue/outbound/pause/cron, schema, APIs
│   ├── ALTERNATIVES.md              # Deferred file-queue transport and R2 triggers
│   ├── DEMO.md                      # Free-plan walkthrough
│   └── adr/                         # Architecture decision records (0001, 0002)
├── cloudflare.config.ts             # cf Worker config (bindings, secrets, cron)
├── wrangler.config.ts               # Wrangler bundler settings for cf build/deploy
├── relay/
│   ├── worker.js                    # Modular Worker entry (tests and cf deploy)
│   ├── worker.bundle.js             # Generated single-file dashboard paste bundle
│   └── src/                         # Worker modules (router, queue, outbound, fast path, ...)
├── skill/
│   └── telegram_bot_control/        # Muse skill definition and instructions
├── templates/                       # Bot commands, menus, state, sessions.py + sessions_store.py, scheduled job, wake hook script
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
| `/today`, `/tasks`, `/chats`, `/pending`, `/status` | Cached status screens that refresh in the background. `/chats` lists Telegram chats (sessions). |
| `/newchat [Title] [\| first task]` | Start a new Telegram chat (default title `Chat <n>`) and make it active. |
| `/chat 1`, `/renamechat 1 \| New name` | Switch to or rename a Telegram chat. |
| `/archivechat 1`, `/restorechat 1`, `/deletechat 1` | Archive, restore, or delete a Telegram chat (delete asks for confirmation and is irreversible). |
| `/appchats`, `/appchat 1`, `/appsend 1 message` | Muse app chats: list, read recent messages, or send a message. |
| `/appnew Title`, `/apprename 1 \| New name` | Create a Muse app chat or rename one. |
| `/apparchive 1`, `/apprestore 1`, `/appdelete 1` | Archive, restore, or delete a Muse app chat (never the main chat). |
| `/tgchats`, `/tgchat 1` | List or inspect registered Telegram groups and channels. |
| `/pause`, `/resume`, `/help` | Pause handling, resume, or get help. |

The `💬 Chats` screen also opens `/appchats` through its `Muse app chats` button
and offers tap-first buttons for every Telegram chat and action.

Operational commands (`relay.py doctor`, `status`, `trace`, `actions`, `action-set`, `renew`, `markdown`, scheduled `outbound text --send-at`, and recovery buttons) are documented in [`SETUP.md`](SETUP.md#v12-operations-trace-and-recovery) and [`connectors/custom.telegram-relay/CONNECTOR.md`](connectors/custom.telegram-relay/CONNECTOR.md).

Plain language, voice notes, photos, documents, video, location shares, and forwarded messages are handled too.

## Security model

- **Single owner.** `OWNER_ID` and the state file lock the bot to one Telegram account. Messages from anyone else are ignored or privately refused.
- **Webhook verification.** The Worker rejects `/telegram` requests that lack the `X-Telegram-Bot-Api-Secret-Token` header. `/health` is the only unauthenticated read; all management endpoints require `Authorization: Bearer <RELAY_API_KEY>`, and the optional `/wake-check` wake endpoint requires the separate wake key header.
- **Authenticated control API.** `/queue`, `/claim`, `/renew`, `/ack`, `/fail`, `/cache`, `/outbound`, `/status`, `/doctor`, `/trace`, `/action`, `/actions`, `/sync/sessions`, `/sync/pending`, `/setup`, `/teardown`, and `/wake-key` require `Authorization: Bearer <RELAY_API_KEY>`. `/doctor` reports secret presence only, never values; `/status` omits message text; `/trace` and `/queue` return payload content and require bearer auth.
- **Recovery safety.** Dead queue cards and dead/uncertain outbound notices include Retry, Details, and Discard buttons; the Worker handles `rq:*`/`ro:*` callbacks only for the owner's private chat and never queues them. Queue retry is refused while the action ledger has `started`, `unknown`, or `succeeded` entries. The action ledger is a safety record and does not make external systems exactly-once; never store secrets in `detail` or trace metadata.
- **Optional wake key exception.** The optional wake hook runs without connector credentials; the Worker stores only the wake key's SHA-256 hash in D1, the raw key lives in a mode-600 workspace file and is sent only in `X-Muse-Wake-Key` over TLS to `/wake-check`, which returns only a wake yes/no boolean and cannot read, claim, or ack messages. `/wake-key` registration, rotation, and compromise response are in [`SECURITY.md`](SECURITY.md).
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
