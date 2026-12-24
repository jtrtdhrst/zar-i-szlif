import { cp, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { parseAuthConfig } from "../public/auth/session.js";
import { buildPanelLogin } from "./panel-login.mjs";
await mkdir("web/dist", { recursive: true });
const runtimeParts = [
  "../registry/kompas/ui/kompas-button.js",
  "../registry/kompas/components/brand-header.js",
  "../registry/kompas/blocks/stage-checklist.js",
  "../registry/kompas/shells/app-shell.js"
];
const [baseCss, extraCss, sharedSession, personalTasks, googleIntegration, teamMembership, app, ...runtime] = await Promise.all([
  readFile("web/src/styles.css", "utf8"),
  readFile("web/src/extended.css", "utf8"),
  readFile("web/public/auth/session.js", "utf8"),
  readFile("web/src/personal-tasks.js", "utf8"),
  readFile("web/src/google-integration.js", "utf8"),
  readFile("web/src/team-membership.js", "utf8"),
  readFile("web/src/static-app-v2.js", "utf8"),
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
const teamMembershipRuntime = stripBrowserModule(teamMembership);
const applicationRuntime = sharedSessionRuntime + "\n" + personalTasksRuntime + "\n" + googleIntegrationRuntime + "\n" + teamMembershipRuntime + "\n" + app.replace("__SKILL_ICON_ASSETS__", "{}");
await writeFile("web/dist/index.html", `<!doctype html><html lang="pl"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>Kompas Zbiórek</title><style>${css}</style></head><body><div id="root"></div><script>${registryRuntime}\n${applicationRuntime}</script></body></html>`);
// Ship every declared public asset, not just the logo. Reject symlinks and
// special files so a PR cannot copy outside the tracked public tree.
await cp("web/public", "web/dist", {
  recursive: true,
  filter: async (source) => {
    const info = await lstat(source);
    if (!info.isDirectory() && !info.isFile()) {
      throw new Error(`Unsupported static asset type: ${source}`);
    }
    const relative = source === "web/public" ? "" : source.slice("web/public/".length);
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
  writeFile("web/dist/auth/config.json", renderedConfig),
  writeFile("web/dist/oauth/consent/config.json", renderedConfig)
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
await mkdir("web/dist/panel-login", { recursive: true });
await writeFile("web/dist/panel-login/index.html", panelLogin.html);
const detail = [panelLogin.reason, panelLogin.diagnostic].filter(Boolean).join(": ");
console.log(`[panel-login] ${panelLogin.status}${detail ? ` (${detail})` : ""}`);
