# Changelog

All notable changes to Muse Telegram Setup are recorded here.

## Unreleased

### Changed

- Split the Cloudflare Worker into `relay/src/` modules with `relay/worker.js` as the source entry. Dashboard paste now uses the generated `relay/worker.bundle.js`. Maintainers can deploy with `npx cf deploy` using `cloudflare.config.ts`. A first CLI deploy of a new Worker uses `--secrets-file .dev.vars` because Cloudflare cannot attach secrets before the Worker exists.
- Switched `cloudflare.config.ts` to the current `cf` style: `cf-worker` entrypoint import, conditional `OWNER_ID` binding, Wrangler-bundler `wrangler.config.ts`, generated Worker types, and `cf dev` / `cf build` scripts.
- Split `relay/src/router.js` into `webhook.js`, `queue-routes.js`, `outbound-routes.js`, and `ops-routes.js`, and `relay/src/fastpath.js` into `fastpath-store.js`, `fastpath-cards.js`, `fastpath-actions.js`, and `fastpath-sync.js` so every module stays small and focused.
- Split the Muse-side helpers: `relay.py` now uses `relay_state.py`, `relay_markdown.py`, and `relay_client.py`; `sessions.py` now uses `sessions_store.py` (install both template files into `~/workspace/telegram-bot/`).
- `cloudflare.config.ts` now defaults to the live resource names `roham-muse-relay` / `roham-muse-queue` (override with `RELAY_WORKER_NAME` / `RELAY_D1_NAME`) and requires `OWNER_ID` for build/deploy so a deploy cannot silently drop the owner-lock binding. CI passes a dummy `OWNER_ID` for build checks.
- Added explicit `esbuild` devDependency and Node.js `>=22.19.0` engine; added CI smoke import of the generated paste bundle and updated setup/contributing/security docs.

### Added

- **No-AI fast path** — deterministic owner-private actions are handled in the
  Worker before queueing and do not wake an AI agent: `/menu`, `/start`,
  `/help`, `/status`, `/pending`, `/pause`, `/resume`, `/cancel`, Telegram
  session list/use/create/rename/archive/restore/delete-confirm, awaiting-input
  rename, and chat-level approve/deny/option decisions. Structured intents
  (`fastpath_decision`, `/newchat` first task, `fastpath_cancel`, and
  `fastpath_session_delete`) queue once for Muse. Sessions and pending choices
  live in D1 (`tg_sessions`, `tg_pending`, `tg_seen`,
  `tg_session_tombstones`) and sync through authenticated `/sync/sessions`
  (merge-safe, explicit `replace` when needed) and `/sync/pending` endpoints
  plus `relay.py sync-sessions|sessions|sync-pending|pending` commands with
  atomic local mirrors. See `docs/NO_AI_ACTIONS.md` for the implemented action
  map and roadmap.

- **Telegram chat sessions** — multiple named chats inside the bot, each with its
  own JSONL history (`sessions.json` + `sessions/<id>.jsonl` under
  `~/workspace/telegram-bot/`), managed by the stdlib helper
  `templates/sessions.py` (installed as `~/workspace/telegram-bot/sessions.py`).
  The `💬 Chats` button and `/chats` list Telegram chats with tap-first `sess:*`
  buttons for new, switch, rename, archive/restore, and delete with explicit
  confirmation; a legacy `history.jsonl` is migrated into session 1 "Main".
  The no-AI fast path above adds D1 metadata/pending sync and Worker handling.

### Changed

- `/chats`, `/chat`, `/newchat`, `/renamechat`, `/archivechat`, `/restorechat`,
  and `/deletechat` now manage Telegram sessions. Muse-app chats moved to
  `/appchats`, `/appchat`, `/appsend`, `/appnew`, `/apprename`, `/apparchive`,
  `/apprestore`, and `/appdelete`, plus the Chats screen's `Muse app chats`
  button.
- Skill, scheduled job, install prompt, README/SETUP/ARCHITECTURE docs updated
  for sessions, per-session history, and the `awaiting` input state; bot
  command descriptions updated.

## v1.2.0 — 2026-12-22

Operations, traceability, and recovery on the same free Cloudflare Worker + D1 plan.

### Added

- **Doctor and live smoke checklist** — authenticated `GET /doctor` and
  `relay.py doctor` check secret presence (never values), owner lock, schema and
  v1.2 migration readiness, cron heartbeat freshness (180 s), bot identity,
  webhook URL, and registered bot commands, plus manual `/menu` steps.
- **Metrics and heartbeat** — `/health` includes `worker_version: "1.2.0"`;
  `/status` adds `worker_version`, `cron {last_run_at, age_seconds, stale}`,
  `queue.pickup_latency_seconds {avg, max, samples}` (from new
  `first_claimed_at`), `outbound.discarded`, `outbound.due_retries`, and
  `actions {started, succeeded, failed, unknown}`.
- **Trace and correlation** — `GET /trace?key=u:<update_id>` and
  `relay.py trace u:<id>` return queue/outbound/action rows and an ordered
  timeline. Outbound keys shaped `u:<update_id>:...` automatically derive
  `correlation_id = u:<update_id>`.
- **Action ledger** — `actions` table, `POST /action`, `GET /actions`,
  `relay.py action-set`/`actions`, status counts, retention, and recovery retry
  blocking for `started`/`unknown`/`succeeded` entries.
- **Recovery buttons** — dead queue cards and new outbound failure notices
  include Retry, Details, and Discard inline buttons. Owner-private `rq:*`/`ro:*`
  callbacks are handled by the Worker (even while paused) and are never queued.
  Outbound items gain terminal status `discarded`; queue retry is refused when
  the action ledger has unresolved/succeeded entries.
- **Lease renewal** — `POST /renew` and `relay.py renew --token` with claim-token
  fencing and per-key results; skill/job guidance for long-running work.
- **Scheduled outbound** — optional `send_at` on text `POST /outbound` and
  `--send-at` on `relay.py outbound text`; stored in `scheduled_for` and
  delivered by the existing Worker cron even while Muse is down.
- **Markdown rendering** — `--markdown` on outbound text/edit plus
  `relay.py markdown --text/--file [--chunk-size N]` render headings, lists,
  blockquotes, fenced/inline code, links, emphasis, strikethrough, and simple
  tables to escaped Telegram HTML with chunk preview. Chunking splits on line
  boundaries, balances HTML tags, keeps entities atomic, and errors on a line
  that cannot fit; link URLs are never rewritten by emphasis markers.
- **Docs** — `README.fa.md` (Persian overview), `docs/DEMO.md`, ADR 0002,
  updated README/SETUP/SECURITY/ARCHITECTURE/ALTERNATIVES/connectors/skill/
  scheduled-job/PROMPT.

### Changed

- Relay helper User-Agent is `Muse-Telegram-Relay/1.2`; new CLI commands
  `doctor`, `trace`, `renew`, `action-set`, `actions`, `markdown`.
- Outbound item JSON adds `scheduled_for`, `next_attempt_at`, and `discarded_at`.
- Automatic, idempotent D1 migration runs once via `relay_v12_ready`; schema
  `schema_version` remains `1`.
- Cron maintenance records a heartbeat, delivers due scheduled outbound, sends
  at most 4 outbound recovery notices, and purges aged actions; the capped
  subrequest test remains under 50.
- Tests now cover migration, doctor, status metrics, trace/correlation, action
  ledger, scheduled outbound, Markdown rendering/chunking, renewal, recovery
  notices/callbacks, and Python CLI shapes (63 Node tests, 43 Python tests).

### Deferred

- R2 media bucket / Worker media uploads, local file-queue transport,
  multi-user support, priority lanes/cancel, and live verification of the
  optional wake hook and media connector (requires real credentials). See
  `docs/ALTERNATIVES.md`.

## v1.1.0 — 2026-12-22

Reliable queue foundation: D1 lease claims with claim-token fencing,
retry/backoff and dead-lettering, durable text/edit outbound with idempotency
and supersede keys, Worker-owned pause/resume, one-minute cron sweeper for
stale/dead card notices and retention, hash-only optional wake hook, and offline
Node/Python test suites.
