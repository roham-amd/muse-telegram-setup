import { escapeHtml } from "./util.js";
import { tg } from "./telegram.js";
import { buildStatus } from "./ops.js";
import { fpLoadSessions } from "./fastpath-store.js";

export function fpChatsCard(state) {
  const live = state.sessions.filter(s => !s.archived);
  const archived = state.sessions.filter(s => s.archived);
  const lines = live.map(s => `${s.id === state.active_id ? "✓" : "•"} <b>${s.number}. ${escapeHtml(s.title)}</b>${s.id === state.active_id ? " — active" : ""}`);
  const kb = live.map(s => [
    { text: `${s.id === state.active_id ? "✓ " : ""}${s.number} · ${s.title}`.slice(0, 40), callback_data: `sess:use:${s.id}` },
    { text: "⋯", callback_data: `sess:actions:${s.id}` }]);
  kb.push([{ text: "＋ New chat", callback_data: "sess:new" },
           { text: `🗄 Archived (${archived.length})`, callback_data: "sess:archived" }]);
  kb.push([{ text: "▤ Muse app chats", callback_data: "appchats:list" },
           { text: "☰ Menu", callback_data: "menu:menu" }]);
  return { text: `<b>💬 Telegram chats</b>\n\n${lines.join("\n") || "No chats yet."}\n\nTap a chat to switch to it.`,
    reply_markup: { inline_keyboard: kb } };
}

export function fpArchivedCard(state) {
  const archived = state.sessions.filter(s => s.archived);
  const kb = [];
  for (const s of archived) kb.push([
    { text: `♻️ ${s.number} · ${s.title}`.slice(0, 40), callback_data: `sess:restore:${s.id}` },
    { text: "🗑 Delete", callback_data: `sess:delete:${s.id}` }]);
  kb.push([{ text: "← Back", callback_data: "menu:chats" }]);
  return { text: `<b>🗄 Archived chats</b>\n\n${archived.length ? archived.map(s => `${s.number}. ${escapeHtml(s.title)}`).join("\n") : "No archived chats."}`,
    reply_markup: { inline_keyboard: kb } };
}

export function fpActionsCard(state, s) {
  return { text: `<b>${s.number}. ${escapeHtml(s.title)}</b>${s.id === state.active_id ? "\n✓ Active chat" : ""}${s.archived ? "\n🗄 Archived" : ""}`,
    reply_markup: { inline_keyboard: [
      [{ text: "✓ Use", callback_data: `sess:use:${s.id}` }, { text: "✏️ Rename", callback_data: `sess:rename:${s.id}` }],
      [s.archived ? { text: "♻️ Restore", callback_data: `sess:restore:${s.id}` }
                  : { text: "🗄 Archive", callback_data: `sess:archive:${s.id}` },
       { text: "🗑 Delete", callback_data: `sess:delete:${s.id}` }],
      [{ text: "← Back", callback_data: "menu:chats" }]] } };
}

export function fpHelpCard() {
  return { text: `<b>Muse — help</b>

<b>Instant (no AI):</b> /menu /start /chats /status /pending /help /pause /resume /cancel, chat switching, rename, archive, restore, delete (history cleanup queued).
<b>Chats:</b> /newchat [title] [| first task], /chat &lt;n|title&gt;, /renamechat &lt;n&gt; | &lt;title&gt;, /archivechat, /restorechat, /deletechat, /cancel.
<b>Muse app chats:</b> /appchats and the Muse app chats button.
<b>Ask anything:</b> type or send a voice message, photo, or document and Muse will work on it.
Secure approvals, payments, and credential entry still need the Muse app.`,
    reply_markup: { inline_keyboard: [
      [{ text: "💬 Chats", callback_data: "menu:chats" }, { text: "● Status", callback_data: "menu:status" }],
      [{ text: "🔐 Approvals", callback_data: "menu:pending" }, { text: "☰ Menu", callback_data: "menu:menu" }]] } };
}

export async function fpStatusCard(env) {
  const st = await buildStatus(env);
  const sess = await fpLoadSessions(env);
  const active = sess?.sessions.find(s => s.id === sess.active_id);
  const cron = st.cron.stale ? "⚠️ stale" : "✅ fresh";
  const pickup = st.queue.pickup_latency_seconds;
  const pickupText = pickup.samples > 0
    ? `${pickup.avg}s avg · ${pickup.max}s max (${pickup.samples})`
    : "no samples";
  const wakeText = `${st.wake.key_registered ? "key set" : "no key"}${
    st.wake.last_wake_at ? ` · last ${st.wake.last_wake_at}` : ""}`;
  return { text: `<b>● Status</b>

⚡ Relay v${escapeHtml(st.worker_version)} · cron ${cron}
${st.pause.paused ? `⏸ Paused — ${st.pause.held} held` : "▶️ Running"}
💬 Active chat: ${active ? `${active.number}. ${escapeHtml(active.title)}` : "not synced yet"}
📥 Queue: ${st.queue.pending} pending · ${st.queue.claimed} claimed · ${st.queue.dead} dead · ${st.queue.due_retries} due
⏱ Pickup: ${escapeHtml(pickupText)}
📤 Outbound: ${st.outbound.pending} pending · ${st.outbound.dead} dead · ${st.outbound.uncertain} uncertain · ${st.outbound.discarded} discarded
🧾 Actions: ${st.actions.started} started · ${st.actions.succeeded} succeeded · ${st.actions.failed} failed · ${st.actions.unknown} unknown
🗂 Cache: ${st.cache.keys} keys · ${st.cache.expired} expired
🔔 Wake: ${escapeHtml(wakeText)}`,
    reply_markup: { inline_keyboard: [
      [{ text: "💬 Chats", callback_data: "menu:chats" }, { text: "🔐 Approvals", callback_data: "menu:pending" }],
      [{ text: "☰ Menu", callback_data: "menu:menu" }]] } };
}

export function fpPendingLive(actions) {
  const now = Date.now();
  return Object.entries(actions).filter(([, a]) =>
    a && (a.status ?? "pending") === "pending" && (!a.expires_at || Date.parse(a.expires_at) > now));
}

export function fpOptionCallback(action, id, option) {
  const fmt = typeof action.callback_format === "string" ? action.callback_format : "";
  const m = fmt.match(/^([^<]*?)<[^>]*>(.*)$/);
  if (!m) return null;
  const data = m[1] + option + m[2];
  return data.length <= 64 ? data : null;
}

export function fpApprovalCallback(kind, id) {
  const data = `${kind}:${id}`;
  return data.length <= 64 ? data : null;
}

export function fpPendingCard(actions) {
  const live = fpPendingLive(actions);
  if (!live.length) return { text: "<b>🔐 Approvals</b>\n\nNo choices are waiting right now.",
    reply_markup: { inline_keyboard: [[{ text: "● Status", callback_data: "menu:status" },
      { text: "☰ Menu", callback_data: "menu:menu" }]] } };
  const lines = []; const kb = [];
  live.slice(0, 10).forEach(([id, a], i) => {
    lines.push(`<b>${i + 1}.</b> ${escapeHtml(String(a.description ?? id).slice(0, 300))}`);
    const opts = a.options && typeof a.options === "object" ? Object.entries(a.options) : [];
    const optionRows = [];
    for (const [key, label] of opts.slice(0, 4)) {
      const data = fpOptionCallback(a, id, key);
      if (data) optionRows.push([{ text: String(label).slice(0, 50), callback_data: data }]);
    }
    if (optionRows.length) {
      kb.push(...optionRows);
    } else {
      const approve = fpApprovalCallback("approve", id);
      const deny = fpApprovalCallback("deny", id);
      if (approve && deny) kb.push([
        { text: `✅ Approve ${i + 1}`, callback_data: approve },
        { text: `✖ Deny ${i + 1}`, callback_data: deny }]);
    }
  });
  kb.push([{ text: "☰ Menu", callback_data: "menu:menu" }]);
  return { text: `<b>🔐 Approvals — ${live.length} waiting</b>\n\n${lines.join("\n\n")}`,
    reply_markup: { inline_keyboard: kb } };
}

export async function fpSendCard(env, chatId, card, editMessageId = null) {
  if (editMessageId) {
    const r = await tg(env, "editMessageText", { chat_id: chatId, message_id: editMessageId,
      text: card.text, parse_mode: "HTML", reply_markup: card.reply_markup });
    if (r?.ok) return editMessageId;
    if (typeof r?.description === "string" && /message is not modified/i.test(r.description)) return editMessageId;
  }
  const sent = await tg(env, "sendMessage", { chat_id: chatId, text: card.text,
    parse_mode: "HTML", reply_markup: card.reply_markup });
  return sent?.result?.message_id ?? null;
}
