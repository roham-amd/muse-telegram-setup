import { tg } from "./telegram.js";
import { parseJsonOrNull, escapeHtml } from "./util.js";
import { deliverOutboundItem } from "./outbound.js";

export const RECOVERY_CALLBACK_RE = /^(rq|ro):([rid]):([A-Za-z0-9_-]+)$/;

export function recoveryMarkup(kind, id) {
  const prefix = kind === "q" ? "rq" : "ro";
  return {
    inline_keyboard: [[
      { text: "🔁 Retry", callback_data: `${prefix}:r:${id}` },
      { text: "📋 Details", callback_data: `${prefix}:i:${id}` },
      { text: "🗑 Discard", callback_data: `${prefix}:d:${id}` },
    ]],
  };
}

export async function answerRecovery(env, cb, text, alert = false) {
  const params = { callback_query_id: cb.id, text: String(text).slice(0, 200) };
  if (alert) params.show_alert = true;
  await tg(env, "answerCallbackQuery", params);
}

export async function sendRecoveryDetails(env, chatId, text) {
  await tg(env, "sendMessage", { chat_id: chatId, text, parse_mode: "HTML" });
}

export function queueErrorLine(error) {
  return `Error: <code>${escapeHtml(error.code)}</code> — ${escapeHtml(String(error.message ?? "").slice(0, 300))}`;
}

export async function handleQueueRecovery(env, cb, chat, action, rawId) {
  if (!/^[1-9]\d*$/.test(rawId)) return answerRecovery(env, cb, "Invalid queue recovery id", true);
  const updateId = Number(rawId);
  if (!Number.isSafeInteger(updateId)) return answerRecovery(env, cb, "Invalid queue recovery id", true);
  if (action === "i") {
    const row = await env.DB.prepare(
      `SELECT update_id, received_at, status, attempts, claimed_at, dead_at, last_error
       FROM queue WHERE update_id = ?`
    ).bind(updateId).first();
    if (!row) return answerRecovery(env, cb, "Queue item not found", true);
    const lines = [
      `<b>Queue item u:${updateId}</b>`,
      `Status: <code>${escapeHtml(row.status)}</code>`,
      `Attempts: ${Number(row.attempts ?? 0)}`,
      `Received: ${escapeHtml(row.received_at)}`,
    ];
    if (row.claimed_at) lines.push(`Last claimed: ${escapeHtml(row.claimed_at)}`);
    if (row.dead_at) lines.push(`Dead at: ${escapeHtml(row.dead_at)}`);
    const error = parseJsonOrNull(row.last_error);
    if (error) lines.push(queueErrorLine(error));
    const actionsResult = await env.DB.prepare(
      `SELECT action_key, status FROM actions WHERE update_id = ?
       ORDER BY updated_at ASC, action_key ASC LIMIT 20`
    ).bind(updateId).all();
    const actions = actionsResult.results ?? [];
    if (actions.length > 0) {
      lines.push("", "<b>Action ledger</b>");
      for (const a of actions) {
        lines.push(`• <code>${escapeHtml(a.action_key)}</code>: ${escapeHtml(a.status)}`);
      }
    } else {
      lines.push("", "No action-ledger entries.");
    }
    await sendRecoveryDetails(env, chat.id, lines.join("\n"));
    return answerRecovery(env, cb, "Details sent");
  }
  if (action === "r") {
    const row = await env.DB.prepare("SELECT status FROM queue WHERE update_id = ?").bind(updateId).first();
    if (!row) return answerRecovery(env, cb, "Queue item not found", true);
    if (row.status !== "dead") return answerRecovery(env, cb, `Not retryable (status ${row.status})`, true);
    const blocked = await env.DB.prepare(
      `SELECT action_key, status FROM actions
       WHERE update_id = ? AND status IN ('started', 'unknown', 'succeeded')
       ORDER BY action_key ASC LIMIT 5`
    ).bind(updateId).all();
    if ((blocked.results ?? []).length > 0) {
      const summary = blocked.results.map(r => `${r.action_key}:${r.status}`).join(", ");
      return answerRecovery(
        env, cb,
        `Side effects recorded (${summary}); not auto-retrying. Use Details or Discard.`,
        true
      );
    }
    const res = await env.DB.prepare(
      `UPDATE queue
       SET status = 'pending', attempts = 0, next_attempt_at = NULL, last_error = NULL, dead_at = NULL,
           claim_token = NULL, claimed_at = NULL, lease_expires_at = NULL,
           stale_notified_at = NULL, dead_notified_at = NULL, wake_at = NULL
       WHERE update_id = ? AND status = 'dead'`
    ).bind(updateId).run();
    if (!(res?.meta?.changes > 0)) return answerRecovery(env, cb, "Not retryable", true);
    return answerRecovery(env, cb, "Queued for retry");
  }
  if (action === "d") {
    const nowIso = new Date().toISOString();
    const res = await env.DB.prepare(
      `UPDATE queue
       SET status = 'done', acked_at = ?, dead_at = NULL, claim_token = NULL,
           lease_expires_at = NULL, next_attempt_at = NULL
       WHERE update_id = ? AND status = 'dead'`
    ).bind(nowIso, updateId).run();
    if (!(res?.meta?.changes > 0)) return answerRecovery(env, cb, "Not discardable", true);
    return answerRecovery(env, cb, "Discarded");
  }
  return answerRecovery(env, cb, "Unknown recovery action", true);
}

export async function handleOutboundRecovery(env, cb, chat, action, id) {
  if (id.length > 64) return answerRecovery(env, cb, "Invalid outbound recovery id", true);
  if (action === "i") {
    const row = await env.DB.prepare("SELECT * FROM outbound WHERE id = ?").bind(id).first();
    if (!row) return answerRecovery(env, cb, "Outbound item not found", true);
    const lines = [
      "<b>Outbound item</b>",
      `Type: <code>${escapeHtml(row.type)}</code>`,
      `Status: <code>${escapeHtml(row.status)}</code>`,
      `Attempts: ${Number(row.attempts ?? 0)}`,
      `Idempotency key: <code>${escapeHtml(row.idempotency_key)}</code>`,
    ];
    if (row.correlation_id) lines.push(`Correlation: <code>${escapeHtml(row.correlation_id)}</code>`);
    if (row.scheduled_for) lines.push(`Scheduled for: ${escapeHtml(row.scheduled_for)}`);
    if (row.created_at) lines.push(`Created: ${escapeHtml(row.created_at)}`);
    if (row.delivered_at) lines.push(`Delivered: ${escapeHtml(row.delivered_at)}`);
    if (row.dead_at) lines.push(`Dead at: ${escapeHtml(row.dead_at)}`);
    if (row.discarded_at) lines.push(`Discarded: ${escapeHtml(row.discarded_at)}`);
    const error = parseJsonOrNull(row.error);
    if (error) lines.push(queueErrorLine(error));
    if (row.status === "uncertain") lines.push("Retrying an uncertain text send may duplicate it.");
    await sendRecoveryDetails(env, chat.id, lines.join("\n"));
    return answerRecovery(env, cb, "Details sent");
  }
  if (action === "r") {
    const row = await env.DB.prepare("SELECT status FROM outbound WHERE id = ?").bind(id).first();
    if (!row) return answerRecovery(env, cb, "Outbound item not found", true);
    if (row.status !== "dead" && row.status !== "uncertain") {
      return answerRecovery(env, cb, `Not retryable (status ${row.status})`, true);
    }
    const nowIso = new Date().toISOString();
    const res = await env.DB.prepare(
      `UPDATE outbound
       SET status = 'pending', attempts = 0, next_attempt_at = NULL, claim_token = NULL,
           claimed_at = NULL, lease_expires_at = NULL, error = NULL, dead_at = NULL,
           delivered_at = NULL, discarded_at = NULL, outcome = NULL, recovery_notified_at = NULL,
           updated_at = ?
       WHERE id = ? AND status IN ('dead', 'uncertain')`
    ).bind(nowIso, id).run();
    if (!(res?.meta?.changes > 0)) return answerRecovery(env, cb, "Not retryable", true);
    const item = await deliverOutboundItem(env, id, nowIso);
    return answerRecovery(env, cb, `Retried: ${item?.status ?? "pending"}`);
  }
  if (action === "d") {
    const nowIso = new Date().toISOString();
    const res = await env.DB.prepare(
      `UPDATE outbound
       SET status = 'discarded', discarded_at = ?, updated_at = ?, claim_token = NULL,
           lease_expires_at = NULL, next_attempt_at = NULL
       WHERE id = ? AND status IN ('dead', 'uncertain')`
    ).bind(nowIso, nowIso, id).run();
    if (!(res?.meta?.changes > 0)) return answerRecovery(env, cb, "Not discardable", true);
    return answerRecovery(env, cb, "Discarded");
  }
  return answerRecovery(env, cb, "Unknown recovery action", true);
}

export async function handleRecoveryCallback(env, cb, chat) {
  const match = RECOVERY_CALLBACK_RE.exec(String(cb.data ?? ""));
  if (!match) return answerRecovery(env, cb, "Unknown recovery action", true);
  const [, prefix, action, rawId] = match;
  if (prefix === "rq") return handleQueueRecovery(env, cb, chat, action, rawId);
  return handleOutboundRecovery(env, cb, chat, action, rawId);
}

