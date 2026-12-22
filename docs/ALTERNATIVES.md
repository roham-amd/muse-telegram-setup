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

## 3. Muse wake hook (conditional Phase 2, pending spike)

Muse is triggered by a one-minute scheduled job today, so pickup waits 0–60
seconds. A Muse `hooks.add` script polled every 5 seconds could ask the Worker
whether work is waiting using a hash-only wake key (`/wake-check` returning only
a boolean) and wake a worker sooner; the scheduled job would then run every 15
minutes as a backstop.

This was **not** enabled in v1.1 Phase 1 because the hook mechanism is
unverified and hook-woken workers have been reported taking 3–4 minutes, which
would be worse than the one-minute job. A user-run Phase 0 spike (see
`docs/ARCHITECTURE.md` section 12 and the design spec section 11) decides go or
no-go:

- **Go:** hook reliably wakes, latency is acceptable (under about 60 seconds,
  ideally 5–10 seconds), or saved agent runs are worth more than speed (5-second
  polling is 17,280 requests/day, about 17.3% of the free 100k/day quota before
  other traffic). Only then ship `/wake-key`, `/wake-check`, the hook script
  template, the 15-minute backstop, and the SECURITY wake-key exception.
- **No-go:** keep the one-minute job and ship no enabled wake code.

As of Phase 1, wake endpoints are not shipped or active.

## 4. Other rejected v1.1 options (summary)

- **Local grammY bot + systemd service + `queue-wake.sh` as the default** —
  rejected for v1.1; see the file-queue section above.
- **Immediate delete of acknowledged queue rows** — rejected; retaining `done`
  briefly enables idempotent ack retries, status counts, and latency data, with
  retention purge bounding D1 growth.
- **Claim/release churn for pause** — rejected; `/resume` could be buried behind
  a backlog larger than the claim limit. The Worker-owned pause flag with a
  paused claim filter keeps control commands claimable.
- **Assuming the wake hook works without a spike** — rejected; see the
  conditional wake-hook section above.
