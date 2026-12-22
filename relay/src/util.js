import { API_SCHEMA_VERSION } from "./config.js";

export function normalizeCommand(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const token = trimmed.split(/\s+/)[0].slice(1);
  const bare = token.split("@")[0].toLowerCase();
  return bare || null;
}

export function commandForText(text) {
  const command = normalizeCommand(text);
  if (command) return command;
  if (typeof text === "string" && text.trim().toLowerCase() === "● status") return "status";
  return null;
}

export function senderOf(u) {
  return u.message?.from ?? u.edited_message?.from ?? u.callback_query?.from
    ?? u.my_chat_member?.from ?? u.message_reaction?.user ?? null;
}
export function chatOf(u) {
  return u.message?.chat ?? u.edited_message?.chat ?? u.callback_query?.message?.chat
    ?? u.my_chat_member?.chat ?? u.message_reaction?.chat ?? null;
}

export function parseJsonOrNull(raw) {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function leaseExpiredError(nowIso) {
  return { code: "lease_expired", message: "Claim lease expired", retryable: true, at: nowIso };
}

export function apiError(status, code, message) {
  return Response.json(
    { schema_version: API_SCHEMA_VERSION, ok: false, error: { code, message } },
    { status }
  );
}

export const WAKE_KEY_HASH_RE = /^[0-9a-f]{64}$/;

export async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

export function constantTimeStringEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const maxLength = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLength; i++) {
    const aCode = i < a.length ? a.charCodeAt(i) : 0;
    const bCode = i < b.length ? b.charCodeAt(i) : 0;
    diff |= aCode ^ bCode;
  }
  return diff === 0;
}

export function telegramPassthroughJson(result) {
  const base = result && typeof result === "object" && !Array.isArray(result) ? { ...result } : { ok: false };
  return { ...base, schema_version: API_SCHEMA_VERSION };
}

export async function readJsonObjectBody(req) {
  const text = await req.text().catch(() => "");
  if (!text.trim()) return { ok: true, body: {} };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false };
  return { ok: true, body: parsed };
}

export function outboundItemJson(row) {
  return {
    id: row.id,
    idempotency_key: row.idempotency_key,
    correlation_id: row.correlation_id ?? null,
    type: row.type,
    status: row.status,
    outcome: row.outcome ?? null,
    origin: row.origin,
    supersede_key: row.supersede_key ?? null,
    attempts: row.attempts,
    error: parseJsonOrNull(row.error),
    telegram_message_id: row.telegram_message_id ?? null,
    scheduled_for: row.scheduled_for ?? null,
    next_attempt_at: row.next_attempt_at ?? null,
    discarded_at: row.discarded_at ?? null,
    created_at: row.created_at,
    delivered_at: row.delivered_at ?? null,
    dead_at: row.dead_at ?? null,
  };
}

export function actionJson(row) {
  return {
    update_id: row.update_id,
    action_key: row.action_key,
    status: row.status,
    detail: row.detail ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

