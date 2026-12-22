// Shared Worker constants and env-derived configuration.
export const MENU = {
  inline_keyboard: [
    [{ text: "📅 Today", callback_data: "menu:today" }, { text: "✓ Tasks", callback_data: "menu:tasks" }],
    [{ text: "💬 Chats", callback_data: "menu:chats" }, { text: "🔐 Approvals", callback_data: "menu:pending" }],
    [{ text: "● Status", callback_data: "menu:status" }, { text: "＋ New chat", callback_data: "menu:newchat" }],
  ],
};

export const SCREEN_LABELS = new Map([
  ["📅 today", "today"],
  ["✓ tasks", "tasks"],
  ["💬 chats", "chats"],
  ["🔐 approvals", "pending"],
  ["● status", "status"],
]);

export const API_SCHEMA_VERSION = 1;
export const WORKER_VERSION = "1.0.1";
export const CRON_STALE_AFTER_SECONDS = 180;
export const ACTION_STATUSES = new Set(["started", "succeeded", "failed", "unknown"]);

export const DEFAULTS = {
  CLAIM_LEASE_SECONDS: 1800,
  MAX_ATTEMPTS: 3,
  STALE_AFTER_SECONDS: 600,
  RETENTION_DAYS: 7,
  DEAD_RETENTION_DAYS: 30,
  OUTBOUND_MAX_ATTEMPTS: 5,
  WAKE_RETRY_SECONDS: 600,
};

export function cfg(env) {
  const num = (name) => {
    const raw = env?.[name];
    if (raw === undefined || raw === null || raw === "") return DEFAULTS[name];
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : DEFAULTS[name];
  };
  return {
    claimLeaseSeconds: num("CLAIM_LEASE_SECONDS"),
    maxAttempts: num("MAX_ATTEMPTS"),
    staleAfterSeconds: num("STALE_AFTER_SECONDS"),
    retentionDays: num("RETENTION_DAYS"),
    deadRetentionDays: num("DEAD_RETENTION_DAYS"),
    outboundMaxAttempts: num("OUTBOUND_MAX_ATTEMPTS"),
    wakeRetrySeconds: num("WAKE_RETRY_SECONDS"),
  };
}

