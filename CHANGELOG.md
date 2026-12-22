# Changelog

All notable changes to Muse Telegram Setup are recorded here.

## v1.0.1 - 2026-12-23

### Added

- **Any-Muse setup completeness** — requirements box (Muse capabilities, accounts, optional Node), repo-link-or-zip handoff with a pinned version, a complete placeholder substitution table, `templates/bot-profile.json` (description, short description, menu button), exact scheduled-job creation parameters with a full direct-polling job body, an upgrade/replace-existing-setup guide that preserves credentials, owner lock, history, and pending choices, secret-generation commands, and full-uninstall steps.

### Fixed

- **SETUP Step 4 order** — `relay.py doctor` now runs after relay `/setup` sets the webhook (doctor verifies the webhook URL, so it cannot pass before then on a fresh install).
- **Doc links** — installed-path references in the skill and connector docs are code paths instead of links that were broken on GitHub.

## v1.0.0 - 2026-12-23

Initial public release: a Telegram-first control panel for Muse with an instant Cloudflare Worker + D1 relay, no-AI fast path, switchable Telegram chat sessions, and offline-tested Python helpers and Muse skill.

### Added

- **Instant relay** — Cloudflare Worker + D1 queue with webhook verification, owner lock, cached screens, atomic lease claims with claim-token fencing, retries/backoff, dead-lettering, durable text/edit outbound with idempotency and supersede keys, Worker-owned pause/resume, one-minute cron maintenance, and an optional hash-only wake hook.
- **No-AI fast path** — deterministic owner-private actions (`/menu`, `/start`, `/help`, `/status`, `/pending`, `/pause`, `/resume`, `/cancel`, session management, approve/deny/option decisions) run in the Worker without queueing or spending AI tokens; structured intents queue once. Sessions and pending choices sync through `/sync/sessions` and `/sync/pending`.
- **Telegram chat sessions** — multiple named chats inside the bot, each with isolated JSONL history under `~/workspace/telegram-bot/`; tap-first Chats UI for new, switch, rename, archive/restore, and confirm-gated delete; Muse app chats moved to `/app*` commands and the `Muse app chats` button. Helpers: `sessions.py` + `sessions_store.py`.
- **Operations and recovery** — `/health`, `/status` metrics with cron heartbeat, `/doctor` + `relay.py doctor`, `/trace` + correlation IDs, action ledger (`/action`, `/actions`, `action-set`), Retry/Details/Discard recovery buttons on dead/uncertain items, lease renewal, scheduled outbound text (`--send-at`), and Markdown-to-Telegram-HTML rendering/chunking.
- **Muse integration** — skill rules, scheduled job template, install prompt, connector descriptors/docs, and optional wake hook script.
- **Docs** — README (English + Persian), SETUP, SECURITY, ARCHITECTURE, DEMO, ALTERNATIVES, ADRs, NO_AI_ACTIONS, CONTRIBUTING, CODE_OF_CONDUCT, issue/PR templates, and Dependabot config.

### Changed

- **Modular Worker** — `relay/src/` split into focused modules (`router`, `webhook`, route groups, `fastpath-*`, `queue`, `outbound`, `maintenance`, `schema`, `ops`, `recovery`, `telegram`, `cache`, `settings`, `config`, `util`); `relay/worker.js` is the test/CLI entry and `relay/worker.bundle.js` is the generated single-file dashboard paste bundle.
- **Cloudflare CLI deploy** — `cloudflare.config.ts` targets `roham-muse-relay` / `roham-muse-queue` by default (overridable with `RELAY_WORKER_NAME` / `RELAY_D1_NAME`), declares the `DB` binding, three secrets, and cron trigger, and requires `OWNER_ID` from the environment or gitignored `.env` (fails fast if missing). `npm run deploy` / `deploy:first` / `deploy:dry-run` wrap `cf`.
- **Offline tests and CI** — 79 Node Worker tests and 69 Python helper tests; CI validates Python syntax/tests, bundle drift and smoke import, Worker tests, `cf workers types` / `cf build` / `cf deploy --dry-run`, JSON/YAML, and committed secrets.
- **Tooling** — Node.js >= 22.19, explicit `cf`, `wrangler`, and `esbuild` dev dependencies, and `npm ci` lockfile.

### Deferred

- R2 media bucket / Worker media uploads, local file-queue transport, multi-user support, priority lanes/cancel, and live verification of the optional wake hook and media connector (requires real credentials). See `docs/ALTERNATIVES.md`.
