// Build-time host for the published Plasmic user panel.
//
// The Product repo has no Plasmic runtime, so the published page is rendered
// to static HTML during the web build by `vendor/panel-ssr.mjs` and shipped as
// `dist/panel-login/index.html`. The project API token is a protected build
// input: Docker mounts it as a BuildKit secret file, it is used only in the
// build process and it is never written to the artifact, the HTML or a log
// line.
//
// Any missing/invalid configuration or render failure keeps the existing
// sign-in surface reachable through the `/auth/` fallback.

import { readFileSync } from "node:fs";

// The only authorized Plasmic host for this project. Never make it
// configurable: the project token must not be sent to another origin.
export const PLASMIC_HOST = "https://plasmic.kompaszbiorek.pl";
export const DEFAULT_PROJECT_ID = "uSQPKY9PsZvrZSxJGSdBbi";

const PROJECT_ID = /^[A-Za-z0-9]{6,64}$/;
const API_TOKEN = /^[^\s"'<>`]{8,512}$/;
const COMPONENT = /^[A-Za-z0-9_/-]{1,128}$/;
const REVISION = /^\d{1,9}$/;

/**
 * The project token is a protected build input. Docker passes it as a BuildKit
 * secret file (PRODUCT_PLASMIC_API_TOKEN_FILE), never as an ARG or ENV. The
 * plain environment variable is only for local/test use.
 */
function readProjectToken(env, readSecret) {
  const secretFile = String(env.PRODUCT_PLASMIC_API_TOKEN_FILE ?? "").trim();
  if (!secretFile) return String(env.PRODUCT_PLASMIC_API_TOKEN ?? "").trim();
  try {
    return String(readSecret(secretFile)).trim();
  } catch {
    return "";
  }
}

/**
 * Resolve the Plasmic build configuration from the environment.
 * Returns null unless a token and a valid project id are present, so an
 * unconfigured build fails closed to the `/auth/` fallback.
 */
export function parsePlasmicConfig(
  env = {},
  readSecret = (path) => readFileSync(path, "utf8")
) {
  const token = readProjectToken(env, readSecret);
  if (!token) return null;
  const projectId = String(env.PRODUCT_PLASMIC_PROJECT_ID ?? "").trim() || DEFAULT_PROJECT_ID;
  const component = String(env.PRODUCT_PLASMIC_COMPONENT ?? "").trim();
  const revision = String(env.PRODUCT_PLASMIC_REVISION ?? "").trim();
  if (!PROJECT_ID.test(projectId) || !API_TOKEN.test(token)) return null;
  if (component && !COMPONENT.test(component)) return null;
  if (revision && !REVISION.test(revision)) return null;
  return {
    projectId,
    token,
    host: PLASMIC_HOST,
    ...(component ? { component } : {}),
    ...(revision ? { revision } : {}),
  };
}

const FALLBACK_STYLE = `
  :root { color-scheme: light; }
  html, body { margin: 0; min-height: 100%; }
  body {
    min-height: 100vh; display: grid; place-items: center; padding: 24px;
    box-sizing: border-box; background: #f5f0df; color: #20301e;
    font-family: "Noto Sans", Arial, sans-serif;
  }
  .fallback { width: min(420px, 100%); }
  .fallback-brand {
    display: flex; align-items: center; gap: 10px; margin-bottom: 18px;
    color: #162313; font-weight: 800; letter-spacing: .04em;
    text-transform: uppercase; font-size: 14px;
  }
  .fallback-card {
    padding: 32px; background: #fff;
    border: 1px solid rgba(32, 48, 30, .18); border-top: 3px solid #e4c557;
  }
  .fallback-eyebrow {
    margin: 0; color: #be302a; font-size: 12px; font-weight: 850;
    letter-spacing: .105em; text-transform: uppercase;
  }
  .fallback h1 {
    margin: 10px 0 12px; font-size: 32px; line-height: 1.1;
    font-family: "Noto Sans Display", "Noto Sans", sans-serif; font-weight: 900;
  }
  .fallback p { margin: 0 0 20px; line-height: 1.5; color: #485347; }
  .fallback a.button {
    display: inline-flex; align-items: center; justify-content: center;
    min-height: 48px; padding: 0 24px; background: #be302a; color: #fff;
    font-weight: 800; text-decoration: none; border-radius: 999px;
  }
  .fallback a.button:hover { background: #93221e; }
  .panel-login-auth-entry {
    position: fixed; right: 12px; bottom: 12px; margin: 0;
    padding: 8px 12px; background: rgba(245, 240, 223, .95);
    border: 1px solid rgba(32, 48, 30, .18); font-size: 13px;
  }
  .panel-login-auth-entry a { color: #be302a; font-weight: 700; }
`;

// Always offer the code-owned password/session surface next to the published
// design: the Plasmic panel is presentational and must never be the only way
// to reach the real auth implementation.
// Owner-selected fixed same-origin login entry: `/auth/` stays the static
// sign-in page and Google PKCE callback target; `/logowanie` is the public
// entry that forwards there without changing origin.
export const LOGIN_ENTRY_PATH = "/logowanie";
const AUTH_ENTRY_LINK = `<p class="panel-login-auth-entry"><a href="${LOGIN_ENTRY_PATH}">Logowanie hasłem lub sesją</a></p>`;

const NAMED_ENTITIES = {
  colon: ":",
  tab: "\t",
  newline: "\n",
  sol: "/",
  amp: "&",
  quot: "\u0022",
  apos: "\u0027",
  lt: "<",
  gt: ">",
  period: ".",
};

function decodeHtmlEntities(value) {
  return String(value)
    .replace(/&#x([0-9a-f]{1,16});?/gi, (match, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#([0-9]{1,16});?/g, (match, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&([a-z][a-z0-9]{1,31});/gi, (entity, name) => {
      const key = name.toLowerCase();
      return Object.hasOwn(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key] : entity;
    });
}

function hasExecutableUrlScheme(rawValue) {
  const decoded = decodeHtmlEntities(rawValue);
  const normalized = decoded
    .replace(/[\u0000-\u0020\u007f-\u009f\s]+/g, "")
    .replace(/^["']+|["']+$/g, "");
  return /^(?:javascript|vbscript|data):/i.test(normalized);
}

/**
 * A published design is safe to embed only when it is static presentation:
 * no credential-collecting controls, no script or inline handler, no active
 * embedding or document-control elements, no retired legacy brand, no
 * executable URL scheme in rendered links, and no off-origin auth or login
 * entry link. The fixed code-owned login entry is appended by
 * renderPanelLoginPage, so the design does not need its own auth link.
 */
export function isSafePublishedPanel(html) {
  if (typeof html !== "string" || !html.trim()) return false;
  if (/<(?:form|input|textarea|select|script|iframe|frame|frameset|object|embed|applet|portal|fencedframe|svg|math|base|meta|link)\b/i.test(html)) return false;
  if (/\btype\s*=\s*["']?password/i.test(html)) return false;
  if (/\bon[a-z]+\s*=/i.test(html)) return false;
  // The historical legacy panel brand is retired; never serve it as the
  // current login surface. A republished Żar i Szlif design passes.
  if (/Kompas\s+Zbi[oó]rek/i.test(html)) return false;
  const authHref = /(?:^|\/)(?:auth|logowanie)(?:\/|$|[?#])/i;
  const allowedAuthHref = /^(?:https:\/\/panel\.zariszlif\.pl)?\/(?:auth\/(?:[?#][^"']*)?|logowanie\/?(?:[?#][^"']*)?)$/i;
  const hrefAttribute = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
  for (const match of html.matchAll(hrefAttribute)) {
    const rawValue = match[1] ?? match[2] ?? match[3] ?? "";
    if (hasExecutableUrlScheme(rawValue)) return false;
    const value = decodeHtmlEntities(rawValue).trim();
    if (authHref.test(value) && !allowedAuthHref.test(value)) return false;
  }
  return true;
}

const FALLBACK_BODY = `
  <main class="fallback">
    <div class="fallback-brand">
      <span>Żar i Szlif</span>
    </div>
    <section class="fallback-card">
      <p class="fallback-eyebrow">Konto</p>
      <h1>Zaloguj się</h1>
      <p>Panel użytkownika jest chwilowo niedostępny. Możesz zalogować się hasłem
      albo kontem Google na stronie logowania.</p>
      <a class="button" href="/auth/">Przejdź do logowania</a>
    </section>
  </main>
`;

const SAFE_META_CODE = /^[a-z0-9_]+$/;

// The Plasmic host can briefly answer with a 5xx or drop a connection during
// the static build. Retry a few times before keeping the safe fallback.
const RENDER_ATTEMPTS = 4;
const RENDER_RETRY_DELAY_MS = 1000;

function classifyRenderError(error) {
  const name = String(error?.name ?? "");
  const message = String(error?.message ?? "");
  if (/status:\s*5\d\d/.test(message)) return "upstream_5xx";
  if (/status:\s*4\d\d/.test(message)) return "upstream_4xx";
  if (/timeout|timed out|abort/i.test(`${name} ${message}`)) return "timeout";
  if (/fetch failed|network|ECONN|ENOTFOUND|EAI_AGAIN|socket hang up/i.test(message)) return "network";
  if (/JSON|parse/i.test(message)) return "upstream_response";
  return "render_error";
}

function sanitizeDiagnostic(value, token) {
  let text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (token) text = text.split(token).join("[redacted]");
  return text.slice(0, 240);
}

function describeRenderError(error, token) {
  const name = String(error?.name ?? "Error");
  const message = sanitizeDiagnostic(error?.message, token);
  return message ? `${name}: ${message}` : name;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Build the `/panel-login/` document.
 * `design` is the trusted static markup returned by the Plasmic renderer
 * ({ html, component, path }); anything else falls back to the sign-in card.
 */
export function renderPanelLoginPage({ design = null, status = "", reason = "" } = {}) {
  const rendered = design && isSafePublishedPanel(design.html);
  const body = rendered ? `${design.html}\n${AUTH_ENTRY_LINK}` : FALLBACK_BODY;
  const statusMeta = SAFE_META_CODE.test(status)
    ? `\n    <meta name="panel-login-status" content="${status}" />`
    : "";
  const reasonMeta = SAFE_META_CODE.test(reason)
    ? `\n    <meta name="panel-login-reason" content="${reason}" />`
    : "";
  return `<!doctype html>
<html lang="pl">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex, nofollow" />${statusMeta}${reasonMeta}
    <title>Panel użytkownika · Żar i Szlif</title>
    <style>${FALLBACK_STYLE}</style>
  </head>
  <body>
${body}
  </body>
</html>
`;
}

/**
 * Render the published panel when configured, otherwise (or on any failure)
 * produce the `/auth/` fallback. The returned status is safe to log.
 */
export async function buildPanelLogin({
  env = {},
  render,
  renderAttempts = RENDER_ATTEMPTS,
  retryDelayMs = RENDER_RETRY_DELAY_MS,
} = {}) {
  const config = parsePlasmicConfig(env);
  if (!config) {
    return {
      status: "fallback_unconfigured",
      html: renderPanelLoginPage({ status: "fallback_unconfigured" }),
    };
  }
  // The published loader hardcodes data.plasmic.app for server-data queries;
  // point them at the same authorized WAB host as the loader so the project
  // token and queries never leave the authorized origin.
  const previousDataHost = globalThis.__PLASMIC_DATA_HOST;
  globalThis.__PLASMIC_DATA_HOST = config.host;
  let design = null;
  let reason = "";
  let diagnostic = "";
  try {
    for (let attempt = 1; attempt <= renderAttempts; attempt += 1) {
      try {
        design = await render(config);
        reason = "";
        diagnostic = "";
        break;
      } catch (error) {
        design = null;
        reason = classifyRenderError(error);
        diagnostic = describeRenderError(error, config.token);
        if (attempt < renderAttempts && retryDelayMs > 0) {
          await delay(retryDelayMs * attempt);
        }
      }
    }
  } finally {
    if (previousDataHost === undefined) delete globalThis.__PLASMIC_DATA_HOST;
    else globalThis.__PLASMIC_DATA_HOST = previousDataHost;
  }
  if (!design || typeof design.html !== "string" || !design.html.trim()) {
    return {
      status: "fallback_render_failed",
      ...(reason ? { reason } : {}),
      ...(diagnostic ? { diagnostic } : {}),
      html: renderPanelLoginPage({ status: "fallback_render_failed", reason }),
    };
  }
  if (!isSafePublishedPanel(design.html)) {
    return {
      status: "fallback_unsafe_design",
      html: renderPanelLoginPage({ status: "fallback_unsafe_design" }),
    };
  }
  return {
    status: "rendered",
    html: renderPanelLoginPage({ design, status: "rendered" }),
  };
}
