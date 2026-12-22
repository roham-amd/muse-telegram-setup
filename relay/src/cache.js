import { SCREEN_LABELS } from "./config.js";
import { normalizeCommand } from "./util.js";

export function screenCacheKey(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  const command = normalizeCommand(trimmed);
  if (command && ["today", "tasks", "chats", "pending", "status"].includes(command)) return command;
  return SCREEN_LABELS.get(trimmed.toLowerCase()) ?? null;
}

export async function lookupCache(env, key) {
  const row = await env.DB.prepare("SELECT value, expires_at FROM cache WHERE key = ?").bind(key).first();
  if (!row || !row.expires_at || !(Date.parse(row.expires_at) > Date.now())) return null;
  try {
    const parsed = JSON.parse(row.value);
    if (!parsed || typeof parsed.text !== "string") return null;
    return { text: parsed.text, reply_markup: parsed.reply_markup ?? null };
  } catch {
    return null;
  }
}

export async function storeCache(env, key, text, replyMarkup, ttlSeconds = 86400) {
  const now = new Date();
  const updatedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();
  await env.DB.prepare(
    `INSERT INTO cache (key, value, updated_at, expires_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, expires_at = excluded.expires_at`
  ).bind(key, JSON.stringify({ text, reply_markup: replyMarkup ?? null }), updatedAt, expiresAt).run();
  return expiresAt;
}
