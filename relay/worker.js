// Instant-ack relay for @YOUR_BOT_USERNAME
// Telegram webhook -> this Worker (instant ack/menu) -> D1 queue -> Muse polls queue every minute.
// Secrets: BOT_TOKEN, WEBHOOK_SECRET, RELAY_API_KEY. Binding: D1 database DB. Var: OWNER_ID.
// Source modules live in relay/src/. Dashboard paste users should paste relay/worker.bundle.js.

export { tgRequest, tg } from "./src/telegram.js";
export { normalizeCommand, commandForText } from "./src/util.js";
export { screenCacheKey, lookupCache, storeCache } from "./src/cache.js";
export { cfg } from "./src/config.js";
export { parseQueueKey, nextBackoffIso, reapExpiredQueueLeases, claimQueueRows } from "./src/queue.js";
export { deliverOutboundItem } from "./src/outbound.js";
export { ensureSchema } from "./src/schema.js";
export { readPauseState } from "./src/settings.js";
export { enqueueSweeperEdit, runMaintenance } from "./src/maintenance.js";
export { default } from "./src/router.js";
