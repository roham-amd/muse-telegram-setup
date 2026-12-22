import {
  API_SCHEMA_VERSION,
  WORKER_VERSION,
  CRON_STALE_AFTER_SECONDS,
} from "./config.js";
import { tg } from "./telegram.js";
import { parseJsonOrNull, outboundItemJson, actionJson } from "./util.js";
import { getSetting, ownerIdOf, PAUSED_CONTROL_PREDICATE } from "./settings.js";

export async function buildTrace(env, updateId) {
  const key = `u:${updateId}`;
  const queueRow = await env.DB.prepare(
    "SELECT * FROM queue WHERE update_id = ?"
  ).bind(updateId).first();
  const outboundRows = await env.DB.prepare(
    `SELECT * FROM outbound
     WHERE correlation_id = ? OR idempotency_key LIKE ?
     ORDER BY created_at ASC, id ASC
     LIMIT 200`
  ).bind(key, `${key}:%`).all();
  const actionRows = await env.DB.prepare(
    `SELECT * FROM actions
     WHERE update_id = ?
     ORDER BY updated_at ASC, action_key ASC
     LIMIT 200`
  ).bind(updateId).all();

  const timeline = [];
  const add = (at, event, detail) => {
    if (typeof at !== "string" || at.length === 0) return;
    const entry = { at, event };
    if (detail !== undefined && detail !== null) entry.detail = detail;
    timeline.push(entry);
  };
  if (queueRow) {
    add(queueRow.received_at, "received", key);
    add(queueRow.wake_at, "woken", key);
    add(queueRow.first_claimed_at, "first_claimed", key);
    add(queueRow.claimed_at, "claimed", key);
    add(queueRow.stale_notified_at, "stale_notified", key);
    add(queueRow.acked_at, "acked", key);
    add(queueRow.dead_at, "dead", key);
    add(queueRow.dead_notified_at, "dead_notified", key);
  }
  const outboundItems = (outboundRows.results ?? []).map(row => {
    const item = outboundItemJson(row);
    add(row.created_at, "outbound_created", row.idempotency_key);
    add(row.claimed_at, "outbound_claimed", row.idempotency_key);
    add(row.delivered_at, "outbound_delivered", row.idempotency_key);
    add(row.dead_at, "outbound_dead", row.idempotency_key);
    add(row.discarded_at, "outbound_discarded", row.idempotency_key);
    if (row.status === "uncertain") add(row.updated_at, "outbound_uncertain", row.idempotency_key);
    return item;
  });
  const actionItems = (actionRows.results ?? []).map(row => {
    add(row.updated_at, `action_${row.status}`, row.action_key);
    return actionJson(row);
  });
  timeline.sort((a, b) => {
    const diff = Date.parse(a.at) - Date.parse(b.at);
    return diff !== 0 && Number.isFinite(diff) ? diff : a.at.localeCompare(b.at);
  });
  return {
    queue: queueRow ? {
      key,
      update_id: queueRow.update_id,
      update: parseJsonOrNull(queueRow.payload),
      ack_message_id: queueRow.ack_message_id ?? null,
      received_at: queueRow.received_at,
      status: queueRow.status,
      attempts: queueRow.attempts,
      claimed_at: queueRow.claimed_at ?? null,
      first_claimed_at: queueRow.first_claimed_at ?? null,
      lease_expires_at: queueRow.lease_expires_at ?? null,
      next_attempt_at: queueRow.next_attempt_at ?? null,
      last_error: parseJsonOrNull(queueRow.last_error),
      acked_at: queueRow.acked_at ?? null,
      dead_at: queueRow.dead_at ?? null,
      stale_notified_at: queueRow.stale_notified_at ?? null,
      dead_notified_at: queueRow.dead_notified_at ?? null,
      wake_at: queueRow.wake_at ?? null,
    } : null,
    outbound: outboundItems,
    actions: actionItems,
    timeline,
  };
}

export async function buildDoctor(env, origin) {
  const nowMs = Date.now();
  const checkedAt = new Date(nowMs).toISOString();
  const hasValue = (value) => typeof value === "string" && value.trim().length > 0;
  const missingSecrets = [];
  for (const name of ["BOT_TOKEN", "WEBHOOK_SECRET", "RELAY_API_KEY", "OWNER_ID"]) {
    if (!hasValue(env[name])) missingSecrets.push(name);
  }
  const checks = [];
  checks.push({
    id: "secrets",
    ok: missingSecrets.length === 0,
    detail: missingSecrets.length === 0
      ? "BOT_TOKEN, WEBHOOK_SECRET, RELAY_API_KEY, OWNER_ID are set"
      : `missing: ${missingSecrets.join(", ")}`,
  });
  const ownerRaw = env.OWNER_ID;
  const ownerOk = (typeof ownerRaw === "string" && /^[1-9]\d*$/.test(ownerRaw))
    || (Number.isSafeInteger(ownerRaw) && ownerRaw > 0);
  checks.push({
    id: "owner_lock",
    ok: ownerOk,
    detail: ownerOk ? "OWNER_ID is a positive integer" : "OWNER_ID must be a positive integer",
  });

  let schemaOk = false;
  let schemaDetail = "D1 schema could not be read";
  let cronOk = false;
  let cronDetail = "cron heartbeat could not be read";
  try {
    const markerRows = await env.DB.prepare(
      "SELECT key, value FROM settings WHERE key IN ('db_schema_version', 'relay_v12_ready')"
    ).all();
    const markers = new Map((markerRows.results ?? []).map(r => [r.key, r.value]));
    schemaOk = markers.get("db_schema_version") === String(API_SCHEMA_VERSION)
      && markers.get("relay_v12_ready") === "1";
    schemaDetail = `schema ${markers.get("db_schema_version") ?? "missing"}; v1.2 migration ${markers.get("relay_v12_ready") === "1" ? "ready" : "not ready"}`;
    const lastRun = await getSetting(env, "cron_last_run_at");
    if (!lastRun) {
      cronOk = false;
      cronDetail = "no cron heartbeat recorded; add the * * * * * Cron Trigger";
    } else {
      const lastMs = Date.parse(lastRun);
      const ageSeconds = Number.isFinite(lastMs) ? Math.max(0, Math.floor((nowMs - lastMs) / 1000)) : null;
      cronOk = ageSeconds !== null && ageSeconds <= CRON_STALE_AFTER_SECONDS;
      cronDetail = cronOk
        ? `last run ${ageSeconds}s ago (${lastRun})`
        : `stale or invalid heartbeat: ${lastRun}`;
    }
  } catch {
    // checks below keep their failure defaults
  }
  checks.push({ id: "schema", ok: schemaOk, detail: schemaDetail });
  checks.push({ id: "cron", ok: cronOk, detail: cronDetail });

  const hasBotToken = hasValue(env.BOT_TOKEN);
  if (!hasBotToken) {
    checks.push({ id: "bot_token", ok: false, detail: "skipped: BOT_TOKEN is missing" });
    checks.push({ id: "webhook", ok: false, detail: "skipped: BOT_TOKEN is missing" });
    checks.push({ id: "bot_commands", ok: false, detail: "skipped: BOT_TOKEN is missing" });
  } else {
    const me = await tg(env, "getMe", {});
    const username = me?.result?.username;
    const botOk = Boolean(me?.ok && typeof username === "string" && username.length > 0);
    checks.push({
      id: "bot_token",
      ok: botOk,
      detail: botOk ? `bot identity @${username}` : "Telegram getMe failed; check BOT_TOKEN",
    });
    const info = await tg(env, "getWebhookInfo", {});
    const result = info?.result && typeof info.result === "object" ? info.result : null;
    const expectedUrl = `${origin}/telegram`;
    const actualUrl = typeof result?.url === "string" ? result.url : "";
    const webhookOk = Boolean(info?.ok && actualUrl === expectedUrl);
    let webhookDetail = webhookOk
      ? `webhook matches ${expectedUrl}`
      : `expected ${expectedUrl}, got ${actualUrl || "none"}`;
    if (typeof result?.last_error_message === "string" && result.last_error_message.length > 0) {
      webhookDetail += `; Telegram error: ${result.last_error_message.slice(0, 200)}`;
    }
    checks.push({ id: "webhook", ok: webhookOk, detail: webhookDetail });
    const commands = await tg(env, "getMyCommands", {});
    const commandList = Array.isArray(commands?.result) ? commands.result : [];
    const commandsOk = Boolean(commands?.ok && commandList.length > 0);
    checks.push({
      id: "bot_commands",
      ok: commandsOk,
      detail: commandsOk
        ? `${commandList.length} bot command(s) registered`
        : "no bot commands registered; set them with setMyCommands/BotFather",
    });
  }

  return {
    schema_version: API_SCHEMA_VERSION,
    worker_version: WORKER_VERSION,
    ok: checks.every(check => check.ok),
    checked_at: checkedAt,
    checks,
    manual_steps: [
      "Send /menu in Telegram and tap a button to verify the live webhook, Worker, and Telegram path.",
      "Run relay.py status to check queue, outbound, action-ledger, and cron metrics.",
    ],
  };
}

export async function buildStatus(env) {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const settingsRows = await env.DB.prepare(
    "SELECT key, value, updated_at FROM settings WHERE key IN (?, ?, ?, ?)"
  ).bind("paused", "paused_since", "wake_key_hash", "cron_last_run_at").all();
  const settings = new Map((settingsRows.results ?? []).map(r => [r.key, r]));
  const paused = settings.get("paused")?.value === "1";
  const pausedSince = paused
    ? (settings.get("paused_since")?.value ?? settings.get("paused")?.updated_at ?? null)
    : null;
  const wakeKeyHash = settings.get("wake_key_hash")?.value;
  const keyRegistered = typeof wakeKeyHash === "string" && wakeKeyHash.length > 0;
  const cronLastRunAt = settings.get("cron_last_run_at")?.value ?? null;
  const cronLastMs = cronLastRunAt ? Date.parse(cronLastRunAt) : NaN;
  const cronAgeSeconds = Number.isFinite(cronLastMs)
    ? Math.max(0, Math.floor((nowMs - cronLastMs) / 1000))
    : null;
  const cronStale = cronAgeSeconds === null || cronAgeSeconds > CRON_STALE_AFTER_SECONDS;

  const queueRow = await env.DB.prepare(
    `SELECT
       COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
       COALESCE(SUM(CASE WHEN status = 'claimed' THEN 1 ELSE 0 END), 0) AS claimed,
       COALESCE(SUM(CASE WHEN status = 'dead' THEN 1 ELSE 0 END), 0) AS dead,
       COALESCE(SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END), 0) AS done_retained,
       MIN(CASE WHEN status = 'pending' THEN received_at END) AS oldest_pending_at,
       COALESCE(SUM(CASE WHEN status = 'pending' AND next_attempt_at IS NOT NULL AND next_attempt_at <= ? THEN 1 ELSE 0 END), 0) AS due_retries,
       COALESCE(SUM(CASE WHEN stale_notified_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS stale_notified,
       COALESCE(SUM(CASE WHEN first_claimed_at IS NOT NULL AND received_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS pickup_samples,
       AVG(CASE WHEN first_claimed_at IS NOT NULL AND received_at IS NOT NULL
                THEN MAX(0.0, (julianday(first_claimed_at) - julianday(received_at)) * 86400.0) END) AS avg_pickup_seconds,
       MAX(CASE WHEN first_claimed_at IS NOT NULL AND received_at IS NOT NULL
                THEN MAX(0.0, (julianday(first_claimed_at) - julianday(received_at)) * 86400.0) END) AS max_pickup_seconds
     FROM queue`
  ).bind(nowIso).first();
  const oldestMs = queueRow?.oldest_pending_at ? Date.parse(queueRow.oldest_pending_at) : NaN;
  const oldestPendingAge = Number.isFinite(oldestMs)
    ? Math.max(0, Math.floor((nowMs - oldestMs) / 1000))
    : null;
  const pickupSamples = Number(queueRow?.pickup_samples ?? 0);
  const roundSeconds = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : null;
  };

  const queueDead = await env.DB.prepare(
    `SELECT update_id, dead_at, last_error, attempts FROM queue
     WHERE status = 'dead'
     ORDER BY dead_at DESC, update_id DESC
     LIMIT 10`
  ).all();
  const queueDeadItems = (queueDead.results ?? []).map(r => ({
    key: `u:${r.update_id}`,
    dead_at: r.dead_at ?? null,
    error: parseJsonOrNull(r.last_error),
    attempts: r.attempts,
  }));

  let held = 0;
  if (paused) {
    const heldRow = await env.DB.prepare(
      `SELECT COUNT(*) AS c FROM queue
       WHERE status = 'pending'
         AND NOT (COALESCE(${PAUSED_CONTROL_PREDICATE}, 0) = 1)`
    ).bind(ownerIdOf(env)).first();
    held = Number(heldRow?.c ?? 0);
  }

  const outboundRow = await env.DB.prepare(
    `SELECT
       COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
       COALESCE(SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END), 0) AS delivered,
       COALESCE(SUM(CASE WHEN status = 'dead' THEN 1 ELSE 0 END), 0) AS dead,
       COALESCE(SUM(CASE WHEN status = 'superseded' THEN 1 ELSE 0 END), 0) AS superseded,
       COALESCE(SUM(CASE WHEN status = 'uncertain' THEN 1 ELSE 0 END), 0) AS uncertain,
       COALESCE(SUM(CASE WHEN status = 'discarded' THEN 1 ELSE 0 END), 0) AS discarded,
       COALESCE(SUM(CASE WHEN status = 'pending' AND next_attempt_at IS NOT NULL AND next_attempt_at <= ? THEN 1 ELSE 0 END), 0) AS due_retries
     FROM outbound`
  ).bind(nowIso).first();

  const actionRows = await env.DB.prepare(
    "SELECT status, COUNT(*) AS c FROM actions GROUP BY status"
  ).all();
  const actionCounts = { started: 0, succeeded: 0, failed: 0, unknown: 0 };
  for (const row of actionRows.results ?? []) {
    if (Object.prototype.hasOwnProperty.call(actionCounts, row.status)) {
      actionCounts[row.status] = Number(row.c ?? 0);
    }
  }

  const outboundDead = await env.DB.prepare(
    `SELECT idempotency_key, dead_at, error, attempts FROM outbound
     WHERE status IN ('dead', 'uncertain')
     ORDER BY COALESCE(dead_at, updated_at) DESC, updated_at DESC
     LIMIT 10`
  ).all();
  const outboundDeadItems = (outboundDead.results ?? []).map(r => ({
    idempotency_key: r.idempotency_key,
    dead_at: r.dead_at ?? null,
    error: parseJsonOrNull(r.error),
    attempts: r.attempts,
  }));

  const cacheRow = await env.DB.prepare(
    `SELECT
       COUNT(*) AS keys,
       COALESCE(SUM(CASE WHEN expires_at IS NOT NULL AND expires_at <= ? THEN 1 ELSE 0 END), 0) AS expired
     FROM cache`
  ).bind(nowIso).first();

  const wakeRow = await env.DB.prepare(
    "SELECT MAX(wake_at) AS last_wake_at FROM queue"
  ).first();

  return {
    schema_version: API_SCHEMA_VERSION,
    worker_version: WORKER_VERSION,
    ok: true,
    now: nowIso,
    queue: {
      pending: Number(queueRow?.pending ?? 0),
      claimed: Number(queueRow?.claimed ?? 0),
      dead: Number(queueRow?.dead ?? 0),
      done_retained: Number(queueRow?.done_retained ?? 0),
      oldest_pending_age_seconds: oldestPendingAge,
      due_retries: Number(queueRow?.due_retries ?? 0),
      stale_notified: Number(queueRow?.stale_notified ?? 0),
      pickup_latency_seconds: {
        avg: pickupSamples > 0 ? roundSeconds(queueRow?.avg_pickup_seconds) : null,
        max: pickupSamples > 0 ? roundSeconds(queueRow?.max_pickup_seconds) : null,
        samples: pickupSamples,
      },
      dead_items: queueDeadItems,
    },
    pause: {
      paused,
      paused_since: pausedSince,
      held,
    },
    outbound: {
      pending: Number(outboundRow?.pending ?? 0),
      delivered: Number(outboundRow?.delivered ?? 0),
      dead: Number(outboundRow?.dead ?? 0),
      superseded: Number(outboundRow?.superseded ?? 0),
      uncertain: Number(outboundRow?.uncertain ?? 0),
      discarded: Number(outboundRow?.discarded ?? 0),
      due_retries: Number(outboundRow?.due_retries ?? 0),
      dead_items: outboundDeadItems,
    },
    actions: actionCounts,
    cache: {
      keys: Number(cacheRow?.keys ?? 0),
      expired: Number(cacheRow?.expired ?? 0),
    },
    wake: {
      key_registered: keyRegistered,
      last_wake_at: wakeRow?.last_wake_at ?? null,
    },
    cron: {
      last_run_at: cronLastRunAt,
      age_seconds: cronAgeSeconds,
      stale: cronStale,
    },
  };
}

