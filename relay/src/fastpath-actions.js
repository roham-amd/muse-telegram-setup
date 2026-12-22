import { escapeHtml, parseJsonOrNull } from "./util.js";
import { tg } from "./telegram.js";
import { fpNow, fpSettingStmt, fpLoadPending } from "./fastpath-store.js";
import { fpSendCard } from "./fastpath-cards.js";

export async function fpQueueStructured(env, update, sender, chat, extra, ackMessageId) {
  const payload = { ...update, ...extra };
  const cmd = extra.fastpath_decision ? "decision"
    : extra.fastpath_newchat ? "newchat-task"
    : extra.fastpath_session_delete ? "session-delete"
    : extra.fastpath_cancel ? "cancel"
    : "structured";
  const inserted = await env.DB.prepare(
    `INSERT OR IGNORE INTO queue (update_id, payload, ack_message_id, received_at, status, sender_id, chat_type, command)
     VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`
  ).bind(update.update_id, JSON.stringify(payload), ackMessageId, fpNow(),
    sender?.id ?? null, chat?.type ?? null, cmd).run();
  return !!inserted?.meta?.changes;
}

export async function fpDecide(env, update, sender, chat, id, choice, via) {
  const row = await env.DB.prepare("SELECT * FROM tg_pending WHERE id = ?").bind(id).first();
  if (!row) return { handled: false };
  const action = parseJsonOrNull(row.payload);
  if (!action) return { handled: false };
  const editId = update.callback_query?.message?.message_id ?? null;
  const currentStatus = row.status ?? action.status ?? "pending";
  if (currentStatus !== "pending") {
    if (update.callback_query) await tg(env, "answerCallbackQuery",
      { callback_query_id: update.callback_query.id, text: "Already decided." });
    await fpSendCard(env, chat.id, { text: "That choice was already decided.",
      reply_markup: { inline_keyboard: [[{ text: "🔐 Approvals", callback_data: "menu:pending" }]] } }, editId);
    return { handled: true };
  }
  const expiresAt = action.expires_at ?? row.expires_at;
  if (expiresAt && Date.parse(expiresAt) <= Date.now()) {
    if (update.callback_query) await tg(env, "answerCallbackQuery",
      { callback_query_id: update.callback_query.id, text: "That choice expired." });
    await fpSendCard(env, chat.id, { text: "That choice has expired.",
      reply_markup: { inline_keyboard: [[{ text: "🔐 Approvals", callback_data: "menu:pending" }]] } }, editId);
    return { handled: true };
  }
  const isApprove = choice === "approve", isDeny = choice === "deny";
  action.status = isApprove ? "approved" : isDeny ? "denied" : "decided";
  if (!isApprove && !isDeny) {
    action.choice = choice;
    if (action.options?.[choice]) action.choice_label = action.options[choice];
  }
  action.decided_at = fpNow(); action.decided_via = via;
  const upd = await env.DB.prepare(
    "UPDATE tg_pending SET payload = ?, status = ?, updated_at = ? WHERE id = ? AND status = 'pending'"
  ).bind(JSON.stringify(action), action.status, fpNow(), id).run();
  if (!upd?.meta?.changes) {
    if (update.callback_query) await tg(env, "answerCallbackQuery",
      { callback_query_id: update.callback_query.id, text: "Already decided." });
    return { handled: true }; // lost race: already decided
  }
  const label = action.choice_label ?? (isApprove ? "Approve" : isDeny ? "Deny" : String(choice));
  const followUp = isDeny ? "Muse will stand down." : isApprove ? "Muse will carry it out." : "Muse will use this choice.";
  const ackId = await fpSendCard(env, chat.id,
    { text: `✅ Recorded: <b>${escapeHtml(String(label))}</b>\n${followUp}`,
      reply_markup: { inline_keyboard: [[{ text: "🔐 Approvals", callback_data: "menu:pending" },
        { text: "☰ Menu", callback_data: "menu:menu" }]] } }, editId);
  let queued = false;
  try {
    queued = await fpQueueStructured(env, update, sender, chat,
      { fastpath_decision: { id, choice, status: action.status, description: action.description ?? null } }, ackId);
  } catch {
    queued = false;
  }
  if (!queued) {
    await env.DB.prepare(
      "UPDATE tg_pending SET payload = ?, status = ?, updated_at = ? WHERE id = ?"
    ).bind(row.payload, row.status ?? "pending", row.updated_at ?? fpNow(), id).run();
    if (update.callback_query) await tg(env, "answerCallbackQuery",
      { callback_query_id: update.callback_query.id, text: "Could not record." });
    await fpSendCard(env, chat.id, { text: "⚠️ Could not record that choice. Please try again.",
      reply_markup: { inline_keyboard: [[{ text: "🔐 Approvals", callback_data: "menu:pending" }]] } }, ackId);
    return { handled: true };
  }
  if (update.callback_query) await tg(env, "answerCallbackQuery",
    { callback_query_id: update.callback_query.id, text: "Recorded." });
  return { handled: true };
}

export async function fpSyncPending(env, body) {
  const actions = body?.actions;
  if (!actions || typeof actions !== "object" || Array.isArray(actions)) return null;
  const entries = Object.entries(actions);
  if (entries.length > 500) return null;
  const now = fpNow();
  const incoming = new Map();
  for (const [id, a] of entries) {
    if (typeof id !== "string" || id.length < 1 || id.length > 56 ||
        !a || typeof a !== "object" || Array.isArray(a)) return null;
    if (a.status !== undefined && typeof a.status !== "string") return null;
    if (a.expires_at !== undefined && a.expires_at !== null && typeof a.expires_at !== "string") return null;
    incoming.set(id, { ...a, status: String(a.status ?? "pending") });
  }
  const existingRows = (await env.DB.prepare("SELECT id, status FROM tg_pending").all()).results ?? [];
  const existing = new Map(existingRows.map(r => [r.id, r.status]));
  const stmts = [];
  for (const id of existing.keys()) {
    if (!incoming.has(id)) stmts.push(env.DB.prepare("DELETE FROM tg_pending WHERE id = ?").bind(id));
  }
  for (const [id, a] of incoming) {
    const currentStatus = existing.get(id);
    // Never resurrect a decision recorded in the Worker.
    if (currentStatus !== undefined && currentStatus !== "pending" && a.status === "pending") continue;
    stmts.push(env.DB.prepare(
      `INSERT INTO tg_pending (id, payload, status, expires_at, updated_at) VALUES (?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET payload=excluded.payload, status=excluded.status,
         expires_at=excluded.expires_at, updated_at=excluded.updated_at`
    ).bind(id, JSON.stringify(a), a.status, a.expires_at ?? null, now));
  }
  stmts.push(fpSettingStmt(env, "fp_pending_synced_at", now, now));
  await env.DB.batch(stmts);
  return fpLoadPending(env);
}
