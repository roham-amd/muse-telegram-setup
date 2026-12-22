import { MENU, SCREEN_LABELS } from "./config.js";
import { commandForText, parseJsonOrNull, escapeHtml } from "./util.js";
import { tg } from "./telegram.js";
import { getSetting, setSetting, deleteSetting } from "./settings.js";
import {
  fpNow, fpLoadSessions, fpUpsertSession, fpSaveActiveSession, fpAllocateSessionNumber,
  fpResolve, fpNextActive, fpLoadPending, fpSettingStmt,
} from "./fastpath-store.js";
import {
  fpChatsCard, fpArchivedCard, fpActionsCard, fpHelpCard,
  fpStatusCard, fpSendCard, fpPendingCard, fpOptionCallback,
} from "./fastpath-cards.js";
import { fpQueueStructured, fpDecide } from "./fastpath-actions.js";

// Returns true when the update was fully handled without AI queueing
// (structured intents are queued inside where needed).
export async function handleFastPath(env, update, sender, chat, pause) {
  if (!chat || chat.type !== "private") return false;
  const text = update.message?.text ?? "";
  const trimmed = text.trim();
  const command = commandForText(text);
  const label = trimmed.toLowerCase();
  const cb = update.callback_query;
  const data = cb ? String(cb.data ?? "") : "";
  const editId = cb?.message?.message_id ?? null;

  const answer = async (t) => { if (cb) await tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: t }); };
  const sendPlain = async (t) => { await tg(env, "sendMessage", { chat_id: chat.id, text: t }); };
  const menuCard = () => ({
    text: "<b>Muse</b>\nYour control panel. Tap an action, or just type or send a voice message.",
    reply_markup: MENU,
  });

  // Worker-owned pause/resume: immediate, token-free, never queued.
  if (command === "pause") {
    if (!pause.paused) {
      const nowIso = fpNow();
      await setSetting(env, "paused", "1", nowIso);
      await setSetting(env, "paused_since", nowIso, nowIso);
      await setSetting(env, "paused_notice_sent", "0", nowIso);
      await sendPlain("⏸ Paused — messages will be held until /resume.");
    } else if (!pause.noticeSent) {
      await sendPlain("⏸ Paused — queued. Send /resume to continue.");
      await setSetting(env, "paused_notice_sent", "1");
    }
    return true;
  }
  if (command === "resume") {
    if (pause.paused) {
      const nowIso = fpNow();
      await setSetting(env, "paused", "0", nowIso);
      await setSetting(env, "resumed_at", nowIso, nowIso);
      await sendPlain("▶️ Resumed — working through queued messages.");
    } else {
      await sendPlain("▶️ Not paused.");
    }
    return true;
  }

  const isStatus = command === "status" || label === "● status" || data === "menu:status";
  if (pause.paused && !isStatus) return false; // held/queued by existing pause flow

  // Awaiting rename input (non-command text that is not a navigation label)
  const isMenuLabel = label === "☰ menu";
  if (update.message && !command && trimmed && !SCREEN_LABELS.has(label) && !isMenuLabel) {
    const raw = await getSetting(env, "fp_awaiting");
    const awaiting = raw ? parseJsonOrNull(raw) : null;
    if (awaiting?.kind === "session_rename" && Date.parse(awaiting.expires_at ?? "") > Date.now()) {
      await deleteSetting(env, "fp_awaiting");
      const state = await fpLoadSessions(env);
      if (!state) return false;
      const { session, error, detail } = fpResolve(state, awaiting.session_id);
      if (error) { await fpSendCard(env, chat.id, { text: `⚠️ ${escapeHtml(detail)}`, reply_markup: MENU }); return true; }
      session.title = trimmed.slice(0, 200); session.updated_at = fpNow();
      await fpUpsertSession(env, session);
      await fpSendCard(env, chat.id, fpChatsCard(state));
      return true;
    }
    if (awaiting) await deleteSetting(env, "fp_awaiting");
  }
  if (command === "cancel") {
    await deleteSetting(env, "fp_awaiting");
    const ackId = await fpSendCard(env, chat.id, { text: "Cancelled.", reply_markup: MENU });
    await fpQueueStructured(env, update, sender, chat,
      { fastpath_cancel: { cleared_worker_awaiting: true } }, ackId);
    return true;
  }
  // Any other command/callback/navigation clears awaiting rename
  if ((command || cb || SCREEN_LABELS.has(label) || isMenuLabel) && !data.startsWith("sess:rename:")) {
    await deleteSetting(env, "fp_awaiting");
  }

  if (command === "menu" || command === "start" || isMenuLabel || data === "menu:menu") {
    await answer("Menu");
    await fpSendCard(env, chat.id, menuCard(), editId);
    return true;
  }
  if (command === "help" || data === "menu:help") {
    await answer("Help"); await fpSendCard(env, chat.id, fpHelpCard(), editId); return true;
  }
  if (isStatus) {
    await answer("Status"); await fpSendCard(env, chat.id, await fpStatusCard(env), editId); return true;
  }
  if (command === "pending" || label === "🔐 approvals" || data === "menu:pending") {
    const pending = await fpLoadPending(env);
    if (!pending.synced) return false; // pre-sync: fall back to AI/cached flow
    await answer("Approvals"); await fpSendCard(env, chat.id, fpPendingCard(pending.actions), editId);
    return true;
  }
  // Approve/deny + known option callbacks
  const approveMatch = data.match(/^(approve|deny):(.+)$/);
  if (approveMatch) {
    const r = await fpDecide(env, update, sender, chat, approveMatch[2], approveMatch[1], "callback_query");
    if (r.handled) return true;
    return false;
  }
  if (command === "approve" || command === "deny") {
    const id = trimmed.split(/\s+/)[1];
    if (id) {
      const r = await fpDecide(env, update, sender, chat, id, command, "command");
      if (r.handled) return true;
    }
    return false;
  }
  if (cb && !data.startsWith("menu:") && !data.startsWith("sess:") && !data.startsWith("appchats:")) {
    const pending = await fpLoadPending(env);
    if (pending.synced) {
      for (const [id, action] of Object.entries(pending.actions)) {
        if (!action?.options) continue;
        for (const option of Object.keys(action.options)) {
          if (fpOptionCallback(action, id, option) === data) {
            const r = await fpDecide(env, update, sender, chat, id, option, "callback_query");
            if (r.handled) return true;
          }
        }
      }
    }
  }

  const wantsChats = command === "chats" || label === "💬 chats" || data === "menu:chats";
  const sessMatch = data.match(/^sess:([a-z-]+)(?::(.+))?$/);
  const sessionCommands = ["chat", "newchat", "renamechat", "archivechat", "restorechat", "deletechat"];
  if (!wantsChats && !sessMatch && !sessionCommands.includes(command) && data !== "menu:newchat") return false;

  const state = await fpLoadSessions(env);
  if (!state) return false; // pre-sync fallback
  const errCard = async (detail) => {
    await answer("⚠️");
    await fpSendCard(env, chat.id, { text: `⚠️ ${escapeHtml(detail)}`,
      reply_markup: { inline_keyboard: [[{ text: "💬 Chats", callback_data: "menu:chats" }]] } }, editId);
    return true;
  };
  const showChats = async (note) => {
    const card = fpChatsCard(state);
    if (note) card.text = `${note}\n\n${card.text}`;
    await fpSendCard(env, chat.id, card, editId);
    return true;
  };
  const createSession = async (title) => {
    const alloc = await fpAllocateSessionNumber(env, state.next_number);
    const number = alloc.number;
    const s = { id: `s${number}`, number, title: (title || `Chat ${number}`).slice(0, 200),
      created_at: fpNow(), updated_at: fpNow(), archived: false };
    state.sessions.push(s); state.next_number = alloc.nextNumber; state.active_id = s.id;
    await fpUpsertSession(env, s); await fpSaveActiveSession(env, state.active_id);
    return s;
  };

  if (wantsChats) { await answer("Chats"); return showChats(); }
  if (data === "menu:newchat" || sessMatch?.[1] === "new") {
    const s = await createSession(null); await answer("New chat");
    return showChats(`✅ Created and switched to <b>${s.number}. ${escapeHtml(s.title)}</b>.`);
  }
  if (sessMatch?.[1] === "archived") {
    await answer("Archived"); await fpSendCard(env, chat.id, fpArchivedCard(state), editId); return true;
  }
  if (command === "newchat") {
    const rest = trimmed.replace(/^\/newchat(@\S+)?\s*/i, "");
    const [titlePart, ...taskParts] = rest.split("|");
    const title = titlePart.trim() || null;
    const task = taskParts.join("|").trim();
    const s = await createSession(title);
    const ackId = await fpSendCard(env, chat.id, (() => { const c = fpChatsCard(state);
      c.text = `✅ Created and switched to <b>${s.number}. ${escapeHtml(s.title)}</b>.${task ? "\n⏳ Working on your first task…" : ""}\n\n${c.text}`; return c; })());
    if (task) {
      const taskUpdate = JSON.parse(JSON.stringify(update));
      taskUpdate.message.text = task;
      delete taskUpdate.message.entities;
      delete taskUpdate.message.caption_entities;
      await fpQueueStructured(env, taskUpdate, sender, chat,
        { fastpath_newchat: { session_id: s.id, title: s.title, first_task: true }, fastpath_session_id: s.id }, ackId);
    }
    return true;
  }
  // Resolve target for remaining actions
  let action = null, target = null, inlineTitle = null;
  if (sessMatch) { action = sessMatch[1]; target = sessMatch[2]; }
  else if (command === "chat") { action = "use"; target = trimmed.replace(/^\/chat(@\S+)?\s*/i, ""); }
  else if (command === "renamechat") {
    action = "rename-inline";
    const rest = trimmed.replace(/^\/renamechat(@\S+)?\s*/i, "");
    const [t, ...restTitle] = rest.split("|");
    target = t.trim(); inlineTitle = restTitle.join("|").trim();
  }
  else if (command === "archivechat") { action = "archive"; target = trimmed.replace(/^\/archivechat(@\S+)?\s*/i, ""); }
  else if (command === "restorechat") { action = "restore"; target = trimmed.replace(/^\/restorechat(@\S+)?\s*/i, ""); }
  else if (command === "deletechat") { action = "delete"; target = trimmed.replace(/^\/deletechat(@\S+)?\s*/i, ""); }
  if (!action) return false;
  const { session, error, detail } = fpResolve(state, target);
  if (error) return errCard(detail);

  if (action === "actions") {
    await answer(session.title); await fpSendCard(env, chat.id, fpActionsCard(state, session), editId); return true;
  }
  if (action === "use") {
    if (session.archived) return errCard(`Chat ${session.number} is archived; restore it first.`);
    session.updated_at = fpNow(); state.active_id = session.id;
    await fpUpsertSession(env, session); await fpSaveActiveSession(env, state.active_id);
    await answer(`Switched to ${session.title}`);
    return showChats(`✓ Now in <b>${session.number}. ${escapeHtml(session.title)}</b>.`);
  }
  if (action === "rename") {
    await setSetting(env, "fp_awaiting", JSON.stringify({ kind: "session_rename",
      session_id: session.id, expires_at: new Date(Date.now() + 600000).toISOString() }));
    await answer("Rename");
    await fpSendCard(env, chat.id, { text: `✏️ Send the new name for <b>${session.number}. ${escapeHtml(session.title)}</b>, or /cancel.`,
      reply_markup: { inline_keyboard: [[{ text: "← Back", callback_data: "menu:chats" }]] } }, editId);
    return true;
  }
  if (action === "rename-inline") {
    if (!inlineTitle) return errCard("Use /renamechat <number|title> | <new title>.");
    session.title = inlineTitle.slice(0, 200); session.updated_at = fpNow();
    await fpUpsertSession(env, session);
    return showChats(`✏️ Renamed to <b>${session.number}. ${escapeHtml(session.title)}</b>.`);
  }
  if (action === "archive") {
    if (!session.archived) {
      if (session.id === state.active_id) {
        const cand = fpNextActive(state, session.id);
        if (!cand) return errCard("The last active Telegram chat cannot be archived. Create another chat first.");
        state.active_id = cand.id;
      }
      session.archived = true; session.updated_at = fpNow();
      await fpUpsertSession(env, session); await fpSaveActiveSession(env, state.active_id);
    }
    await answer("Archived");
    return showChats(`🗄 Archived <b>${session.number}. ${escapeHtml(session.title)}</b>.`);
  }
  if (action === "restore") {
    if (session.archived) {
      session.archived = false; session.updated_at = fpNow();
      await fpUpsertSession(env, session);
    }
    await answer("Restored");
    return showChats(`♻️ Restored <b>${session.number}. ${escapeHtml(session.title)}</b>.`);
  }
  if (action === "delete") {
    await answer("Delete?");
    await fpSendCard(env, chat.id, {
      text: `🗑 Delete <b>${session.number}. ${escapeHtml(session.title)}</b>?\nIts history will be permanently deleted. This cannot be undone.`,
      reply_markup: { inline_keyboard: [[
        { text: "🗑 Yes, delete", callback_data: `sess:delete-confirm:${session.id}` },
        { text: "Cancel", callback_data: `sess:delete-cancel:${session.id}` }]] } }, editId);
    return true;
  }
  if (action === "delete-cancel") { await answer("Cancelled"); return showChats("Delete cancelled."); }
  if (action === "delete-confirm") {
    if (!session.archived && session.id === state.active_id) {
      const cand = fpNextActive(state, session.id);
      if (!cand) return errCard("The last active Telegram chat cannot be deleted. Create another chat first.");
      state.active_id = cand.id;
    }
    const queued = await fpQueueStructured(env, update, sender, chat,
      { fastpath_session_delete: { session_id: session.id, title: session.title } }, null);
    if (!queued) return errCard("Could not queue history deletion; the chat was not deleted.");
    const deletedAt = fpNow();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM tg_sessions WHERE id = ?").bind(session.id),
      env.DB.prepare("INSERT OR REPLACE INTO tg_session_tombstones (id, deleted_at) VALUES (?, ?)").bind(session.id, deletedAt),
      fpSettingStmt(env, "fp_active_session", state.active_id, deletedAt),
    ]);
    state.sessions = state.sessions.filter(s => s.id !== session.id);
    await answer("Deleted");
    return showChats(`🗑 Deleted <b>${session.number}. ${escapeHtml(session.title)}</b>. History cleanup queued.`);
  }
  return false;
}
