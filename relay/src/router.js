import { API_SCHEMA_VERSION, WORKER_VERSION } from "./config.js";
import { constantTimeStringEqual } from "./util.js";
import { runMaintenance } from "./maintenance.js";
import { handleTelegramWebhook } from "./webhook.js";
import { handleWakeCheck, handleOpsRoutes } from "./ops-routes.js";
import { handleQueueRoutes } from "./queue-routes.js";
import { handleOutboundRoutes } from "./outbound-routes.js";

const ROUTE_HANDLERS = [handleOpsRoutes, handleQueueRoutes, handleOutboundRoutes];

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);

    if (req.method === "GET" && url.pathname === "/health") {
      return Response.json({
        ok: true,
        service: "muse-telegram-relay",
        schema_version: API_SCHEMA_VERSION,
        worker_version: WORKER_VERSION,
      });
    }

    // Telegram webhook: verify secret header before anything else.
    if (req.method === "POST" && url.pathname === "/telegram") {
      return handleTelegramWebhook(req, env, ctx);
    }

    // Wake hook: authenticated only by the raw wake key, never the relay API key.
    if (req.method === "POST" && url.pathname === "/wake-check") {
      return handleWakeCheck(req, env);
    }

    // Muse pickup and setup: authenticated with the relay API key.
    const expectedRelayKey = env.RELAY_API_KEY;
    const authHeader = req.headers.get("Authorization");
    const authed = typeof expectedRelayKey === "string" && expectedRelayKey.length > 0 &&
      typeof authHeader === "string" &&
      constantTimeStringEqual(authHeader, `Bearer ${expectedRelayKey}`);
    if (!authed) return new Response("forbidden", { status: 403 });

    for (const handler of ROUTE_HANDLERS) {
      const response = await handler(req, env, url);
      if (response) return response;
    }
    return new Response("not found", { status: 404 });
  },

  async scheduled(event, env, ctx) {
    await runMaintenance(env);
  },
};
