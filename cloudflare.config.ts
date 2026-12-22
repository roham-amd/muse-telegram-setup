import fs from "node:fs";
import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./relay/worker.js" with { type: "cf-worker" };

// Read an optional gitignored local .env file for deployment values. Process
// environment variables take precedence, so CI and shells can override it.
function localEnv(key) {
  const envPath = new URL("./.env", import.meta.url);
  if (!fs.existsSync(envPath)) return undefined;
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (match && match[1] === key) return match[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return undefined;
}

function setting(key) {
  return process.env[key]?.trim() || localEnv(key)?.trim();
}

// Defaults match the deployed Worker/D1; override with environment variables
// (or a gitignored .env) when deploying under different names.
const workerName = setting("RELAY_WORKER_NAME") || "roham-muse-relay";
const dbName = setting("RELAY_D1_NAME") || "roham-muse-queue";

// Fail fast instead of silently dropping the owner-lock binding on deploy.
// Never store OWNER_ID in git; set it in the environment or gitignored .env.
const ownerId = setting("OWNER_ID");
if (!ownerId || !/^[1-9]\d*$/.test(ownerId)) {
  throw new Error(
    "OWNER_ID must be set to the numeric Telegram user ID (environment variable or gitignored .env) for build and deploy",
  );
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
