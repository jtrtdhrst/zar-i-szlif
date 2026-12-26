import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const repo = resolve(import.meta.dirname, "..");
const configPath = process.argv[2] || "app/cloudflare-worker/wrangler.mautic-bridge.jsonc";
const raw = readFileSync(resolve(repo, configPath), "utf8");
const config = JSON.parse(raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1"));

const errors = [];
if (config.name !== "zariszlif-mautic-bridge") errors.push(`unexpected worker name: ${config.name}`);
const routes = Array.isArray(config.routes) ? config.routes : [];
if (!routes.some((route) => route?.pattern === "mautic-bridge.zariszlif.pl/api/registration/mautic*")) {
  errors.push("approved route is not selected");
}
if (config?.vars?.MAUTIC_ONBOARDING_ENABLED !== "true") {
  errors.push(`MAUTIC_ONBOARDING_ENABLED must remain true, got ${config?.vars?.MAUTIC_ONBOARDING_ENABLED}`);
}
for (const secret of ["MAUTIC_CLIENT_SECRET", "MAUTIC_WEBHOOK_SECRET", "GOOGLE_CLIENT_SECRET", "QDRANT_API_KEY"]) {
  if (JSON.stringify(config).includes(secret + '":')) errors.push(`secret leaked in config: ${secret}`);
}
if (config?.triggers?.crons?.[0] !== "*/10 * * * *") errors.push("cron trigger changed");
const kv = Array.isArray(config.kv_namespaces) ? config.kv_namespaces.find((entry) => entry?.binding === "OAUTH_KV") : null;
if (!kv || kv.id !== "2a0acb7d28e249a989ca9ca8ffeca24e") errors.push("OAUTH_KV binding is missing or changed");

if (errors.length) {
  for (const error of errors) console.error(`::error::${error}`);
  process.exit(1);
}
console.log(`OK: ${configPath} selects zariszlif-mautic-bridge with approved route and preserved onboarding.`);
