# ADR 0001: Keep the Cloudflare relay and upgrade its queue

- Status: Accepted
- Date: 2026-12-22
- Deciders: repo maintainer and v1.1 design review
- Design spec: [`docs/superpowers/specs/2026-12-22-queue-reliability-design.md`](../superpowers/specs/2026-12-22-queue-reliability-design.md)
- Architecture: [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md)
- Alternatives: [`docs/ALTERNATIVES.md`](../ALTERNATIVES.md)

## Context

The project relays Telegram updates through a single Cloudflare Worker and D1
database. The Worker acknowledges instantly, serves cached screens, locks the
bot to one owner, and queues updates for Muse's scheduled job to pick up. The
existing queue was a simple pending-row list read through `/queue`; it had no
lease claims, no retry/dead-letter path, no cron maintenance, no durable
outbound queue, and no Worker-owned pause state. That left duplicate processing
possible across overlapping Muse runs, allowed a crashed run to strand updates,
and left outbound edits/sends without retries or idempotency.

A separate file-queue architecture document proposed a grammY/TypeScript bot,
systemd service, local folders, and a queue-wake script. Its queue engineering
ideas (state transitions, retries, dead-lettering, typed events, wake-only-when-
work-exists) are valuable, but its runtime needs an always-on machine and a
second long-running service, and it loses the repo's portability and
VM-replacement resilience.

Constraints: stay deployable by pasting one ES module into the Cloudflare
dashboard; no runtime dependencies; no R2 binding or Worker media uploads in
v1.1; stay inside the Cloudflare free plan (100,000 Worker requests/day, 50
subrequests per Worker request); keep the single-owner security model; no
secrets in the repo, logs, or chat. Muse is triggered by a one-minute scheduled
job today; the Worker cannot call into Muse, and the only possible faster
trigger is Muse's unverified hook mechanism.

## Decision

1. **Keep the Cloudflare Worker + D1 backbone.** Extend the existing Worker and
   D1 tables rather than replacing them with grammY/systemd/local folders or
   adding another service. The Worker remains a single paste-deployable ES
   module with no imports or runtime dependencies.
2. **Add lease-based D1 queue claims.** Queue rows carry `pending` / `claimed` /
   `done` / `dead` statuses, claim tokens, leases, attempts, backoff, and
   structured errors. `POST /claim` uses one atomic conditional
   `UPDATE ... RETURNING`; `POST /ack` and `POST /fail` are fenced by status and
   claim token, return HTTP 200 with authoritative per-key results, and never
   loop one query per key. Migration is automatic and idempotent on first
   request for fresh and already-deployed v1 databases (including a
   `queue_dead_at_v1` marker).
3. **Add a durable outbound text/edit queue with media option 1.** Text and
   edit items go through the Worker with idempotency keys, delivery leases,
   retry/backoff, edit supersede keys, `already_applied` for the narrow
   "message is not modified" edit 400, and `uncertain` for ambiguous text sends.
   Media stays on the Telegram bot connector in v1.1; the outbound schema
   already carries media columns so R2 could be added later without migration.
4. **Make pause Worker-owned.** The Worker toggles `settings.paused` instantly
   on the owner's private `/pause` and `/resume` webhook updates, holds the
   backlog without consuming attempts, sends one notice per pause episode, lets
   `/claim` return only owner private `/resume` and `/status` while paused, fails
   closed with 503 if the pause flag cannot be read, and applies stale-notice
   grace after resume.
5. **Make the wake hook conditional Phase 2.** Run a Phase 0 Muse hook spike
   first. Only on a go decision (reliable wake and acceptable latency, or saved
   agent runs worth the tradeoff) ship the hash-only wake key endpoints, hook
   script template, and 15-minute backstop schedule. Otherwise keep the
   one-minute scheduled job and ship no enabled wake code.
6. **Defer the local file-queue transport (P2).** Do not build a file-queue
   transport in v1.1. Record it in `docs/ALTERNATIVES.md` as future work for
   users who refuse Cloudflare, ideally behind the same event schema as a
   second transport in one product.
7. **Run cron maintenance from `scheduled()`.** A one-minute Cloudflare Cron
   Trigger reaps expired queue/outbound leases, delivers due outbound items
   within a fixed subrequest budget, enqueues stale/dead card notices through
   the outbound queue, and purges retained rows and expired cache. Cron makes
   no direct Telegram card-update calls outside the outbound queue; sweeper
   edits are enqueued as outbound items and delivered through the same
   outbound delivery path (as are due retries).

## Consequences

### Positive

- Overlapping Muse runs cannot claim the same update; a stale or crashed run
  cannot ack/fail a row reclaimed by another token.
- Crashed or stalled work is retried with backoff and surfaced, not silently
  stuck. Users get at most one stale or failure card notice per item through
  the same retryable outbound path even while Muse is down.
- Outbound text, edits, and reminders are durable and idempotent; newer edits
  supersede pending older edits on the same card, and a sweeper notice never
  overwrites a delivered or pending API result.
- Pause/resume works instantly even while Muse is down and cannot be buried
  behind a backlog.
- The relay still survives Muse VM replacement and stays on the Cloudflare free
  plan; single-file paste deployment is preserved.

### Tradeoffs and risks

- Without the hook, pickup still waits for the next one-minute scheduled run.
- The Worker cannot make remote calls to Muse; any faster wake depends on an
  external hook that is opt-in and off by default, and may be slower than the
  one-minute job. Hook registration requires a `hooks.*`-capable surface;
  HTTPS reachability from the hook, the runtime helper argument signatures, and
  the dry-run environment variable name/semantics remain setup-time verification
  (Phase 0 confirmed `hooks.dry_run` exists and skips hook state writes).
- Text sends are at-least-once for definitive Telegram errors; ambiguous
  network failures park as `uncertain` and need an explicit new send, and a
  Worker crash between Telegram accepting a message and D1 recording delivery
  can still produce a retry duplicate.
- Maintenance uses fixed candidate/delivery caps (4 each) to stay under 50
  subrequests; large backlogs drain over several cron runs and notices may be
  delayed.
- Live media connector upload/download verification still requires real bot
  credentials and is pending; media remains a connector operation rather than a
  Worker-queued operation.
- D1 remains the scaling and availability boundary; the wake hook, R2 media,
  and file-queue transport are deliberately left out until their revisit
  triggers are met.

### Follow-ups

- Record the Phase 0 hook spike result and go/no-go in
  `docs/ARCHITECTURE.md`; on go, ship Phase 2 endpoints, hook template,
  SECURITY wake-key exception, and tests.
- Complete live media verification with real credentials and record the date,
  sizes, and observed Telegram limits in
  `connectors/custom.telegram-bot/CONNECTOR.md`.
- Revisit R2 media and the file-queue transport only under the triggers in
  `docs/ALTERNATIVES.md`.

## Alternatives considered

- **Local file queue with grammY bot + systemd + `queue-wake.sh`** — rejected
  for v1.1; needs a shared always-on machine and a second long-running service,
  and loses portability. Its queue engineering ideas were borrowed instead, and
  it remains future work behind the same event schema.
- **R2 media bucket (option 2)** — rejected for v1.1; adds a binding, setup,
  lifecycle, and memory concerns for speculative infrastructure. Media is
  generated while Muse is online anyway.
- **Direct multipart relay through the Worker without storage (option 3)** —
  rejected; adds a hop without durability.
- **Immediate delete on ack** — rejected; loses idempotent ack retries and
  status/latency data. Retaining `done` briefly and purging by retention gives
  both single-query ack and bounded D1 growth.
- **Claim/release churn for pause (option B)** — rejected; `/resume` could be
  buried behind a backlog larger than the claim limit. Pause-filtered SQL keeps
  control commands claimable.
- **Assume the Muse hook works and ship wake in v1.1** — rejected; hooks are
  unverified and reported wake latency (3–4 minutes) could be worse than the
  one-minute job.
