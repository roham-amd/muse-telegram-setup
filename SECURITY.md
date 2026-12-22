# Security Policy

## Supported versions

This project is a setup package and is maintained on the `main` branch. Security fixes are applied there; there are no versioned releases yet.

## Reporting a vulnerability

**Please do not open a public issue for security problems.**

Use GitHub's private vulnerability reporting: go to the repository's **Security → Report a vulnerability** tab and include:

- A description of the issue and its impact.
- Steps to reproduce or a minimal proof of concept.
- Affected files or endpoints (for example `relay/worker.js` or a connector helper).
- Any suggested mitigation.

You can expect an acknowledgement within a few days. Please give the maintainer a reasonable window to fix the issue before public disclosure.

## Scope

In scope:

- Authentication or authorization bypasses in `relay/worker.js`.
- Owner-lock bypasses that let a non-owner control the bot.
- Webhook verification weaknesses.
- Credential or secret leakage in the helper scripts, templates, or repository history.
- Injection or untrusted-input handling flaws in the relay or connectors.

Out of scope:

- Issues that require the attacker to already possess the bot token, relay key, webhook secret, or access to the owner's Muse workspace or Cloudflare account.
- Vulnerabilities in Telegram, Cloudflare, Muse, or other third-party services. Report those to the respective vendor.
- Rate-limiting or spam against a deployed bot that does not expose other users' data.

## Handling secrets

- Never include real tokens, chat IDs, Worker URLs, or personal data in issues, pull requests, logs, or screenshots.
- If you accidentally commit a secret, treat it as compromised: revoke it with BotFather, rotate the Cloudflare secrets, and purge it from git history.
- The repository intentionally contains placeholders such as `YOUR_WORKER_HOST`, `YOUR_BOT_USERNAME`, and `OWNER_ID`; replace them only in your own private deployment, never in pull requests.
