import { cp, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAuthConfig } from "../public/auth/session.js";
import { buildPanelLogin } from "./panel-login.mjs";
const PANEL_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const panelPath = (...parts) => join(PANEL_DIR, ...parts);
await mkdir(panelPath("dist"), { recursive: true });
const registryRoot = [
  join(PANEL_DIR, "..", "registry"),
  join(PANEL_DIR, "..", "..", "registry"),
  join(process.cwd(), "registry"),
  join(process.cwd(), "..", "registry"),
].find((candidate) => existsSync(join(candidate, "kompas", "ui", "kompas-button.js"))) || join(PANEL_DIR, "..", "registry");
// Keep the registry dependency closure as literal relative paths so the Product
// CI/source-root scanners can extract it; resolve each against registryRoot for
// both repository-root and named-context build layouts.
const registryDependencyClosure = [
  "../registry/kompas/ui/kompas-button.js",
  "../registry/kompas/components/brand-header.js",
  "../registry/kompas/blocks/stage-checklist.js",
  "../registry/kompas/shells/app-shell.js",
];
const runtimeParts = registryDependencyClosure.map((relativePath) =>
  join(registryRoot, relativePath.replace(/^\.\.\/registry\//, ""))
);
const [baseCss, extraCss, sharedSession, personalTasks, googleIntegration, mauticContacts, teamMembership, app, ...runtime] = await Promise.all([
  readFile(panelPath("src/styles.css"), "utf8"),
  readFile(panelPath("src/extended.css"), "utf8"),
  readFile(panelPath("public/auth/session.js"), "utf8"),
  readFile(panelPath("src/personal-tasks.js"), "utf8"),
  readFile(panelPath("src/google-integration.js"), "utf8"),
  readFile(panelPath("src/mautic-contacts.js"), "utf8"),
  readFile(panelPath("src/team-membership.js"), "utf8"),
  readFile(panelPath("src/static-app-v2.js"), "utf8"),
  ...runtimeParts.map((path) => readFile(path, "utf8"))
]);
const css = baseCss + extraCss;
const registryRuntime = runtime.join("\n").replace(/^export /gm, "");
const sharedSessionRuntime = sharedSession.replace(/^export /gm, "");
const stripBrowserModule = (source) =>
  source
    .replace(/^import .* from "\.\.\/public\/auth\/session\.js";\n?/gm, "")
    .replace(/^export /gm, "");
const personalTasksRuntime = stripBrowserModule(personalTasks);
const googleIntegrationRuntime = stripBrowserModule(googleIntegration);
const mauticContactsRuntime = stripBrowserModule(mauticContacts);
const teamMembershipRuntime = stripBrowserModule(teamMembership);
const applicationRuntime = sharedSessionRuntime + "\n" + personalTasksRuntime + "\n" + googleIntegrationRuntime + "\n" + mauticContactsRuntime + "\n" + teamMembershipRuntime + "\n" + app.replace("__SKILL_ICON_ASSETS__", "{}");
await writeFile(panelPath("dist/index.html"), `<!doctype html><html lang="pl"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>Żar i Szlif</title><style>${css}</style></head><body><div id="root"></div><script>${registryRuntime}\n${applicationRuntime}</script></body></html>`);
// Ship every declared public asset, not just the logo. Reject symlinks and
// special files so a PR cannot copy outside the tracked public tree.
await cp(panelPath("public"), panelPath("dist"), {
  recursive: true,
  filter: async (source) => {
    const info = await lstat(source);
    if (!info.isDirectory() && !info.isFile()) {
      throw new Error(`Unsupported static asset type: ${source}`);
    }
    const publicDir = panelPath("public");
    const relative = source === publicDir ? "" : source.slice(publicDir.length + 1);
    if (relative === "index.html" || relative === "__release.json") {
      throw new Error(`Reserved generated asset name: ${relative}`);
    }
    return true;
  }
});
// The public Supabase client configuration is baked into the two static pages.
// The build arguments default to empty, which keeps both pages fail-closed.
// Partial, invalid, non-HTTPS (except loopback), secret or service-role values
// fail the build; the values are never echoed in the error.
const supabaseUrl = process.env.PRODUCT_SUPABASE_URL ?? "";
const supabasePublishableKey = process.env.PRODUCT_SUPABASE_PUBLISHABLE_KEY ?? "";
const configured = supabaseUrl !== "" || supabasePublishableKey !== "";
const authConfig = parseAuthConfig({ supabaseUrl, supabaseAnonKey: supabasePublishableKey });
if (configured && !authConfig) {
  throw new Error(
    "Invalid Product Supabase public configuration: PRODUCT_SUPABASE_URL must be an HTTPS origin (HTTP only for loopback) and PRODUCT_SUPABASE_PUBLISHABLE_KEY a publishable key, never a secret or service-role key"
  );
}
// Always render from the build arguments so a value committed into public/
// can never reach the artifact without passing the validation above.
const renderedConfig = `${JSON.stringify(authConfig ?? { supabaseUrl: "", supabaseAnonKey: "" })}\n`;
await Promise.all([
  writeFile(panelPath("dist/auth/config.json"), renderedConfig),
  writeFile(panelPath("dist/oauth/consent/config.json"), renderedConfig)
]);

// The published Plasmic panel is rendered to static HTML at build time, so its
// project token stays in the build environment and never reaches the browser.
// Missing configuration or a failed render keeps /auth/ reachable.
const panelLogin = await buildPanelLogin({
  env: process.env,
  render: async (config) => {
    const { renderPlasmicPage } = await import("../vendor/panel-ssr.mjs");
    // Bound the loader's network calls: a slow or unreachable Plasmic host must
    // not hang the build. The loader uses global fetch without a signal.
    const fetchImpl = globalThis.fetch;
    globalThis.fetch = (input, init = {}) =>
      fetchImpl(input, { ...init, signal: init.signal ?? AbortSignal.timeout(15_000) });
    try {
      return await renderPlasmicPage(config);
    } finally {
      globalThis.fetch = fetchImpl;
    }
  },
});
await mkdir(panelPath("dist/panel-login"), { recursive: true });
await writeFile(panelPath("dist/panel-login/index.html"), panelLogin.html);
const detail = [panelLogin.reason, panelLogin.diagnostic].filter(Boolean).join(": ");
console.log(`[panel-login] ${panelLogin.status}${detail ? ` (${detail})` : ""}`);
