# ADR 0002: Operations, traceability, and recovery on the free plan

- Status: Accepted
- Date: 2026-12-22
- Deciders: repo maintainer and implementation review
- Architecture: [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md)
- Changelog: [`CHANGELOG.md`](../../CHANGELOG.md)

## Context

The queue reliability work (lease claims, retries, dead-lettering, outbound
text/edit, pause, cron, optional wake hook) gave the relay durable work
handling, but operators still had to guess why something failed and had no
in-Telegram way to act on dead work. The
free Cloudflare plan (100,000 Worker requests/day, 50 subrequests per
invocation, no new paid services) remains a hard constraint.

## Decision

1. **Add a doctor endpoint + `relay.py doctor`** that reports secret presence
   (never values), owner lock, schema/migration readiness, cron heartbeat
   freshness, Telegram bot identity, webhook URL, and registered commands, with
   manual steps for the live `/menu` tap test.
2. **Extend `/status` and `/health`** with worker version `1.0.0`, a persisted
   cron heartbeat, pickup latency from `first_claimed_at`, outbound due/discard
   counts, and action-ledger counts. No message text in `/status`.
3. **Add trace/correlation**: derive `correlation_id = u:<update_id>` from
   `u:<update_id>:...` outbound idempotency keys; expose bearer-only
   `GET /trace?key=u:<id>` and `relay.py trace` with a queue/outbound/action
   timeline.
4. **Add an action ledger** keyed by `(update_id, action_key)` with statuses
   `started`, `succeeded`, `failed`, `unknown`, optional detail, retention, and
   API/CLI. Recovery retry of a queue item is refused while a `started`,
   `unknown`, or `succeeded` entry exists. The docs state that this is not a
   guarantee of exactly-once external effects.
5. **Add recovery buttons and notices**: dead queue card edits and outbound
   failure notices get Retry/Details/Discard buttons (`rq:*`/`ro:*`). The
   Worker handles owner-private callbacks before queue insertion (even while
   paused) and never queues them. Outbound gains terminal status `discarded`;
   recovery notices are excluded from generating further notices.
6. **Add lease renewal**, **scheduled outbound text** (`send_at`/`--send-at` via
   the existing cron), and **Markdown-to-Telegram-HTML** conversion (`--markdown`
   and `relay.py markdown` chunks).
7. **Defer** R2 media, local file-queue transport, multi-user support, priority
   lanes/cancel, and live wake-hook/media verification; document them in
   `docs/ALTERNATIVES.md` and `SETUP.md`.

All schema changes migrate idempotently via `relay_v12_ready` while API
`schema_version` stays `1`. The Worker is authored as modules and bundled for
deployment, with a dependency-free runtime on the free plan.

## Consequences

### Positive

- Setup problems become self-diagnosing without exposing secrets, and cron
  silence is visible in both `doctor` and `/status`.
- Operators can inspect a request end-to-end and recover dead work from
  Telegram instead of writing SQL or manually replaying.
- Side effects outside the Worker can be recorded and protected from automatic
  retry, and long tasks can refresh leases safely.
- Reminders and rich text become durable/free-plan-friendly without new
  infrastructure, while the maintenance budget stays under 50 subrequests.

### Tradeoffs / risks

- The action ledger needs disciplined skill usage; it cannot make arbitrary
  external systems exactly-once. Ambiguous actions must be confirmed manually.
- Explicit retry of an `uncertain` text may duplicate it; the UI warns and
  requires the owner's deliberate tap.
- Doctor cannot verify Cloudflare dashboard configuration directly (for example
  a missing Cron Trigger is detected as a missing/stale heartbeat), and still
  needs a manual `/menu` tap test.
- Recovery notices add bounded cron work (cap 4) and D1 rows; retention bounds
  growth.
- Deferred features remain deferred until their revisit triggers are met.

## Alternatives considered

- **Rebuild as a file-queue/local bot or grammY/systemd service** — rejected; it
  would trade free-plan portability and VM-replacement resilience for local
  operational overhead.
- **R2 media queue now** — rejected; media is still sent while Muse is online
  and the revisit triggers in `docs/ALTERNATIVES.md` are not met.
- **Priority lanes and cooperative cancel in this release** — rejected for scope; it
  needs Muse-side checkpoints and a scheduler contract.
- **New paid observability/alerting/queue services** — rejected; `/status`,
  `doctor`, `trace`, and recovery buttons use the existing free Worker/D1 and
  Telegram.
- **Trust caller `retryable` flags for action recovery** — rejected; the action
  ledger's explicit states gate automatic replay instead.
