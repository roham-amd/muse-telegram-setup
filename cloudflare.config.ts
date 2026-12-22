import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./relay/worker.js" with { type: "cf-worker" };

// Defaults match the deployed Worker/D1; override with environment variables
// when deploying under different names.
const workerName = process.env.RELAY_WORKER_NAME?.trim() || "roham-muse-relay";
const dbName = process.env.RELAY_D1_NAME?.trim() || "roham-muse-queue";

// Fail fast instead of silently dropping the owner-lock binding on deploy.
// Never store OWNER_ID in git; set it in the environment before build/deploy.
const ownerId = process.env.OWNER_ID?.trim();
if (!ownerId || !/^[1-9]\d*$/.test(ownerId)) {
  throw new Error("OWNER_ID must be set to the numeric Telegram user ID for build and deploy");
}

export default defineConfig({
  worker: {
    name: workerName,
    entrypoint,
    compatibilityDate: "2026-12-22",
    env: {
      DB: bindings.d1({ name: dbName }),
      BOT_TOKEN: bindings.secret(),
      WEBHOOK_SECRET: bindings.secret(),
      RELAY_API_KEY: bindings.secret(),
      OWNER_ID: bindings.text(ownerId),
    },
    triggers: [triggers.scheduled({ schedule: "* * * * *" })],
  },
});
