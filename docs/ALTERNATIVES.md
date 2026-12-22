# Alternatives and future options

This document records options that were considered for the Telegram relay and
were either rejected for v1.1 or deferred as future work. The decisions and
their rationale are in
[`docs/adr/0001-keep-cloudflare-relay-and-upgrade-queue.md`](adr/0001-keep-cloudflare-relay-and-upgrade-queue.md);
the current design is described in [`docs/ARCHITECTURE.md`](ARCHITECTURE.md).

## 1. File-queue transport (deferred, P2)

**Credit.** The file-queue architecture document contributed the queue
engineering ideas that v1.1 borrows into the Cloudflare relay: explicit queue
states, retries with backoff, dead-lettering, idempotent handling, typed events,
and the "wake only when there is work" idea. It is also the right documented
answer for the **no-cloud / always-on-machine case**: a local file queue with a
grammY bot, a systemd service, and a `queue-wake.sh` loop is a coherent design
when the user has a shared always-on machine and deliberately does not want
Cloudflare.

**Why it is not v1.1.** The repo's v1.1 backbone stays Cloudflare Worker + D1,
which survives Muse VM replacement, works from anywhere without a second
long-running service, and keeps the single paste-deployable Worker with no
runtime dependencies. Implementing the file queue now would duplicate queue
logic across two runtimes and split the supported setup path.

**Future work: one product, two transports (P2).** If a no-cloud path is built
later, offer it as a second transport behind the **same event schema** (the
same `update_id`/payload/metadata shape and the same queue state/claim/ack/fail
semantics) rather than a fork of the product. The Muse skill and scheduled-job
flow should be able to target either transport through the same helper
interface. This remains documentation only in v1.1; no file-queue transport is
implemented.

## 2. R2 media storage (deferred; revisit triggers locked)

The locked media decision for v1.1 is **option 1**: text, edits, and reminders
go through the Worker outbound queue, while media (photos, documents, video,
audio, voice, animation) is sent through the Telegram bot connector. The
`outbound` table already carries media-ready columns (`payload_ref`, `sha256`,
`size`, `mime`, `caption`) so adding R2 delivery later would not require a
schema migration.

Rejected for now:

- **Option 2: R2 media bucket** — a new binding, setup steps, object lifecycle,
  and memory concerns for speculative infrastructure; media is generated while
  Muse is online anyway.
- **Option 3: direct multipart relay through the Worker without storage** —
  adds a hop without durability.

**Revisit R2 only if one of these triggers occurs:**

1. Media sends start failing in practice (connector reliability or size limits
   blocking real use).
2. Scheduled or retried media must go out while Muse is down.
3. Multiple Muse instances share one bot, so media can no longer be assumed to
   be generated and sent by the same online Muse run.

## 3. Muse wake hook (Phase 2, opt-in; Phase 0 GO)

Muse is triggered by a one-minute scheduled job by default, so pickup waits
0–60 seconds. A Muse `hooks.add` script polled every 5 seconds can ask the
Worker whether work is waiting using a hash-only wake key (`/wake-check`
returning only a boolean) and wake a worker sooner; in hook mode the scheduled
job runs every 15 minutes as a backstop.

This was **not** enabled in v1.1 Phase 1 because the hook mechanism was
unverified and hook-woken workers had been reported taking 3–4 minutes, which
would be worse than the one-minute job. A user-run Phase 0 spike (see
`docs/ARCHITECTURE.md` section 12 and the design spec section 11) returned
conditionally GO, so Phase 2 ships `/wake-key`, `/wake-check`, the hook script
template with burst damping, the 15-minute backstop variant, and the SECURITY
wake-key exception. Hook mode remains opt-in and off by default: the one-minute
scheduled job stays the default unless the owner registers a wake key and
enables the hook. Hook registration requires a `hooks.*`-capable Muse surface,
and setup verifies HTTPS reachability from the hook script to the Worker
because Phase 0 did not test it. Phase 0 confirmed `hooks.dry_run` exists and
skips hook state writes; the runtime helper argument signatures and the
dry-run environment variable name/semantics also remain setup-time verification
items.

## 4. Other rejected v1.1 options (summary)

- **Local grammY bot + systemd service + `queue-wake.sh` as the default** —
  rejected for v1.1; see the file-queue section above.
- **Immediate delete of acknowledged queue rows** — rejected; retaining `done`
  briefly enables idempotent ack retries, status counts, and latency data, with
  retention purge bounding D1 growth.
- **Claim/release churn for pause** — rejected; `/resume` could be buried behind
  a backlog larger than the claim limit. The Worker-owned pause flag with the
  fast path for `/status`, `/pause`, and `/resume` plus the paused-claim filter
  for legacy control rows keeps pause responsive.
- **Assuming the wake hook works without a spike** — rejected; see the
  conditional wake-hook section above.

## 5. Deferred beyond v1.2

v1.2 keeps the same free Worker + D1 plan and deliberately defers these items:

- **Priority lanes and cancel** — jumping button taps/commands ahead of long
  jobs and cooperative cancellation need Muse-side checkpoints; not a safe
  Worker-only change. Revisit with the skill/scheduler contract.
- **R2 media outbound** — remains behind the revisit triggers in section 2.
- **File-queue transport** — remains the no-cloud alternative in section 1.
- **Multi-user support** — the owner lock and single-owner state model remain.
- **Live wake-hook and live media verification** — require real Muse/Telegram
  credentials; v1.2 adds `doctor` visibility and keeps offline coverage, but
  does not claim live verification.
- **Notification/telemetry services** — `/status`, `/doctor`, `trace`, and
  recovery buttons use only the existing Worker, D1, and Telegram; no paid
  monitoring or queue service is added.
