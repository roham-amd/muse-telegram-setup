# Telegram actions that do not need an AI agent

Status: this map describes the current Unreleased Worker fast path and the
remaining roadmap. Sections marked **Implemented** run in the Worker today;
sections marked **Roadmap** still need Muse internal APIs, synced snapshots, or
new Bot API handlers.

## Principle

Route every Telegram update through a deterministic fast path first:

1. Worker handles it immediately and does not queue it for Muse.
2. Or Worker reads a structured snapshot Muse previously synced to D1.
3. Or Worker records a structured intent (`fastpath_decision`,
   `fastpath_newchat`, `fastpath_cancel`, `fastpath_session_delete`) that
   queues once for Muse to execute or clean up.
4. While paused, only `/status` and Worker-owned `/pause` / `/resume` fast-path;
   other deterministic actions are held in the queue and handled by Muse after
   `/resume` using the fallback instructions, then synced back.
5. Only natural-language work, reasoning, synthesis, and ambiguous requests
   enter the AI queue.

Also note: the one-minute scheduled check is itself an AI run even when the
queue is empty. To remove that token cost, use the wake hook/detector so an
agent starts only when AI work is queued, with a longer scheduled backstop for
approval notices.

## A. Implemented in the Worker today

### Owner-private fast path (no AI queue)

- Owner lock and unauthorized-sender refusal/silence
- Webhook secret verification, atomic `tg_seen` update claim, and deduplication
- Typing indicator and instant acknowledgement cards for non-fast-path updates
- `/menu`, `/start`, `☰ Menu`, `menu:menu`, and menu rendering
- `/help`, `/status` (queue/pickup/outbound/actions/cache/wake/cron/pause),
  `/pending` (chat-level choices from D1), `/chats`, `💬 Chats`, `menu:chats`
- `/pause` and `/resume` (handled immediately, never queued), including holding
  the backlog; `/status` fast-paths while paused
- Telegram chat sessions: `/chat`, `/newchat [title] [| first task]`,
  `/renamechat`, `/archivechat`, `/restorechat`, `/deletechat`, `/cancel`,
  `sess:use|actions|new|archived|rename|archive|restore|delete|delete-confirm|delete-cancel`,
  and awaiting-input rename stored in D1
- Chat-level approvals: `/pending` card, `approve:<id>` / `deny:<id>` and
  documented `options` + `callback_format` callbacks, recorded once with a
  fenced update; decisions queue once as `fastpath_decision`
- Session deletion confirmation deletes D1 metadata, records a tombstone, and
  queues `fastpath_session_delete` so Muse removes the local JSONL history
- `/cancel` clears Worker awaiting and queues `fastpath_cancel` so Muse clears
  local `pending_actions.json` awaiting without a duplicate reply

### Supporting Worker infrastructure

- D1 tables `tg_sessions`, `tg_pending`, `tg_seen`, `tg_session_tombstones`
- Authenticated `/sync/sessions` (merge-safe by default, explicit `replace`) and
  `/sync/pending` (status normalization, deletes absent actions, never
  resurrects Worker decisions)
- Queue claim leases, renew, ack, fail, retry/backoff, dead-lettering
- Outbound text/edit delivery, idempotency, supersede, retries
- Scheduled outbound text delivery by Worker cron
- Stale/dead card notices and Retry / Details / Discard recovery buttons
- Cron maintenance, retention purge (including `tg_seen`/`tg_pending`/
  tombstones), heartbeat
- Doctor, status metrics, trace, and action-ledger storage
- Markdown-to-Telegram-HTML rendering and chunking
- Webhook setup/teardown through the relay

## B. Implemented roadmap items

### Telegram chat sessions

Implemented in the Worker fast path:

- `/chats` and Chats button: list sessions, active marker, archived count
- `/chat <number|title>` and `sess:use:<id>`: switch active session
- `/newchat [title]` and `sess:new`: create session; first task queues once
- `sess:actions:<id>`: render session action card
- `/renamechat <n|title> | <new title>` and `sess:rename:<id>` plus awaiting input
- `/archivechat`, `sess:archive:<id>`, `/restorechat`, `sess:restore:<id>`,
  `sess:archived`, active-session fallback rules
- `/deletechat`, `sess:delete:<id>`, `sess:delete-confirm:<id>`,
  `sess:delete-cancel:<id>`, `/cancel` (history cleanup queued)
- Session metadata sync through `/sync/sessions`; each queued private message
  carries `fastpath_session_id` captured at enqueue time

Still Muse-side / roadmap:

- Session history files remain local; appending/rotating history stays in Muse
- Show last N messages verbatim from a session in a Worker card
- Keyword search within session history
- Export a session history as a Telegram document

### Bot screens and relay operations

Implemented:

- `/help`: static help card and buttons
- `/status`: Worker version, cron, pause/held, active chat, queue counts/due
  retries, pickup latency, outbound counts, actions, cache, and wake metadata
- `/pending`: chat-level pending choices with expiry and approve/deny/option
  buttons
- `/approve <id>`, `/deny <id>`, Approve/Deny callbacks: validate, mark decided
  once, render outcome; queue structured decision for Muse execution
- Pause status, held count, queue counts, dead items, outbound failures

Roadmap:

- `/doctor`: render doctor checks in a Worker card
- `/trace <update_id>`: render queue/outbound/action timeline in a Worker card
- Cache invalidation/refresh for deterministic screens (Today/Tasks remain
  cached screens queued for AI refresh; Chats/Status/Approvals render from D1)

### Telegram groups and channels (roadmap)

Store the registry in D1 from `my_chat_member` and owner messages.

- `/tgchats`: list registered groups/channels
- `/tgchat <number|username|chat_id>`: `getChat` + `getChatMember`, member count,
  bot admin rights
- Post a supplied message to a named group/channel
- Pin/unpin a supplied message ID
- Edit/delete a bot message by ID
- Set group/channel title or description
- Create/revoke invite links
- Leave a group/channel after confirmation
- Ban/unban/restrict/promote a named member after confirmation, where the bot is
  admin
- Send supplied poll, location, contact, sticker, reaction, photo, document,
  audio, video, or voice file through Bot API
- Download a supplied Telegram file through `getFile` within Telegram limits
- Bot profile operations: commands, description, short description, menu
  button, name

### Deterministic utilities (roadmap)

- Exact-time reminder creation when the user supplies an ISO time or a strict
  command format, delivered by scheduled outbound
- List/cancel scheduled outbound reminders stored in D1
- Echo, copy, forward, or re-send supplied content
- File metadata: name, size, type, dimensions, duration from the update
- Hash/checksum of a downloaded file
- Time conversion and date arithmetic with explicit inputs
- Unit/currency conversion only with a deterministic data API; currency rates
  need an external rates API, not AI

## C. Deterministic, but needs a Muse internal API or synced snapshot (roadmap)

These do not need AI reasoning, but the Worker currently has no direct Muse API
for them. Read-only versions can be no-AI today by syncing structured snapshots
to D1 whenever Muse changes them. Writes need either a Muse API exposed to the
Worker/script or a structured intent queue executed by a non-AI Muse service.

### Muse app chats

- `/appchats` / `appchats:list`: list main/side chats, archived/pinned/provider/group
- `/appchat <n|name>`: show recent messages verbatim
- `/appnew <title>`: create side chat without a first task
- `/apprename`, `/apparchive`, `/apprestore`, `/appdelete`: rename/archive/
  restore/delete with confirmation
- `/appsend <n|name> <message>`: deliver the exact message to that chat; the
  receiving chat may then spend AI tokens doing the task

### Muse state readouts

- `/today`: calendar, tasks, reminders, goals from synced structured data
- `/tasks`: open tracked items, reminders, goals
- `/pending`: Muse app structured approvals waiting, expiry, and deep link/notice;
  approving them still requires the Muse app (the current `/pending` card covers
  chat-level choices only; app approvals are surfaced by notices)
- Feed, Ideas, and Goals lists with titles/links
- Connected-account status list
- Scheduled jobs list, next run, enable/disable where a Muse API exists
- Memory list/search by exact keyword; exact remember/recall by key

### Connected services with deterministic APIs

Examples only where the service API and credentials can be used outside an agent run:

- Calendar: list events, free/busy, create/update/delete an explicitly specified event
- Email: list/search/read, label/archive/trash, send an exact supplied message after confirmation
- Drive/Docs: list/search/download/upload/share exact files
- Tasks/reminders: list/create/complete/delete explicit items
- Music: search exact track, play/pause/skip, playlist add
- Smart home: device state and explicit on/off/scene commands
- Finance: balances, recent transactions, recurring bills from structured data

## D. Hybrid: API first, AI only for interpretation or synthesis (roadmap)

- `/today`, `/tasks`, `/pending`, `/status`: deterministic data card by default; AI only if the user asks what matters or what to do next
- Chat/session opening: last messages verbatim by API; summary by AI
- Feed/Ideas/Goals digest: list by API; ranked digest by AI
- Remember/recall: exact key/value by API; semantic recall, correction, and forget-target selection by AI
- Voice: transcription through a speech API, then deterministic command routing; AI only for open-ended content
- Photo/document: metadata/OCR through deterministic services; understanding, comparison, and advice by AI
- Translation: translation API for literal text; AI for tone/context rewriting
- Reminder parsing: strict formats by parser; natural language such as “after lunch tomorrow” by AI or a date parser with confirmation
- Group moderation: explicit named action by API; deciding whether content violates a policy by AI/human

## E. Still needs AI

- Open-ended questions, advice, planning, research, writing, coding, debugging
- Summaries, prioritization, recommendations, and digests
- Ambiguous requests and clarification decisions
- First task in a new Telegram or Muse app chat (queued as `fastpath_newchat`)
- Executing a task sent to another Muse chat
- Executing structured chat-level decisions and history cleanup intents
- Semantic memory search, correction, and forgetting
- Media understanding beyond metadata/OCR/transcription
- Choosing among pending roadmap/product options
- Any consequential action where the exact target, scope, or wording is not explicit

## Remaining implementation order (roadmap)

1. **Telegram registry and Bot API actions in Worker:** groups/channels,
   profile, pin/post/edit/delete/invite/moderation with confirmations.
2. **Muse snapshots in D1:** app chats, tasks, today, approvals, goals/feed/
   ideas; refresh after Muse changes them and on a schedule. Mark screens with
   updated-at time.
3. **Structured intent queue for Muse writes:** app-chat create/rename/archive/
   delete/send and connector writes, executed by a non-AI Muse service if/when
   available; until then these still wake an agent, but only to execute one
   exact tool call.
4. **Wake only for AI work:** empty AI queue never starts an agent run; extend
   the fast path to remaining deterministic cards.

## Expected result

Menus, chats/sessions management, status, help, pause/resume, recovery, and
chat-level decisions are already instant and token-free for owner-private
actions in the Worker. Remaining deterministic actions (Telegram group/channel
operations, explicit-time reminders, synced readouts, and app-chat writes) are
the roadmap above. AI tokens are spent only when you ask Muse to think, write,
research, decide, or execute open-ended work.
