import { cfg } from "./config.js";
import { parseJsonOrNull, escapeHtml } from "./util.js";
import { getSetting, setSetting, readPauseState } from "./settings.js";
import { ensureSchema } from "./schema.js";
import { reapExpiredQueueLeases, nextBackoffIso } from "./queue.js";
import { deliverOutboundItem } from "./outbound.js";
import { recoveryMarkup } from "./recovery.js";

export const SWEEPER_STALE_TEXT = "⏳ Still working on this — Muse hasn't finished yet. I'll update this card when it does.";
export const SWEEPER_DEAD_TEXT = "⚠️ I couldn't complete this request. Check /status or try again.";
export const MAINTENANCE_DELIVERY_LIMIT = 4;
export const MAINTENANCE_CANDIDATE_LIMIT = 4;
export const OUTBOUND_LEASE_REAP_LIMIT = 50;

export function sweeperChatId(env, payloadRaw) {
  const update = parseJsonOrNull(payloadRaw);
  const chat = update
    ? (update.message?.chat ?? update.edited_message?.chat ?? update.callback_query?.message?.chat
      ?? update.my_chat_member?.chat ?? update.message_reaction?.chat ?? null)
    : null;
  if (chat && chat.id !== undefined && chat.id !== null) return String(chat.id);
  return String(env.OWNER_ID);
}

export async function reapExpiredOutboundLeases(env, nowIso, nowMs) {
  const { outboundMaxAttempts } = cfg(env);
  const { results } = await env.DB.prepare(
    `SELECT id, type, attempts, claim_token FROM outbound
     WHERE status = 'pending' AND claim_token IS NOT NULL
       AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
     ORDER BY updated_at ASC LIMIT ?`
  ).bind(nowIso, OUTBOUND_LEASE_REAP_LIMIT).all();
  if (!results || results.length === 0) return 0;
  const statements = [];
  for (const row of results) {
    if (row.type === "text") {
      const error = {
        code: "ambiguous_send",
        message: "Telegram send may have been delivered; not retrying automatically",
        retryable: false,
        at: nowIso,
      };
      statements.push(env.DB.prepare(
        `UPDATE outbound
         SET status = 'uncertain', error = ?, updated_at = ?,
             claim_token = NULL, lease_expires_at = NULL, next_attempt_at = NULL
         WHERE id = ? AND status = 'pending' AND claim_token = ?`
      ).bind(JSON.stringify(error), nowIso, row.id, row.claim_token));
    } else {
      const error = {
        code: "lease_expired",
        message: "Outbound delivery lease expired",
        retryable: true,
        at: nowIso,
      };
      if (row.attempts >= outboundMaxAttempts) {
        const deadError = { ...error, retryable: false };
        statements.push(env.DB.prepare(
          `UPDATE outbound
           SET status = 'dead', dead_at = ?, error = ?, updated_at = ?,
               claim_token = NULL, lease_expires_at = NULL, next_attempt_at = NULL
           WHERE id = ? AND status = 'pending' AND claim_token = ?`
        ).bind(nowIso, JSON.stringify(deadError), nowIso, row.id, row.claim_token));
      } else {
        statements.push(env.DB.prepare(
          `UPDATE outbound
           SET status = 'pending', next_attempt_at = ?, error = ?, updated_at = ?,
               claim_token = NULL, lease_expires_at = NULL
           WHERE id = ? AND status = 'pending' AND claim_token = ?`
        ).bind(nextBackoffIso(row.attempts, nowMs), JSON.stringify(error), nowIso, row.id, row.claim_token));
      }
    }
  }
  const batchResults = await env.DB.batch(statements);
  return batchResults.reduce((sum, r) => sum + (r?.meta?.changes ?? 0), 0);
}

export async function deliverDueOutbound(env, nowIso, limit = MAINTENANCE_DELIVERY_LIMIT) {
  const { results } = await env.DB.prepare(
    `SELECT id FROM outbound
     WHERE status = 'pending'
       AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
       AND claim_token IS NULL
     ORDER BY created_at ASC, id ASC
     LIMIT ?`
  ).bind(nowIso, limit).all();
  for (const row of results ?? []) {
    await deliverOutboundItem(env, row.id, nowIso);
  }
}

export async function enqueueSweeperEdit(env, { idempotencyKey, chatId, messageId, text, nowIso, replyMarkup = null }) {
  const supersedeKey = `card:${chatId}:${messageId}`;
  const id = crypto.randomUUID();
  const replyMarkupJson = replyMarkup ? JSON.stringify(replyMarkup) : null;
  const insert = env.DB.prepare(
    `INSERT OR IGNORE INTO outbound (
       id, idempotency_key, type, chat_id, text, message_id, parse_mode, reply_markup, status, origin,
       supersede_key, attempts, created_at, updated_at
     )
     SELECT ?, ?, 'edit', ?, ?, ?, NULL, ?, 'pending', 'sweeper', ?, 0, ?, ?
     WHERE NOT EXISTS (
       SELECT 1 FROM outbound
       WHERE supersede_key = ? AND origin = 'api' AND status IN ('pending', 'delivered')
     )`
  ).bind(id, idempotencyKey, chatId, text, messageId, replyMarkupJson, supersedeKey, nowIso, nowIso, supersedeKey);
  const supersede = env.DB.prepare(
    `UPDATE outbound
     SET status = 'superseded', updated_at = ?, claim_token = NULL, lease_expires_at = NULL, next_attempt_at = NULL
     WHERE supersede_key = ? AND origin = 'sweeper' AND status = 'pending' AND id != ?
       AND EXISTS (SELECT 1 FROM outbound WHERE id = ?)`
  ).bind(nowIso, supersedeKey, id, id);
  // One batch call is the common path: conditional insert + supersede in a transaction.
  const results = await env.DB.batch([insert, supersede]);
  if ((results?.[0]?.meta?.changes ?? 0) > 0) return "enqueued";

  // Only when the insert was ignored/blocked do we classify the reason in one query.
  const fallback = await env.DB.prepare(
    `SELECT
       EXISTS(SELECT 1 FROM outbound WHERE idempotency_key = ?) AS has_key,
       EXISTS(SELECT 1 FROM outbound WHERE supersede_key = ? AND origin = 'api' AND status = 'delivered') AS has_delivered,
       EXISTS(SELECT 1 FROM outbound WHERE supersede_key = ? AND origin = 'api' AND status = 'pending') AS has_pending`
  ).bind(idempotencyKey, supersedeKey, supersedeKey).first();
  if (fallback?.has_key) return "skipped";
  if (fallback?.has_delivered) return "skipped";
  if (fallback?.has_pending) return "deferred";
  // The blocking API edit may have transitioned between the batch and this
  // SELECT (or the insert was otherwise ignored); defer so the next cron run retries.
  return "deferred";
}

export async function processStaleNotices(env, nowIso, nowMs, staleAfterSeconds) {
  const cutoffIso = new Date(nowMs - staleAfterSeconds * 1000).toISOString();
  const resumedAt = await getSetting(env, "resumed_at");
  if (resumedAt !== null && resumedAt > cutoffIso) return;
  const { results } = await env.DB.prepare(
    `SELECT update_id, payload, ack_message_id FROM queue
     WHERE status IN ('pending', 'claimed')
       AND ack_message_id IS NOT NULL
       AND stale_notified_at IS NULL
       AND received_at <= ?
     ORDER BY update_id ASC
     LIMIT ?`
  ).bind(cutoffIso, MAINTENANCE_CANDIDATE_LIMIT).all();
  if (!results || results.length === 0) return;
  const updates = [];
  for (const row of results) {
    const chatId = sweeperChatId(env, row.payload);
    const outcome = await enqueueSweeperEdit(env, {
      idempotencyKey: `sweep:stale:${chatId}:${row.ack_message_id}`,
      chatId,
      messageId: row.ack_message_id,
      text: SWEEPER_STALE_TEXT,
      nowIso,
    });
    if (outcome !== "deferred") {
      updates.push(env.DB.prepare(
        "UPDATE queue SET stale_notified_at = ? WHERE update_id = ? AND stale_notified_at IS NULL"
      ).bind(nowIso, row.update_id));
    }
  }
  if (updates.length > 0) await env.DB.batch(updates);
}

export async function processDeadNotices(env, nowIso) {
  const { results } = await env.DB.prepare(
    `SELECT update_id, payload, ack_message_id FROM queue
     WHERE status = 'dead' AND ack_message_id IS NOT NULL AND dead_notified_at IS NULL
     ORDER BY update_id ASC
     LIMIT ?`
  ).bind(MAINTENANCE_CANDIDATE_LIMIT).all();
  if (!results || results.length === 0) return;
  const updates = [];
  for (const row of results) {
    const chatId = sweeperChatId(env, row.payload);
    const outcome = await enqueueSweeperEdit(env, {
      idempotencyKey: `sweep:dead:${row.update_id}`,
      chatId,
      messageId: row.ack_message_id,
      text: SWEEPER_DEAD_TEXT,
      replyMarkup: recoveryMarkup("q", row.update_id),
      nowIso,
    });
    if (outcome !== "deferred") {
      updates.push(env.DB.prepare(
        "UPDATE queue SET dead_notified_at = ? WHERE update_id = ? AND dead_notified_at IS NULL"
      ).bind(nowIso, row.update_id));
    }
  }
  if (updates.length > 0) await env.DB.batch(updates);
}

export async function processOutboundRecoveryNotices(env, nowIso) {
  const { results } = await env.DB.prepare(
    `SELECT id, idempotency_key, correlation_id, type, status, attempts, error
     FROM outbound
     WHERE status IN ('dead', 'uncertain')
       AND recovery_notified_at IS NULL
       AND origin != 'recovery'
     ORDER BY updated_at ASC, id ASC
     LIMIT ?`
  ).bind(MAINTENANCE_CANDIDATE_LIMIT).all();
  if (!results || results.length === 0) return;
  for (const row of results) {
    const error = parseJsonOrNull(row.error);
    const heading = row.status === "uncertain"
      ? "⚠️ <b>Outbound delivery uncertain</b>"
      : "⚠️ <b>Outbound delivery failed</b>";
    const lines = [
      heading,
      `Type: ${escapeHtml(row.type)} · Attempts: ${Number(row.attempts ?? 0)}`,
    ];
    if (error) {
      lines.push(`Error: <code>${escapeHtml(error.code)}</code> — ${escapeHtml(String(error.message ?? "").slice(0, 300))}`);
    }
    lines.push(`Key: <code>${escapeHtml(row.idempotency_key)}</code>`);
    const noticeId = crypto.randomUUID();
    const markup = JSON.stringify(recoveryMarkup("o", row.id));
    const insert = env.DB.prepare(
      `INSERT OR IGNORE INTO outbound (
         id, idempotency_key, correlation_id, type, chat_id, text, parse_mode, reply_markup,
         status, origin, attempts, created_at, updated_at
       ) VALUES (?, ?, ?, 'text', ?, ?, 'HTML', ?, 'pending', 'recovery', 0, ?, ?)`
    ).bind(
      noticeId,
      `recover:notice:${row.id}`,
      row.correlation_id ?? null,
      String(env.OWNER_ID),
      lines.join("\n"),
      markup,
      nowIso,
      nowIso,
    );
    const mark = env.DB.prepare(
      "UPDATE outbound SET recovery_notified_at = ? WHERE id = ? AND recovery_notified_at IS NULL"
    ).bind(nowIso, row.id);
    await env.DB.batch([insert, mark]);
  }
}

export async function purgeRetention(env, nowIso, nowMs, { retentionDays, deadRetentionDays }) {
  const retentionCutoff = new Date(nowMs - retentionDays * 86400 * 1000).toISOString();
  const deadCutoff = new Date(nowMs - deadRetentionDays * 86400 * 1000).toISOString();
  await env.DB.batch([
    env.DB.prepare(
      "DELETE FROM queue WHERE status = 'done' AND acked_at IS NOT NULL AND acked_at <= ?"
    ).bind(retentionCutoff),
    env.DB.prepare(
      "DELETE FROM queue WHERE status = 'dead' AND dead_at IS NOT NULL AND dead_at <= ?"
    ).bind(deadCutoff),
    env.DB.prepare(
      "DELETE FROM outbound WHERE status IN ('delivered', 'superseded', 'discarded') AND updated_at <= ?"
    ).bind(retentionCutoff),
    env.DB.prepare(
      "DELETE FROM outbound WHERE status IN ('dead', 'uncertain') AND updated_at <= ?"
    ).bind(deadCutoff),
    env.DB.prepare(
      "DELETE FROM cache WHERE expires_at IS NOT NULL AND expires_at <= ?"
    ).bind(nowIso),
    env.DB.prepare(
      "DELETE FROM actions WHERE updated_at <= ?"
    ).bind(deadCutoff),
    env.DB.prepare(
      "DELETE FROM tg_seen WHERE seen_at <= ?"
    ).bind(retentionCutoff),
    env.DB.prepare(
      "DELETE FROM tg_pending WHERE status != 'pending' AND updated_at <= ?"
    ).bind(retentionCutoff),
    env.DB.prepare(
      "DELETE FROM tg_pending WHERE expires_at IS NOT NULL AND expires_at <= ?"
    ).bind(nowIso),
    env.DB.prepare(
      "DELETE FROM tg_session_tombstones WHERE deleted_at <= ?"
    ).bind(retentionCutoff),
  ]);
}

export async function runMaintenance(env) {
  await ensureSchema(env);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const { staleAfterSeconds, retentionDays, deadRetentionDays } = cfg(env);
  await setSetting(env, "cron_last_run_at", nowIso, nowIso);
  await reapExpiredQueueLeases(env, nowIso);
  await reapExpiredOutboundLeases(env, nowIso, nowMs);
  await deliverDueOutbound(env, nowIso, MAINTENANCE_DELIVERY_LIMIT);
  const pauseState = await readPauseState(env);
  if (!pauseState.paused) {
    await processStaleNotices(env, nowIso, nowMs, staleAfterSeconds);
  }
  await processDeadNotices(env, nowIso);
  await processOutboundRecoveryNotices(env, nowIso);
  await purgeRetention(env, nowIso, nowMs, { retentionDays, deadRetentionDays });
}

