import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const root = path.resolve(import.meta.dirname, "..");
const outfile = path.join(root, "relay", "worker.bundle.js");
const banner = [
  "// Instant-ack relay for @YOUR_BOT_USERNAME",
  "// Generated paste bundle. Edit relay/src/* and run: npm run bundle",
  "// Secrets: BOT_TOKEN, WEBHOOK_SECRET, RELAY_API_KEY. Binding: D1 database DB. Var: OWNER_ID.",
  "",
].join("\n");

const result = await build({
  absWorkingDir: root,
  entryPoints: ["relay/worker.js"],
  bundle: true,
  format: "esm",
  platform: "neutral",
  write: false,
  logLevel: "silent",
});

const bundled = banner + result.outputFiles[0].text;
fs.writeFileSync(outfile, bundled);
if (/^\s*import\s/m.test(bundled) || bundled.includes('from "./src/')) {
  console.error("bundle still contains imports; dashboard paste would fail");
  process.exit(1);
}
console.log(`wrote ${path.relative(root, outfile)} (${bundled.length} bytes)`);
