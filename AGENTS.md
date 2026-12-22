# Agent notes

This repo is a Telegram relay for Muse: Cloudflare Worker + D1, Python helpers, and a Muse skill.

When interacting with Cloudflare, use the `cf` CLI. This project is configured with `cloudflare.config.ts`. `wrangler.config.ts` only holds Wrangler bundler settings for `cf build` and `cf deploy`.

Node.js 22.19+ is required for the `cf`, `wrangler`, and `esbuild` tooling.

## Where to edit

| Task | Open |
| --- | --- |
| Request dispatch, `/health`, bearer auth gate | `relay/src/router.js` |
| Telegram webhook and instant ack/menu flow | `relay/src/webhook.js` |
| `/claim`, `/renew`, `/ack`, `/fail` | `relay/src/queue-routes.js` |
| `/outbound` text/edit routes | `relay/src/outbound-routes.js` |
| Ops routes (`/wake-check`, `/wake-key`, `/doctor`, `/action`, `/actions`, `/trace`, `/queue`, `/sync/*`, `/status`, `/cache`, `/setup`, `/teardown`) | `relay/src/ops-routes.js` |
| No-AI fast-path dispatcher | `relay/src/fastpath.js` |
| Fast-path session/pending storage helpers | `relay/src/fastpath-store.js` |
| Fast-path cards and pending rendering | `relay/src/fastpath-cards.js` |
| Fast-path decisions, structured queue, pending sync | `relay/src/fastpath-actions.js` |
| Fast-path session sync | `relay/src/fastpath-sync.js` |
| Queue leases and claim SQL | `relay/src/queue.js` |
| Outbound text/edit delivery | `relay/src/outbound.js` |
| Cron sweeper and retention | `relay/src/maintenance.js` |
| Schema / migrations | `relay/src/schema.js` |
| Doctor, status, trace | `relay/src/ops.js` |
| Recovery buttons | `relay/src/recovery.js` |
| Telegram HTTP helpers | `relay/src/telegram.js` |
| Cache screens | `relay/src/cache.js` |
| Settings and pause flag | `relay/src/settings.js` |
| Shared constants | `relay/src/config.js` |
| Shared parsers / JSON helpers | `relay/src/util.js` |
| Test entry and public exports | `relay/worker.js` |
| `cf` project config | `cloudflare.config.ts` |
| Wrangler bundler settings | `wrangler.config.ts` |
| Dashboard paste file | `relay/worker.bundle.js` (generated; never read or edit by hand, run `npm run bundle`) |
| Relay CLI entry / subcommands | `connectors/custom.telegram-relay/bin/relay.py` |
| Relay CLI state, file, and lock helpers | `connectors/custom.telegram-relay/bin/relay_state.py` |
| Relay CLI Markdown-to-Telegram HTML | `connectors/custom.telegram-relay/bin/relay_markdown.py` |
| Relay CLI HTTP client | `connectors/custom.telegram-relay/bin/relay_client.py` |
| Telegram Bot API helper | `connectors/custom.telegram-bot/bin/telegram_bot.py` |
| Session helper entry / CLI | `templates/sessions.py` |
| Session storage, locking, and lookups | `templates/sessions_store.py` |
| Bundle script | `scripts/bundle-worker.mjs` |
| Muse operating rules | `skill/telegram_bot_control/SKILL.md` |

Do not load `docs/ARCHITECTURE.md` unless the task needs the full contract. Prefer the module for the behavior you are changing.

## Deployment notes

- `cloudflare.config.ts` defaults the Worker name to `roham-muse-relay` and the D1 database to `roham-muse-queue` (the live resources). Override with `RELAY_WORKER_NAME` / `RELAY_D1_NAME` if needed. Never rename defaults casually; a different name creates new resources instead of updating the live Worker.
- `OWNER_ID` is required for every `cf build` / `cf deploy`; the config fails fast when it is missing so a deploy cannot silently drop the owner-lock binding. Set it in the shell (PowerShell: `$env:OWNER_ID = "<numeric Telegram user ID>"`), or place `OWNER_ID=<numeric id>` in the gitignored repo-root `.env` (loaded by `cloudflare.config.ts`; shell env takes precedence). Never commit or paste it.
- Secrets live in Cloudflare. A brand-new Worker needs `npx cf deploy --secrets-file .dev.vars`; later deploys preserve stored secrets.
- Dashboard users paste `relay/worker.bundle.js`. After editing Worker modules, regenerate the bundle before a paste deploy.

## Commands

```bash
npm test
python -m unittest discover -s tests/python -v
npm run bundle
npx cf workers types
npx cf build
npx cf deploy --dry-run
npx cf deploy
```

`cf build` / `cf deploy` / `cf workers types` need `OWNER_ID` (shell environment or gitignored `.env`).

Never commit secrets, `OWNER_ID`, bot tokens, or claim tokens.
