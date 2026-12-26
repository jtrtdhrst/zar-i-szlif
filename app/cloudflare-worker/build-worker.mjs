import { readFile, writeFile } from "node:fs/promises";

const widget = await readFile("../../panel/dist/index.html", "utf8");

// Generowany entrypoint jest cienki: logika OAuth leży w src/oauth.ts, logika
// MCP w src/mcp.ts (ten sam createPluginServer + rdzeń retrieval co lokalna
// Wtyczka / MCP). Kanoniczny origin AS przychodzi z bindingu
// `MCP_PUBLIC_ORIGIN`, więc provider OAuth budujemy leniwie przy pierwszym
// request — nie ma go w module scope (brak process.env w Workers).
const source = `// Wygenerowano przez build-worker.mjs — nie edytuj ręcznie.
// Serwer MCP chroniony OAuth 2.1 (Google OpenID Connect).
// Logika OAuth znajduje się w src/oauth.ts oraz src/google-handler.ts;
// logika MCP (Streamable HTTP + RAG) w src/mcp.ts.
import { createKompasOAuthProvider } from "./src/oauth.ts";
import { canonicalOrigin, createKompasMcpHandler } from "./src/mcp.ts";
import { drainMauticOutbox } from "./src/mautic.ts";

const WIDGET_HTML = ${JSON.stringify(widget)};
const apiHandler = createKompasMcpHandler({ widgetHtml: WIDGET_HTML });

// ponytail: jeden provider na isolate — env jest stały w obrębie wdrożenia;
// upgrade = provider per env, gdyby pojawiły się warianty konfiguracji.
let _provider = null;

export default {
  async fetch(request, env, ctx) {
    _provider ??= createKompasOAuthProvider({
      apiHandler,
      widgetHtml: WIDGET_HTML,
      canonicalOrigin: canonicalOrigin(env),
      allowedRedirectUris: env.MCP_ALLOWED_REDIRECT_URIS,
    });
    const url = new URL(request.url);
    if (url.hostname === "wtyczka.kompaszbiorek.pl") {
      const target = new URL(request.url);
      target.hostname = "panel.kompaszbiorek.pl";
      target.protocol = "https:";
      return Response.redirect(target.href, 308);
    }
    return _provider.fetch(request, env, ctx);
  },
  // Durable Mautic retry: drains the KV outbox written by the registration
  // paths. A no-op unless MAUTIC_ONBOARDING_ENABLED is exactly "true" and the
  // Mautic credentials are configured.
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(
      drainMauticOutbox({ kv: env.OAUTH_KV, env, fetchImpl: fetch, now: Date.now }).catch(() => undefined),
    );
  }
};
`;
await writeFile("worker.js", source);
