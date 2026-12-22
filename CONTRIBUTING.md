# Contributing

Thanks for your interest in improving Muse Telegram Setup! This repository contains setup documentation, connector helpers, a Muse skill, and a Cloudflare Worker. Contributions that keep setup reliable and safe are welcome.

## Ways to contribute

- Report bugs or confusing setup steps with a [GitHub issue](https://github.com/roham-amd/muse-telegram-setup/issues/new/choose).
- Propose improvements to the relay, connector helpers, skill rules, or docs.
- Improve troubleshooting entries in `SETUP.md` when you hit a real-world problem.
- Suggest features that fit the Telegram-first workflow.

For security issues, follow [`SECURITY.md`](SECURITY.md) instead of opening a public issue.

## Development workflow

1. Fork the repository and create a branch from `main`:
   ```bash
   git checkout -b fix/short-description
   ```
2. Make a focused change. Keep unrelated refactors out of the same pull request.
3. Run the local checks (the same ones CI runs). Node.js 22.19+ is required; `cf build`/`cf deploy`/`cf workers types` also need `OWNER_ID` in your environment (use a dummy numeric value such as `123456789` for build checks, never commit the real one):
   ```bash
   # Python syntax and tests
   python -m py_compile connectors/custom.telegram-bot/bin/telegram_bot.py
   python -m py_compile connectors/custom.telegram-relay/bin/relay.py
   python -m py_compile connectors/custom.telegram-relay/bin/relay_state.py
   python -m py_compile connectors/custom.telegram-relay/bin/relay_markdown.py
   python -m py_compile connectors/custom.telegram-relay/bin/relay_client.py
   python -m py_compile templates/sessions.py templates/sessions_store.py
   python -m unittest discover -s tests/python -v

   # Worker syntax (modular entry and generated paste bundle)
   npm ci
   npm run bundle
   node --input-type=module -e "import './relay/worker.js'"
   node --check relay/worker.bundle.js
   node --input-type=module -e "import('./relay/worker.bundle.js').then((m) => { if (typeof m.default?.fetch !== 'function' || typeof m.default?.scheduled !== 'function') process.exit(1); })"
   OWNER_ID=123456789 npx cf workers types
   OWNER_ID=123456789 npx cf build
   OWNER_ID=123456789 npx cf deploy --dry-run

   # JSON and YAML templates parse
   python -c "import json, pathlib; [json.loads(p.read_text(encoding='utf-8')) for p in pathlib.Path('templates').glob('*.json')]"
   python -c "import yaml, pathlib; [yaml.safe_load(p.read_text(encoding='utf-8')) for p in pathlib.Path('.').rglob('*.yaml')]"
   ```
   On PowerShell set `$env:OWNER_ID = "123456789"` before the `cf` commands instead of the inline prefix, or put `OWNER_ID=123456789` in a local gitignored `.env` (never the real owner id in a committed file).
4. Update docs when behavior or setup steps change.
5. Open a pull request using the template and describe what you changed and how you tested it.

## Guidelines

- **Never commit secrets or personal data.** Use the existing placeholders (`YOUR_WORKER_HOST`, `YOUR_BOT_USERNAME`, `OWNER_ID`, sample numeric IDs) in examples and tests.
- **Preserve the security model.** Changes should keep webhook verification, owner lock, bearer authentication, redirect disabling, and untrusted-input handling intact.
- **Keep the setup copy-pasteable.** Changes to `SETUP.md`, the prompt, or templates should work with both the `cf` CLI flow and the dashboard paste of `relay/worker.bundle.js`. After editing Worker modules, run `npm run bundle` and commit the regenerated bundle; never hand-edit it.
- **Stay compatible with the free plan.** Avoid features that require paid Cloudflare, Telegram, or Muse tiers.
- **Match the existing style.** Markdown uses `—` sparingly, headings in sentence case or title case as already used, and code fences labeled with the language.
- **Small, reviewable commits.** Explain the "why" in commit messages and pull request descriptions.

## Reporting documentation problems

If a step in `SETUP.md` or `PROMPT_FOR_YOUR_MUSE.md` failed for you, include:

- Which step you were on.
- What you expected vs. what happened.
- Sanitized error messages (remove tokens, chat IDs, hosts, and account details).

## Code of Conduct

By participating, you agree to follow [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).
