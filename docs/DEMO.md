# v1.2 Free-Plan Demo

A short walkthrough of the v1.2 operations, traceability, and recovery features
using only the free Cloudflare Worker + D1 plan and local tooling. No paid
service, R2 bucket, or new dependency is needed. Never paste tokens, keys, or
claim tokens into chat or logs.

## 1. Run the offline proof locally

```bash
npm test
python -m unittest discover -s tests/python -v
```

Expected: all Node Worker tests and Python connector/helper tests pass. The
Node suite includes a maintenance-budget test that keeps a capped cron run
under 50 D1/Telegram subrequests.

## 2. Deploy and run the doctor

After following [`SETUP.md`](../SETUP.md) through the Worker, D1 binding,
secrets, `* * * * *` Cron Trigger, and `relay.py setup`:

1. Wait up to one minute for the first cron tick so `cron_last_run_at` exists.
2. Run:

```bash
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py doctor
```

Expected JSON has `worker_version: "1.2.0"`, `ok: true`, and all checks true:
`secrets`, `owner_lock`, `schema`, `cron`, `bot_token`, `webhook`, `bot_commands`.
The response never contains secret values.

3. Send `/menu` in Telegram and tap a button. This is the live end-to-end step
   `doctor` returns under `manual_steps`.

## 3. Status, metrics, and trace

```bash
relay.py status
```

Look for:

- `worker_version: "1.2.0"`
- `cron.last_run_at` within the last ~3 minutes and `cron.stale: false`
- `queue.pickup_latency_seconds`, `outbound.discarded`, `outbound.due_retries`
- `actions` counts
- no message text in `/status`

Send a harmless message to the bot, let Muse claim it, then inspect:

```bash
relay.py trace u:<update_id>
```

The timeline shows received → claimed → correlated outbound
(`u:<update_id>:final` derives `correlation_id = u:<update_id>`) → actions.

## 4. Scheduled outbound while Muse is offline

Queue a reminder for a near-future time (UTC ISO):

```bash
relay.py outbound text \
  --idempotency-key reminder:demo-1 \
  --text "⏰ Free-plan scheduled reminder" \
  --send-at 2026-12-23T09:00:00Z
```

Expected immediately: `status: "pending"`, `scheduled_for` and `next_attempt_at`
set, no early Telegram call. After that time, the Worker cron delivers it within
about a minute even if Muse is offline. A duplicate with the same idempotency
key returns the existing item.

## 5. Action ledger and recovery buttons

For a side effect outside the Worker (email, purchase, message to another
person), the skill checks the ledger first:

```bash
relay.py actions --update-id <update_id> --key send-email
relay.py action-set --update-id <update_id> --key send-email --status started --detail "prepared"
# perform the action only if no started/unknown/succeeded entry existed
relay.py action-set --update-id <update_id> --key send-email --status succeeded --detail "msg-1"
```

Then view the combined trail:

```bash
relay.py trace u:<update_id>
```

To see recovery UI in a test deployment, make a harmless outbound fail (for
example an invalid chat id through an authorized test or a temporary Telegram
error). Dead queue cards and dead/uncertain outbound notices arrive with
**Retry**, **Details**, and **Discard** buttons:

- **Details** sends status/attempts/error/ledger entries without the message body.
- **Retry** on a dead queue item is refused while ledger entries are
  `started`/`unknown`/`succeeded`; otherwise it re-queues the item. Retrying an
  `uncertain` outbound text may duplicate it.
- **Discard** marks a queue item done or an outbound item `discarded`.

Recovery callbacks work only for the owner's private chat, are handled directly
by the Worker, are never queued, and still work while paused.

## 6. Long work and rich replies

- Before the 30-minute claim lease expires, a long Muse run can call:

```bash
relay.py renew --token <claim_token>
```

and inspect `renewed`/`rejected` (a stale token gets `wrong_lease`).

- Render Markdown safely:

```bash
relay.py markdown --text '## Title

- **bold** and `code`

| A | B |
| --- | --- |
| 1 | 2 |'
```

Use `relay.py outbound text|edit ... --markdown` for messages up to 4096
characters, or `relay.py markdown --file answer.md --chunk-size 4096` to preview
`chunks` for long answers. Chunks split only on line boundaries, keep HTML tags
balanced and entities atomic, and report an error if a single line cannot fit
(shorten that line in the source Markdown). Media still goes through the
Telegram bot connector.

## 7. Still deferred

R2 media storage, local file-queue transport, multi-user support, priority
lanes/cancel, and live verification of the optional wake hook/media connector
with real credentials are intentionally not part of this free-plan demo. See
[`ALTERNATIVES.md`](ALTERNATIVES.md).
