# Muse + personal Telegram bot + instant relay — complete setup

End state: Telegram is your main Muse controller. A Cloudflare relay receives the Telegram webhook, acknowledges you instantly with typing, a "Got it" card, and a no-AI fast path for menu, help, status, pending choices, pause/resume, and Telegram session management; Today/Tasks use cached screens and Chats/Status/Approvals render from D1. Muse's one-minute scheduled job leases updates with `claim`, does the work, sends edits/replies through the outbound queue, and acks with the claim token. A one-minute Cron Trigger on the Worker reaps expired leases, retries outbound items, sends stale/failure card notices once, and purges old rows. The relay adds a health `doctor`, `/health` and `/status` metrics/worker version, end-to-end `trace`, an action ledger for side effects, Retry/Details/Discard recovery buttons on failure cards, lease renewal, scheduled outbound text, and Markdown-to-Telegram-HTML rendering — all on the free Cloudflare Worker + D1 plan. Chat management, Approve/Deny buttons, approval notices, voice/photo/document handling, reminders, and group/channel management work from Telegram. Secure Muse approval cards, payments, and credential entry still need the Muse app.

## Requirements

- **A Muse with:** a workspace with file tools, custom connectors and skills (`~/workspace/custom-connectors/`, `~/workspace/custom-skills/`), the secure credential-entry flow, scheduled jobs (cron), and chat tools for Muse app chat management. The optional wake hook additionally needs a surface that exposes `hooks.*` (main chat, not the scheduled poll worker). Keep the Muse app installed for secure approval cards, payments, and credential entry.
- **Accounts:** Telegram (to create the bot with @BotFather) and a free Cloudflare account (Worker + D1). First-time Cloudflare users may be asked to choose a `workers.dev` subdomain during their first Worker deploy; that subdomain becomes part of the Worker URL.
- **Optional, CLI deploy only:** Node.js 22.19+ on the computer where you run `npx cf deploy`. The dashboard deploy path needs no local tooling.
- **How to hand this to your Muse:** either attach this repository as a zip, or send your Muse the repository link plus `PROMPT_FOR_YOUR_MUSE.md` and tell it which release tag or commit to install (pin a version, for example `v1.0.1`, rather than an unpinned moving branch). Your Muse clones/downloads that exact version, reads `SETUP.md`, and asks you only for the steps only you can do.

## What is in this package

- `PROMPT_FOR_YOUR_MUSE.md` — paste this to your Muse with this zip attached. It tells your Muse exactly how to install and verify everything.
- `connectors/custom.telegram-bot/` — Telegram Bot API connector doc, descriptor, and Python helper (media upload/download).
- `connectors/custom.telegram-relay/` - relay queue connector doc, descriptor, and Python helpers (`bin/relay.py` entry plus `relay_state.py`, `relay_markdown.py`, `relay_client.py`). Replace `YOUR_WORKER_HOST` in `bin/relay.py` and `CONNECTOR.md` with your Worker host after deploying.
- `skill/telegram_bot_control/` — the Muse skill with owner-lock, UX, Telegram chat sessions (history routing, Chats screen, commands, callbacks, awaiting input), Muse app chats, confirmations, claims, outbound, pause mirroring, cache, and safety rules.
- `relay/src/` — Cloudflare Worker modules. `relay/worker.js` is the source entry. Dashboard paste uses the generated single file `relay/worker.bundle.js`.
- `templates/` - state, pending actions, `sessions.py` (Telegram chat session helper) with `sessions_store.py`, bot commands, bot profile texts (`bot-profile.json`: description, short description, menu button), menu keyboards, the scheduled job body (one-minute default, 15-minute hook-mode backstop), and the optional wake hook script template `templates/muse-queue-wake.sh`.
- `docs/` — architecture, decision records (0001, 0002), alternatives, demo, and the design specs.
- `tests/` — offline Worker and Python tests.

No secrets, tokens, chat history, or personal IDs are included. Never paste a bot token, webhook secret, relay key, or claim token into any chat.

### Placeholders your Muse replaces during install

The package ships placeholders only. During install your Muse replaces **every** occurrence in the installed copies (never in a way that commits personal values back to a public repo):

| Placeholder | Replace with | Where it appears |
| --- | --- | --- |
| `YOUR_BOT_USERNAME` | Your bot username without `@` | `connectors/custom.telegram-bot/connector.yaml`, `connectors/custom.telegram-bot/CONNECTOR.md`, `connectors/custom.telegram-relay/CONNECTOR.md`, `skill/telegram_bot_control/skill.yaml`, `templates/state.json` (`bot_username`) |
| `YOUR_TELEGRAM_USERNAME` | Your Telegram username without `@` | `templates/state.json` (`authorized_username`, filled at owner lock) |
| `YOUR_WORKER_HOST` | Your Worker host, no scheme (for example `muse-telegram-relay.<your-subdomain>.workers.dev`) | `connectors/custom.telegram-relay/bin/relay.py`, `connectors/custom.telegram-relay/CONNECTOR.md`, `templates/muse-queue-wake.sh` (hook mode only) |

After installing, your Muse verifies no `YOUR_` placeholder remains in the installed connector, skill, helper, or state files.

## Step 1 — Create the Telegram bot

1. In Telegram, open @BotFather and send `/newbot`.
2. Choose a display name, for example `Your Muse`, and a unique username ending in `bot`.
3. BotFather gives you a token. Keep it only for secure entry pages and Cloudflare secrets. If you ever paste it in a chat, revoke it with `/revoke` and generate a new one.
4. Optional in BotFather: set a profile photo and description. Leave inline mode off and group privacy on unless you specifically want group reading.

## Step 2 — Connect the bot to Muse

Give this zip to your Muse with `PROMPT_FOR_YOUR_MUSE.md`. Your Muse will:

1. Install the connector and skill files into `~/workspace/custom-connectors/` and `~/workspace/custom-skills/`. Create `~/workspace/telegram-bot/` from `templates/state.json` and `templates/pending_actions.json`, copy `templates/sessions.py` and `templates/sessions_store.py` to `~/workspace/telegram-bot/`, and run `python3 ~/workspace/telegram-bot/sessions.py show` once to create Telegram session 1 "Main" (a legacy `history.jsonl` is moved into `sessions/s1.jsonl`).
2. Register the Telegram credential through Muse's secure connection flow:
   - provider: `telegram-bot`
   - auth scheme: `api_key`
   - placement: `url_path_segment:/bot{}`
   - API host: `api.telegram.org`
   - You enter only the raw BotFather token, in `numbers:secret` shape, with no `bot` prefix, spaces, or quotes, on the secure page.
3. Verify with `getMe` and `getWebhookInfo`.
4. Ask you to send `/start` to your bot, read that update, and lock command access to your Telegram user ID in `~/workspace/telegram-bot/state.json`.
5. Set bot commands (`setMyCommands` from `templates/bot-commands.json`), description and short description (`setMyDescription` / `setMyShortDescription` and the commands menu button from `templates/bot-profile.json`), main menu, and persistent quick-action keyboard using `templates/menu-keyboards.json`. Send a test message in Telegram.
6. Create the one-minute scheduled check using `templates/scheduled-job.md` — it gives the exact job parameters (id `telegram-bot-poll`, title, 1-minute interval in your timezone, delivery to the setup chat, owner) and both job bodies: start with the direct-polling body, then switch to the relay-mode body in Step 4. Your Muse also records in its memory that Telegram is your primary interface, so questions, choices, confirmations, results, reminders, and follow-ups stay in Telegram and only secure approvals, payments, and credential entry use the Muse app.

At this point Telegram already works, with up to about a minute of delay before Muse starts. After the relay is deployed (Step 4), the scheduled job switches to `claim`/`ack`/`fail` with outbound replies.

## Step 3 — Deploy the Cloudflare instant relay

Free Cloudflare plan is enough. Prefer the Cloudflare CLI (`cf`) when Node.js 22.19 or newer is available. Dashboard paste remains supported with the generated bundle.

### CLI deploy (recommended)

1. Install Node.js 22.19 or newer, then from the repository root run `npm install`. The project is configured with `cloudflare.config.ts` and the Wrangler bundler in `wrangler.config.ts`. Worker and D1 names default to `roham-muse-relay` and `roham-muse-queue`; these are just resource names inside **your own** Cloudflare account, so they work as-is for anyone, and you can override them with `RELAY_WORKER_NAME` and `RELAY_D1_NAME` (for example `muse-telegram-relay` / `muse-telegram-queue`). Existing installs must keep their current names or set those overrides to them — deploying under a different name creates a new Worker/D1 instead of updating the live one.
2. Sign in: `npx cf auth login`.
3. Set the owner id only outside git or chat. It is required for every `cf` command that loads the project config (`cf build`, `cf deploy`, `cf workers types`); the config fails fast if it is missing. Either set it in the environment (bash/zsh: `export OWNER_ID="<your numeric Telegram user ID>"`; PowerShell: `$env:OWNER_ID = "<your numeric Telegram user ID>"`) or put `OWNER_ID=<your numeric Telegram user ID>` in a gitignored `.env` file at the repository root (process environment values take precedence).
4. Copy `.dev.vars.example` to gitignored `.dev.vars`. Fill `BOT_TOKEN` (from BotFather), and generate `WEBHOOK_SECRET` and `RELAY_API_KEY` as two different random values, for example `openssl rand -hex 32` twice, or `python3 -c "import secrets; print(secrets.token_hex(32))"` twice. Save `RELAY_API_KEY` in your password manager — you will enter the same value on Muse's secure page in Step 4. Never commit `.dev.vars` and never paste those values into chat.
5. First deploy of a new Worker: `npx cf deploy --secrets-file .dev.vars`. Cloudflare cannot attach secrets to a Worker that does not exist yet, so the first upload must include the secrets file. This creates Worker `roham-muse-relay`, binds D1 `DB` to database `roham-muse-queue` (creating the database if needed), stores the three secrets, sets `OWNER_ID`, and sets the Cron Trigger `* * * * *`.
6. Later deploys: `npx cf deploy` with `OWNER_ID` still available (environment or `.env`). Secrets already stored in Cloudflare are preserved and `OWNER_ID` stays declared. Rotate a secret on an existing Worker with `npx cf workers secrets update BOT_TOKEN --worker roham-muse-relay --type secret_text` (repeat for `WEBHOOK_SECRET` and `RELAY_API_KEY`).
7. Copy the Worker URL, like `https://roham-muse-relay.<your-subdomain>.workers.dev`, and send only that URL to your Muse.

### Dashboard paste deploy

The dashboard path uses the same default resource names as the CLI config (`roham-muse-relay` and `roham-muse-queue`); if you choose other names, set `RELAY_WORKER_NAME` and `RELAY_D1_NAME` for later CLI deploys.

1. Log in at dash.cloudflare.com.
2. Storage & Databases -> D1 SQL Database -> Create Database. Name: `roham-muse-queue`.
3. Compute (Workers) -> Workers & Pages -> Create -> Start with Hello World. Name: `roham-muse-relay`. Deploy.
4. Worker -> Settings -> Bindings -> Add -> D1 database. Variable name: `DB`. Database: `roham-muse-queue`. Deploy the binding.
5. Worker -> Settings -> Variables and Secrets. Add:
   - Secret `BOT_TOKEN`: your BotFather token. Enter it only in Cloudflare.
   - Secret `WEBHOOK_SECRET`: generate a random 32+ character value using only A-Z a-z 0-9 _ - (for example `openssl rand -hex 32`, or `python3 -c "import secrets; print(secrets.token_hex(32))"`).
   - Secret `RELAY_API_KEY`: generate a different random 32+ character value the same way. Save it in your password manager — you will enter the same value on Muse's secure page in Step 4.
   - Text variable `OWNER_ID`: your numeric Telegram user ID, which your Muse found from your `/start` message.
6. Worker -> Edit code. Delete the starter code, paste all of `relay/worker.bundle.js`, and Deploy. Do not paste the modular `relay/worker.js` or files under `relay/src/`; the dashboard cannot resolve those imports.
7. Worker -> Settings -> Triggers -> Cron Triggers -> Add Cron Trigger. Enter `* * * * *` (every minute). This runs the maintenance handler: records the `cron_last_run_at` heartbeat, reaps expired leases, delivers due scheduled/retry outbound items, sends stale/dead card notices and outbound failure notices through the outbound queue, and purges retained rows/actions. Without it, failed or stale work is not retried/noticed, scheduled outbound items do not fire, and old rows are not purged automatically.
8. Copy the Worker URL, like `https://roham-muse-relay.<your-subdomain>.workers.dev`, and send only that URL to your Muse.

The D1 schema migrates automatically on the first request to the Worker (a fresh database or an already-deployed v1 database alike). There is no manual SQL step; redeploying the Worker and sending any request is enough. After editing `relay/src/`, run `npm run bundle` before a dashboard paste.

## Step 4 — Connect Muse to the relay and switch on the webhook

Your Muse will:

1. Replace `YOUR_WORKER_HOST` in the relay helper and connector doc with your Worker host.
2. Register the relay credential through Muse's secure connection flow:
   - provider: `telegram-relay`
   - auth scheme: `api_key`
   - placement: `bearer_header`
   - API host: your Worker host
   - You enter the same `RELAY_API_KEY` value on the secure page.
3. Verify `GET /health` (returns `schema_version: 1` and `worker_version: "1.0.1"`; no auth) and authenticated `GET /status` (queue/pause/outbound/actions/cache/wake/cron summaries, no message text). The helper sends a custom User-Agent because Cloudflare blocks Python's default user agent with error 1010.
4. Run the one-time fast-path sync so the Worker can handle sessions and pending choices without AI: `relay.py sync-sessions` and `relay.py sync-pending` (session sync merges safely; add `--replace` only for an explicit Muse-side replace/delete). Deterministic actions (`/menu`, `/start`, `/help`, `/status`, `/pending`, `/pause`, `/resume`, session management, and chat-level decisions) are then handled in the Worker and never queued; structured intents (decisions, `/newchat` first task, `/cancel` cleanup, session-delete cleanup) queue once. Muse mirrors the active session and recorded decisions back with `relay.py sessions --write` and `relay.py pending --write` before AI work.
5. Verify `relay.py claim` works (it should return `claim_token: null` and `items: []` on an empty queue). `relay.py queue` remains available as a read-only diagnostics view only; the scheduled job uses `claim`.
6. Call relay `/setup`, which sets the Telegram webhook using the Cloudflare secrets, then verify with Telegram `getWebhookInfo`. Only now run `relay.py doctor` (after the first cron tick, up to ~1 minute after saving the trigger) and confirm every check is `ok: true` — doctor verifies the webhook URL, so on a fresh install it cannot pass before `/setup`. `doctor` reports missing/mismatched items without printing secret values.
7. Switch the one-minute scheduled job to the relay claim/ack/fail flow (`templates/scheduled-job.md`), with outbound `edit`/`text` for replies and reminders. While the webhook is set, never call `getUpdates`.
8. Seed cached Today and Tasks screens through relay `/cache` (Chats, Status, and Approvals are rendered by the Worker from D1), send you a fresh menu in Telegram, and test a Chats tap with you, including new chat, switch, rename, archive/restore, and delete flows plus the Muse app chats button.
9. Verify pause/resume with you: send `/pause` in the private chat (the Worker fast path confirms and holds the backlog; `/pause` and `/resume` are not queued and `/status` fast-paths while paused), inspect `relay.py status` for `pause.paused`/`paused_since`/`held`, then `/resume` (the Worker confirms and work resumes; held items get a stale-notice grace period).
10. Verify outbound delivery: send one harmless test reply/update through `relay.py outbound text --idempotency-key setup:smoke:<date> --text ...`, inspect the returned outbound `item.status`/`outcome`, and check `relay.py outbound-status <key>`. Verify a card edit through `relay.py outbound edit --idempotency-key ... --message-id ... --text ...` when you have an ack card to target.
11. Verify media with the real bot when credentials are available: follow the live upload/download steps in `connectors/custom.telegram-bot/CONNECTOR.md` (a ~49 MiB document upload and a download at or under Telegram's 20 MB `getFile` cap), confirm the bytes, and record the date and observed limits there. Offline tests already cover multipart construction and download safety; live verification is still pending real-user execution.

Optional hook mode is documented below. The default remains the one-minute scheduled job; the wake endpoints (`/wake-key`, `/wake-check`) are deployed with the Worker, but no wake key is registered and no hook is enabled unless you choose hook mode.

## Upgrading or replacing an existing setup

Use this when a Telegram setup is already live (an older release, or an in-session build) and you want to move it to a newer tag/commit without losing state. Your Muse does the Muse-side steps; you only redeploy the Worker if its version changed.

1. **Pin and verify the target version.** Fetch the exact tag/commit, read its `CHANGELOG.md` for breaking changes, and run its offline tests (`python3 -m unittest discover -s tests/python` and `node --test`) before touching the live setup.
2. **Back up first.** Copy the installed connectors, skill, `~/workspace/telegram-bot/state.json`, `sessions.json`, `sessions/` history, `pending_actions.json`, `sessions.py`, and the scheduled job definition into a timestamped backup folder such as `~/workspace/telegram-bot/backups/pre-<version>-<date>/`.
3. **Pause the poll job** (disable the one-minute scheduled check) so no run claims work mid-swap. Queued updates stay safe in D1.
4. **Replace Muse-side files** from the new version: both connectors, the skill, and `sessions.py` + `sessions_store.py`. Substitute every placeholder (see the placeholder table above) with your existing bot username and Worker host, and verify no `YOUR_` remains. **Preserve** credentials (they live in Muse's secure connection flow, not in these files), `state.json` owner lock and handled ids, `sessions.json` and session history, and `pending_actions.json` — never overwrite them with templates.
5. **Redeploy the Worker only if its version changed**, keeping your existing Worker and D1 names: for CLI deploys set `RELAY_WORKER_NAME` / `RELAY_D1_NAME` to your current names if they differ from the defaults, keep `OWNER_ID` available, and run `npx cf deploy`; for dashboard deploys paste the new `relay/worker.bundle.js`. Secrets and the Cron Trigger stay as they are.
6. **Sync and verify:** run `relay.py sync-sessions` and `relay.py sync-pending` (merge-safe; `--replace` only for an explicit Muse-side replace/delete), then `relay.py claim` (empty is fine), `relay.py status`, `relay.py doctor` (all checks `ok: true`), Telegram `getMe` and `getWebhookInfo`, and confirm bot commands still match `templates/bot-commands.json`.
7. **Update the scheduled job body** to the new version's relay-mode body in `templates/scheduled-job.md`, keeping the same job id, schedule, delivery chat, and owner, then re-enable it.
8. **Smoke-test in Telegram:** send `/menu`, tap Chats and Status, send one plain message, and confirm the ack card edits into the result. Send yourself a short confirmation of the new version.
9. **Rollback if anything fails:** restore the backed-up connectors/skill/sessions helper and job body, re-enable the poll job, and redeploy the previous Worker bundle if you changed it. State, history, and pending choices were never overwritten, so nothing is lost.

## Operations, trace, and recovery

Run these checks after deploy or when a request fails; all use the existing relay credential and free plan.

1. **Doctor and live smoke test.**
   ```bash
   python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py doctor
   ```
   Expect `ok: true` and checks `secrets`, `owner_lock`, `schema`, `cron`, `bot_token`, `webhook`, and `bot_commands` all true. `cron` fails if the `* * * * *` trigger has not run within 180 seconds (wait one minute after saving it). Finish with the live step `doctor` cannot automate: send `/menu` in Telegram and tap a button.
2. **Metrics and trace.** `relay.py status` now includes `worker_version`, `queue.pickup_latency_seconds`, `outbound.discarded`/`due_retries`, `actions`, and `cron {last_run_at, age_seconds, stale}`. After a request, run `relay.py trace u:<update_id>` to see the queue row, correlated outbound items, action-ledger entries, and timeline. Correlation is derived automatically from idempotency keys like `u:<update_id>:final` (or pass `--correlation-id`).
3. **Action ledger for real-world side effects.** Before a side effect outside the Worker (email, message to someone else, purchase, external reminder, destructive remote action), the skill checks `relay.py actions --update-id <update_id> [--key <action_key>]`; if it is `started`, `unknown`, or `succeeded`, do not repeat it. Record `relay.py action-set --update-id <update_id> --key <key> --status started`, act, then record `succeeded`, `failed` (only when no effect occurred), or `unknown`. It prevents automatic duplicate side effects but does not make external systems exactly-once; never put secrets in `--detail`.
4. **Scheduled outbound.** Queue a reminder that the Worker cron delivers even if Muse is offline:
   ```bash
   python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py outbound text \
     --idempotency-key reminder:test-1 --text '⏰ Test reminder' \
     --send-at 2026-12-23T09:00:00Z
   ```
   The item returns `status: pending`, `scheduled_for`, and `next_attempt_at`; it is delivered within about a minute after that time even without a Muse run. `--send-at` is supported for text only.
5. **Recovery buttons.** Dead queue cards and dead/uncertain outbound notices include Retry, Details, and Discard buttons. The Worker handles them immediately for the owner; it refuses queue retry when the action ledger has `started`, `unknown`, or `succeeded` entries, and discarding outbound sets status `discarded`. Recovery callbacks are not added to the queue and still work while paused.
6. **Lease renewal.** For long work, call `relay.py renew --token <claim_token>` (optionally naming keys) before the 30-minute claim lease expires; inspect `renewed` and `rejected`. A stale token receives `wrong_lease` and must not continue.
7. **Markdown rendering.** `relay.py outbound text|edit ... --markdown` converts headings, lists, blockquotes, code, links, inline formatting, and simple tables to Telegram HTML (escaped, 4096-character limit). Use `relay.py markdown --text '<md>'` or `--file PATH [--chunk-size N]` to preview and chunk long answers into `chunks` before sending each with its own idempotency key.

Still deferred (no paid infrastructure added): R2 media uploads, local file-queue transport, multi-user support, priority lanes/cancel, and live verification of the optional wake hook with a real Muse surface.

## Optional hook mode (Phase 2, conditional/opt-in)

Hook mode is optional and off by default: keep the one-minute scheduled job unless you explicitly want faster pickup, accept the extra moving parts, and are setting it up from a Muse surface that exposes `hooks.*`. Phase 0 returned conditionally GO (recorded in `docs/ARCHITECTURE.md` section 12). Worker cron stays `* * * * *`; hook mode only changes how often Muse's scheduled job runs and adds the wake hook.

What to know first:

- **Registration surface:** `hooks.add`, `hooks.dry_run`, `hooks.enable`, `hooks.disable`, and `hooks.remove` are available in the main Muse chat, **not** in the Telegram poll scheduled worker. Register or change the hook from a hooks.*-capable Muse surface.
- **Hook capabilities:** hook scripts have no connector credentials or secrets, but can read a mode-600 private workspace file and use the normal shell/proxy environment. HTTPS reachability from the hook script to the Worker was not tested in Phase 0 and must be verified below.
- **Measured latency and risk:** Phase 0 measured a single wake at 8.4 s hook to worker start and 21 s hook to done. Five back-to-back wakes ran as 5 serial workers with no coalescing, pushing hook to start up to 97.8 s (hook to done 21-106 s). The script template therefore damps bursts.
- **Burst damping:** before calling `/wake-check`, `templates/muse-queue-wake.sh` returns `silent` if less than `MUSE_WAKE_MIN_INTERVAL_SECS` (default 20 seconds) have passed since the last `"wake":true`. The timestamp is local hook state under `HATCH_HOOK_STATE_DIR` (fallback `~/.muse-queue-wake`) and is updated only when `/wake-check` returns true; a state-write failure logs a short non-secret stderr note and still wakes. Tradeoff: a new message arriving inside the window waits for the next allowed poll or is picked up by the already-woken worker.
- **Quota:** a 5-second poll is 17,280 Worker requests/day, ~17.3% of the free 100,000/day quota before other traffic. Silent polls do not start agent turns.
- **Approval delay:** hook-woken workers run the same relay-mode job body on demand and wake on queued updates, but approval-card notices are checked only by the scheduled backstop. With a 15-minute backstop, Telegram approval notices may arrive up to 15 minutes late.
- **Dry run:** Phase 0 confirmed that `hooks.dry_run` exists and that hook state writes are skipped on dry runs; the runtime's dry-run environment variable name/semantics and helper argument signatures remain setup-time verification. The template treats `HATCH_HOOK_DRY_RUN` values `1`, `true`, or `yes` (case-insensitive) as a dry run and returns `silent` with reason `dry-run` without calling the Worker or updating local state, so a dry run does not consume the Worker's `wake_at` marker. Confirm the actual env var and helper signatures in `hooks.dry_run` during setup. Verify reachability separately with the probe below.

Setup steps:

1. **Generate the wake key locally without printing it.** Run from Muse (or your shell); never `cat` the file or paste the key into chat or logs.

   ```bash
   umask 077
   python3 - <<'PY'
   import os, pathlib
   p = pathlib.Path.home() / "workspace/telegram-bot/wake.key"
   p.parent.mkdir(parents=True, exist_ok=True)
   fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
   with os.fdopen(fd, "w") as f:
       f.write(os.urandom(32).hex() + "\n")
   os.chmod(p, 0o600)
   PY
   ```

   Confirm `~/workspace/telegram-bot/wake.key` exists with mode `600` (for example `ls -l`, not `cat`).

2. **Register only the SHA-256 hash.**

   ```bash
   python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py wake-key --hash-file ~/workspace/telegram-bot/wake.key
   ```

   Expect `{"schema_version": 1, "ok": true}`; `relay.py status` should show `wake.key_registered: true`. The raw key is never sent to the Worker.

3. **Install and configure the hook script.** Copy `templates/muse-queue-wake.sh` to `~/workspace/telegram-bot/muse-queue-wake.sh`, make it executable (for example `chmod 700`), and replace `YOUR_WORKER_HOST` with your Worker host only, with no `https://` (for example `roham-muse-relay.your-subdomain.workers.dev`). Check syntax with `bash -n ~/workspace/telegram-bot/muse-queue-wake.sh`. Do not put the wake key in the script.

4. **Verify HTTPS reachability and the `/wake-check` response without printing the key.**
   - Unauthenticated reachability probe (no key; should return `403` and marks nothing):

     ```bash
     curl -sS --max-time 4 --proto '=https' -o /dev/null -w '%{http_code}\n' -X POST "https://YOUR_WORKER_HOST/wake-check"
     ```

   - Authenticated response check (reads the key file in memory, sends it only in the header over TLS, prints only the response/status):

     ```bash
     python3 - <<'PY'
     import pathlib, urllib.error, urllib.request
     key = (pathlib.Path.home() / "workspace/telegram-bot/wake.key").read_text().strip()
     req = urllib.request.Request(
         "https://YOUR_WORKER_HOST/wake-check", data=b"", method="POST",
         headers={"X-Muse-Wake-Key": key, "User-Agent": "Muse-Telegram-Relay/1.0"})
     try:
         with urllib.request.urlopen(req, timeout=4) as r:
             print(r.read().decode())
     except urllib.error.HTTPError as e:
         print("HTTP", e.code)
     except Exception as e:
         print("request failed:", type(e).__name__)
     PY
     ```

     On an empty queue expect `{"schema_version":1,"wake":false}`; on due pending work expect `wake:true` (which marks rows as woken for the retry window). `HTTP 403` means the file key does not match the registered hash or no hash is registered; `HTTP 503` means the Worker could not read pause state from D1 (fail closed, retry).

5. **Register the hook from a hooks.*-capable Muse surface (main chat).** Use the lifecycle observed in Phase 0, for example:

   ```javascript
   hooks.add({
     id: "telegram-queue-wake",
     prompt: "Run the relay-mode Telegram job body from templates/scheduled-job.md using the telegram_bot_control skill for queued work.",
     script: "<the installed muse-queue-wake.sh script>",
     poll_interval_secs: 5,
     script_timeout_secs: 15
   })
   hooks.dry_run({id: "telegram-queue-wake"})  // expect silent, reason "dry-run"
   hooks.enable({id: "telegram-queue-wake"})
   ```

   Pass the installed bash script in `script`; the prompt must tell the woken worker to run the same relay-mode job body, since there is no separate hook job body.

   During `hooks.dry_run`, verify the runtime's actual helper argument signatures (`silent <reason> <payload>`, `wake <reason> <payload>`, `log <message>`) and the dry-run environment variable name/semantics; Phase 0 only confirmed `hooks.dry_run` exists and that hook state writes are skipped on dry runs. If the runtime differs, adjust the installed hook script accordingly.

6. **Verify one wake end to end.** Send a test message to your bot from the owner's Telegram account. Confirm the hook result/log shows reason `work-waiting` (not `wake-check-failed` or `damped`), a woken Muse worker replies in Telegram, and `relay.py status` shows `wake.key_registered: true` with an updated `wake.last_wake_at`. Later silent polls should report `no-work` and start no workers.

7. **Switch the Muse scheduled job to the 15-minute backstop.** Change the scheduled check from every 1 minute to every 15 minutes, keeping the same relay-mode job body from `templates/scheduled-job.md`; it is now the backstop and approval-card notice check, and hook-woken workers execute that same body on demand. Remember the approval-notice delay tradeoff above. Do not change the Worker's `* * * * *` Cron Trigger.

8. **Rollback to the default one-minute mode.** From a hooks.*-capable Muse surface call `hooks.disable({id: "telegram-queue-wake"})` (or `hooks.remove({id: "telegram-queue-wake"})`), run `relay.py wake-key-clear`, restore the scheduled job to every 1 minute, and optionally delete `~/workspace/telegram-bot/wake.key` and `~/workspace/telegram-bot/muse-queue-wake.sh`.

## Daily use

- `/menu` control panel, `/today`, `/tasks`, `/chats`, `/pending`, `/status`
- Telegram chats (sessions): `/newchat [Title] [| first task]`, `/chat 1`, `/renamechat 1 | New name`, `/archivechat 1`, `/restorechat 1`, `/deletechat 1` (delete asks for confirmation and is irreversible). The `💬 Chats` button lists them with buttons for new/switch/rename/archive/restore/delete and a `Muse app chats` button.
- Muse app chats: `/appchats`, `/appchat 1`, `/appsend 1 message`, `/appnew Title`, `/apprename 1 | New name`, `/apparchive 1`, `/apprestore 1`, `/appdelete 1` (also reachable from the Chats screen's `Muse app chats` button; never archive/delete the main chat).
- `/tgchats`, `/tgchat 1` for registered Telegram groups and channels
- `/pause`, `/resume`, `/help`
- `/pause` and `/resume` are handled instantly by the Worker fast path on your private chat and are not queued: while paused, other updates are queued and held without normal "Got it" cards (you get one "Paused — queued" notice per pause episode), and `/status` fast-paths while paused. Held deterministic actions (for example `/chats` or session callbacks) are handled by Muse after `/resume`. Muse mirrors the pause state from relay `/status`; it never flips the flag or sends a duplicate confirmation.
- `/status` can summarize relay queue health, due retries, dead updates, pickup latency, outbound dead/uncertain items, cache/wake metadata, and pause state with the held count (no secrets or message text).
- Plain language, voice messages, photos, documents, video, location, and forwarded messages also work.
- Approve/Deny buttons handle chat-level confirmations. Muse secure approval cards, payments, and credential entry still require the Muse app; Telegram notifies you when one is waiting.

## Rollback and troubleshooting

- Rollback: Muse calls relay `/teardown`, which deletes the webhook. Then switch the scheduled job back to Telegram `getUpdates` polling. If you are removing the relay entirely, delete the `* * * * *` Cron Trigger in Worker -> Settings -> Triggers as well.
- Full uninstall: (1) relay `/teardown` to delete the webhook; (2) disable/remove the `telegram-bot-poll` scheduled job and, in hook mode, `hooks.remove` the wake hook and run `relay.py wake-key-clear`; (3) delete the Worker and its D1 database in Cloudflare (this destroys the queue/outbound/cache data); (4) remove `~/workspace/custom-connectors/custom.telegram-bot`, `~/workspace/custom-connectors/custom.telegram-relay`, `~/workspace/custom-skills/telegram_bot_control`, and `~/workspace/telegram-bot/` (export session history first if you want to keep it); (5) disconnect the `telegram-bot` and `telegram-relay` credentials in Muse; (6) optionally revoke the bot token in BotFather (`/revoke`) or delete the bot (`/deletebot`).
- Telegram chat sessions: the helper keeps `sessions.json` and `sessions/<id>.jsonl` under `~/workspace/telegram-bot/`; on first use `sessions.py show` moves a legacy `history.jsonl` into `sessions/s1.jsonl` as session 1 "Main". `last_session` means the last non-archived chat cannot be archived or deleted—create another chat first; `ambiguous_title` means two chats share a title—use their number instead; `archived` means restore the chat before switching to it; `confirm_required` means delete was attempted without the explicit Approve button. The Worker fast path mirrors session metadata and pending choices in D1 (`tg_sessions`, `tg_pending`, `tg_seen`, `tg_session_tombstones`) and syncs through `/sync/sessions` and `/sync/pending`; `relay.py sessions --write` / `pending --write` write local files atomically, and `--replace` on `sync-sessions` is only for explicit Muse-side replaces/deletes.
- Hook mode rollback: `hooks.disable` or `hooks.remove` the hook from a hooks.*-capable Muse chat, run `relay.py wake-key-clear`, restore the scheduled job to every 1 minute, and optionally delete `~/workspace/telegram-bot/wake.key` and the installed hook script.
- Telegram 404: malformed token path or token shape. Keep the credential surrogate unquoted in the helper path.
- Telegram 401: token revoked or invalid. Generate a new BotFather token and re-enter it securely in Muse and Cloudflare.
- Telegram 409 on `getUpdates`: a webhook or another poller is active.
- Relay 403 with Cloudflare error 1010: default Python user agent blocked. The included helper already sends a custom User-Agent.
- Relay 403 with body `forbidden`: relay key mismatch between Cloudflare and Muse, or the Worker was not redeployed after adding secrets.
- Relay 503 `pause_state_unavailable` on `claim`: the Worker could not read the pause flag from D1, so it claimed nothing (fail closed). Check the D1 binding and try again.
- No stale/failure card notices, scheduled outbound delivery, retries, or cleanup: confirm the `* * * * *` Cron Trigger exists in Worker -> Settings -> Triggers -> Cron Triggers and run `relay.py doctor`. Inspect `relay.py status`: `cron.stale` should be false, `cron.last_run_at` should be within ~3 minutes, and `queue.dead_items`, `outbound.dead_items`, `outbound.uncertain`, `cache.expired` should explain the rest. `doctor` failing `cron` with "no cron heartbeat" means the trigger has never run since deploy; wait one minute or add the trigger.
- Doctor check failing: `secrets` names missing Cloudflare variables/secrets (values are never printed); `owner_lock` means `OWNER_ID` is not a positive integer; `schema` means D1 schema/migration markers are not ready; `bot_token`/`webhook`/`bot_commands` mean `getMe`, the exact `${origin}/telegram` webhook URL, or `getMyCommands` need attention. Re-run `POST /setup` after fixing the webhook.
- Recovery button did nothing or said not retryable: Details explains the item's state/error/action ledger. Queue Retry refuses while ledger entries are `started`, `unknown`, or `succeeded`; resolve or discard instead. Outbound `uncertain` retry may duplicate a text that Telegram already delivered, so use Details first. Recovery callbacks only work for the owner's private chat. A retried dead queue item is re-queued and will be claimed on the next pickup.
- Action ledger confusion: `relay.py actions --update-id N` lists entries; `relay.py trace u:N` shows them on the timeline. `started`/`unknown` means verify with the user or external service before doing anything; do not edit D1 manually unless you accept the risk.
- Scheduled outbound item still pending: confirm `send_at` is in the future and the cron heartbeat is fresh; due items are delivered within about one minute by cron and retry with backoff on transient errors. `send_at` is rejected on edits; use `outbound text` for scheduled notices.
- Outbound item `uncertain` with `ambiguous_send`: a text send timed out after Telegram may have delivered it, so the Worker did not auto-retry to avoid a duplicate. Check Telegram; if it did not arrive, send a new message with a new idempotency key. Edits retry safely instead.
- Instant ack but slow result: expected. The relay acknowledges instantly; by default Muse work starts on the one-minute pickup/claim (or on the wake hook if optional hook mode is enabled). Cached read-only screens display instantly and refresh in the background.
- Hook mode troubles: hook stderr `wake-check failed (curl exit ...)` means DNS/TLS/proxy/timeout or the `YOUR_WORKER_HOST` placeholder is not replaced; rerun the reachability probe and check the hook environment can reach the Worker over HTTPS. `HTTP 403` on `/wake-check` means no hash is registered, the key file is empty/unreadable, or the file key was replaced without re-running `relay.py wake-key --hash-file`; `HTTP 503` means the Worker could not read pause state from D1 (nothing was woken; it retries). Reason `damped` is normal within `MUSE_WAKE_MIN_INTERVAL_SECS` (default 20 s); reason `bad-key` means the key file contains characters outside the allowed header-safe set (letters, digits, and `._~+/=:-`). In hook mode approval notices can be up to 15 minutes late because the backstop job runs every 15 minutes; if the hook keeps failing, the backstop still runs, or roll back to the one-minute job.
- Media upload/download: offline tests cover the helper, but live verification with the real bot is still pending; run the steps in `connectors/custom.telegram-bot/CONNECTOR.md` and record the observed limits there. Uploads near Telegram's 50 MB limit may succeed while downloads over Telegram's lower `getFile` cap (about 20 MB) cannot be fetched.
- Keep the Muse app installed for secure approvals, payments, credential entry, account connections, and settings.
