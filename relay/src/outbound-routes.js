import { API_SCHEMA_VERSION } from "./config.js";
import { apiError, readJsonObjectBody, outboundItemJson } from "./util.js";
import { ensureSchema } from "./schema.js";
import {
  validateOutboundBody, createOutboundItem, readOutboundItem, deliverOutboundItem,
} from "./outbound.js";

export async function handleOutboundRoutes(req, env, url) {
    if (req.method === "POST" && url.pathname === "/outbound") {
      await ensureSchema(env);
      const parsedBody = await readJsonObjectBody(req);
      if (!parsedBody.ok) return apiError(400, "invalid_body", "request body must be a JSON object");
      const checked = validateOutboundBody(parsedBody.body, env);
      if (!checked.ok) return apiError(400, checked.code, checked.message);
      const nowIso = new Date().toISOString();
      const created = await createOutboundItem(env, checked.value, nowIso);
      if (created.duplicate) {
        return Response.json({
          schema_version: API_SCHEMA_VERSION,
          ok: true,
          duplicate: true,
          item: created.existing ? outboundItemJson(created.existing) : null,
        });
      }
      const delivered = await deliverOutboundItem(env, created.id);
      const item = delivered ?? await readOutboundItem(env, created.id);
      return Response.json({
        schema_version: API_SCHEMA_VERSION,
        ok: true,
        duplicate: false,
        item,
      });
    }
    if (req.method === "GET" && url.pathname === "/outbound") {
      await ensureSchema(env);
      const key = url.searchParams.get("idempotency_key");
      if (typeof key !== "string" || key.length === 0 || key.length > 200) {
        return apiError(400, "invalid_idempotency_key", "idempotency_key query parameter is required");
      }
      const row = await env.DB.prepare(
        "SELECT * FROM outbound WHERE idempotency_key = ?"
      ).bind(key).first();
      if (!row) return apiError(404, "not_found", "outbound item not found");
      return Response.json({
        schema_version: API_SCHEMA_VERSION,
        ok: true,
        item: outboundItemJson(row),
      });
    }
  return null;
}
