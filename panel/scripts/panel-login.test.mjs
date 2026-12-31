// Focused tests for the build-time Plasmic panel host and its /auth fallback.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  PLASMIC_DATA_HOST,
  PLASMIC_HOST,
  buildPanelLogin,
  isSafePublishedPanel,
  parsePlasmicConfig,
  renderPanelLoginPage,
} from "./panel-login.mjs";

const TOKEN = "test-project-token-abcdefgh";
const PROJECT_ID = "cloudPanel01";

test("an unconfigured build falls back to the existing sign-in page", async () => {
  for (const env of [
    {},
    { PRODUCT_PLASMIC_PROJECT_ID: PROJECT_ID },
    { ["PRODUCT_PLASMIC_API_TOKEN"]: TOKEN },
  ]) {
    const result = await buildPanelLogin({ env, render: () => assert.fail("must not render") });
    assert.equal(result.status, "fallback_unconfigured");
    assert.match(result.html, /href="\/auth\/"/);
    assert.doesNotMatch(result.html, new RegExp(TOKEN));
  }
});

test("the token is required and never appears in the output", async () => {
  const result = await buildPanelLogin({ env: {}, render: () => assert.fail("must not render") });
  assert.doesNotMatch(result.html, new RegExp(TOKEN));
});

test("official Plasmic Cloud configuration is required and validated before rendering", () => {
  assert.equal(PLASMIC_HOST, "https://studio.plasmic.app");
  assert.equal(PLASMIC_DATA_HOST, "https://data.plasmic.app");
  const config = parsePlasmicConfig({
    PRODUCT_PLASMIC_API_TOKEN: TOKEN,
    PRODUCT_PLASMIC_PROJECT_ID: PROJECT_ID,
    PRODUCT_PLASMIC_HOST: "https://plasmic.kompaszbiorek.pl",
  });
  assert.equal(config.projectId, PROJECT_ID);
  assert.equal(config.host, PLASMIC_HOST);
  assert.equal(config.host, "https://studio.plasmic.app");
  const tokenOnly = { ["PRODUCT_PLASMIC_API_TOKEN"]: TOKEN };
  const projectOnly = { ["PRODUCT_PLASMIC_PROJECT_ID"]: PROJECT_ID };
  assert.equal(parsePlasmicConfig(tokenOnly), null);
  assert.equal(parsePlasmicConfig(projectOnly), null);
  const invalid = [
    { PRODUCT_PLASMIC_PROJECT_ID: PROJECT_ID, PRODUCT_PLASMIC_API_TOKEN: " short " },
    { PRODUCT_PLASMIC_PROJECT_ID: PROJECT_ID, PRODUCT_PLASMIC_API_TOKEN: 'has"quote' },
    { PRODUCT_PLASMIC_PROJECT_ID: PROJECT_ID, PRODUCT_PLASMIC_API_TOKEN: "<script>" },
    { PRODUCT_PLASMIC_API_TOKEN: TOKEN, PRODUCT_PLASMIC_PROJECT_ID: "bad project id" },
    { PRODUCT_PLASMIC_API_TOKEN: TOKEN, PRODUCT_PLASMIC_PROJECT_ID: "<script>" },
    { PRODUCT_PLASMIC_API_TOKEN: TOKEN, PRODUCT_PLASMIC_PROJECT_ID: PROJECT_ID, PRODUCT_PLASMIC_COMPONENT: "page name" },
    { PRODUCT_PLASMIC_API_TOKEN: TOKEN, PRODUCT_PLASMIC_PROJECT_ID: PROJECT_ID, PRODUCT_PLASMIC_REVISION: "latest" },
    { PRODUCT_PLASMIC_API_TOKEN: TOKEN, PRODUCT_PLASMIC_PROJECT_ID: PROJECT_ID, PRODUCT_PLASMIC_REVISION: "-1" },
  ];
  for (const env of invalid) assert.equal(parsePlasmicConfig(env), null, JSON.stringify(Object.keys(env)));
});

test("the project token can come from a BuildKit secret file", () => {
  const config = parsePlasmicConfig(
    {
      PRODUCT_PLASMIC_PROJECT_ID: PROJECT_ID,
      PRODUCT_PLASMIC_API_TOKEN_FILE: "/run/secrets/PRODUCT_PLASMIC_API_TOKEN",
    },
    (path) => {
      assert.equal(path, "/run/secrets/PRODUCT_PLASMIC_API_TOKEN");
      return `${TOKEN}\n`;
    }
  );
  assert.equal(config.token, TOKEN);
});

test("an unreadable or empty secret file falls back instead of throwing", () => {
  for (const read of [
    () => {
      throw new Error("ENOENT: no such file");
    },
    () => "   ",
  ]) {
    assert.equal(
      parsePlasmicConfig(
        { PRODUCT_PLASMIC_PROJECT_ID: PROJECT_ID, PRODUCT_PLASMIC_API_TOKEN_FILE: "/run/secrets/x" },
        read
      ),
      null
    );
  }
});

test("the secret file takes precedence over a local token variable", () => {
  const config = parsePlasmicConfig(
    {
      PRODUCT_PLASMIC_PROJECT_ID: PROJECT_ID,
      PRODUCT_PLASMIC_API_TOKEN_FILE: "/run/secrets/x",
      PRODUCT_PLASMIC_API_TOKEN: "local-token-12345678",
    },
    () => TOKEN
  );
  assert.equal(config.token, TOKEN);
});

test("an authorized project, component and revision are passed through with a pinned host", () => {
  const config = parsePlasmicConfig({
    PRODUCT_PLASMIC_API_TOKEN: TOKEN,
    PRODUCT_PLASMIC_PROJECT_ID: "abc123XYZ",
    PRODUCT_PLASMIC_COMPONENT: "Auth/Panel",
    PRODUCT_PLASMIC_REVISION: "21",
    PRODUCT_PLASMIC_HOST: "https://evil.example",
  });
  assert.deepEqual(config, {
    projectId: "abc123XYZ",
    token: TOKEN,
    host: PLASMIC_HOST,
    component: "Auth/Panel",
    revision: "21",
  });
});

test("a successful render is embedded as static markup", async () => {
  const result = await buildPanelLogin({
    env: { PRODUCT_PLASMIC_PROJECT_ID: PROJECT_ID, PRODUCT_PLASMIC_API_TOKEN: TOKEN },
    render: (config) => {
      assert.equal(config.host, PLASMIC_HOST);
      return {
        html: '<section id="published-panel"><a href="/auth/?provider=google">Kontynuuj z Google</a></section>',
        component: "NewPage",
        path: "/",
      };
    },
  });
  assert.equal(result.status, "rendered");
  assert.match(result.html, /<section id="published-panel">/);
  // The code-owned password/session surface stays reachable next to the design.
  assert.match(result.html, /href="\/auth\/"/);
  assert.doesNotMatch(result.html, new RegExp(TOKEN));
});

test("an unsafe published design falls back instead of exposing credential controls or legacy brand", async () => {
  const unsafe = [
    '<div><a href="/auth/">Zaloguj</a><form><input type="password"/></form></div>',
    '<div><a href="/auth/">Zaloguj</a><input type="email"/></div>',
    '<div><a href="/auth/">Zaloguj</a><script>alert(1)</script></div>',
    '<div><a href="/auth/">Zaloguj</a><button onclick="steal()">Send</button></div>',
    '<div><a href="https://evil.example/auth/">Zaloguj</a></div>',
    '<div>Kontynuuj z Google</div>',
    '<header><span>Kompas Zbiórek</span></header><a href="/auth/?provider=google">Kontynuuj z Google</a>',
  ];
  for (const html of unsafe) {
    assert.equal(isSafePublishedPanel(html), false, html);
    const result = await buildPanelLogin({
      env: { PRODUCT_PLASMIC_PROJECT_ID: PROJECT_ID, PRODUCT_PLASMIC_API_TOKEN: TOKEN },
      render: () => ({ html, component: "NewPage", path: "/" }),
    });
    assert.equal(result.status, "fallback_unsafe_design", html);
    assert.doesNotMatch(result.html, /<form|<input|<script|onclick=/, html);
    assert.match(result.html, /href="\/auth\/"/);
  }
  for (const html of [
    '<a href="/auth/">Zaloguj</a>',
    '<a href="https://panel.zariszlif.pl/auth/?provider=google">Google</a>',
  ]) {
    assert.equal(isSafePublishedPanel(html), true, html);
  }
});

test("the render path pins the official Plasmic Cloud data host and restores the global", async () => {
  const previous = globalThis.__PLASMIC_DATA_HOST;
  delete globalThis.__PLASMIC_DATA_HOST;
  try {
    let attempts = 0;
    const result = await buildPanelLogin({
      env: { PRODUCT_PLASMIC_PROJECT_ID: PROJECT_ID, PRODUCT_PLASMIC_API_TOKEN: TOKEN },
      retryDelayMs: 0,
      render: (config) => {
        attempts += 1;
        assert.equal(globalThis.__PLASMIC_DATA_HOST, PLASMIC_DATA_HOST);
        assert.equal(config.host, PLASMIC_HOST);
        assert.notEqual(globalThis.__PLASMIC_DATA_HOST, PLASMIC_HOST);
        if (attempts === 1) throw new Error("status: 503 transient");
        return {
          html: '<a href="https://panel.zariszlif.pl/auth/?provider=google">Kontynuuj z Google</a>',
          component: "NewPage",
          path: "/",
        };
      },
    });
    assert.equal(result.status, "rendered");
    assert.equal(attempts, 2);
    assert.equal(globalThis.__PLASMIC_DATA_HOST, undefined);

    globalThis.__PLASMIC_DATA_HOST = "https://previous.example";
    let failedAttempts = 0;
    const failed = await buildPanelLogin({
      env: { PRODUCT_PLASMIC_PROJECT_ID: PROJECT_ID, PRODUCT_PLASMIC_API_TOKEN: TOKEN },
      retryDelayMs: 0,
      render: (config) => {
        failedAttempts += 1;
        assert.equal(globalThis.__PLASMIC_DATA_HOST, PLASMIC_DATA_HOST);
        throw new Error(`denied ${config.token}`);
      },
    });
    assert.equal(failed.status, "fallback_render_failed");
    assert.ok(failedAttempts > 1);
    assert.equal(globalThis.__PLASMIC_DATA_HOST, "https://previous.example");
    assert.doesNotMatch(failed.html, new RegExp(TOKEN));
    assert.doesNotMatch(failed.html, /data\.plasmic\.app/);
  } finally {
    if (previous === undefined) delete globalThis.__PLASMIC_DATA_HOST;
    else globalThis.__PLASMIC_DATA_HOST = previous;
  }
});

test("a failed or empty render falls back without leaking the error or the token", async () => {
  let attempts = 0;
  const failed = await buildPanelLogin({
    env: { PRODUCT_PLASMIC_PROJECT_ID: PROJECT_ID, PRODUCT_PLASMIC_API_TOKEN: TOKEN },
    retryDelayMs: 0,
    render: () => {
      attempts += 1;
      throw new Error(`unauthorized ${TOKEN}`);
    },
  });
  assert.equal(attempts, 4);
  assert.equal(failed.status, "fallback_render_failed");
  assert.equal(failed.reason, "render_error");
  assert.match(failed.html, /href="\/auth\/"/);
  assert.match(failed.html, /name="panel-login-status" content="fallback_render_failed"/);
  assert.match(failed.html, /name="panel-login-reason" content="render_error"/);
  assert.doesNotMatch(failed.html, /unauthorized|SyntaxError/);
  assert.doesNotMatch(failed.html, new RegExp(TOKEN));
  assert.match(failed.diagnostic, /^Error: unauthorized \[redacted\]$/);
  assert.doesNotMatch(failed.diagnostic, new RegExp(TOKEN));

  for (const empty of [null, {}, { html: "   " }]) {
    const result = await buildPanelLogin({ env: { PRODUCT_PLASMIC_PROJECT_ID: PROJECT_ID, PRODUCT_PLASMIC_API_TOKEN: TOKEN }, render: () => empty });
    assert.equal(result.status, "fallback_render_failed");
    assert.match(result.html, /href="\/auth\/"/);
  }
});

test("a transient render failure is retried before rendering the panel", async () => {
  let attempts = 0;
  const result = await buildPanelLogin({
    env: { PRODUCT_PLASMIC_PROJECT_ID: PROJECT_ID, PRODUCT_PLASMIC_API_TOKEN: TOKEN },
    retryDelayMs: 0,
    render: () => {
      attempts += 1;
      if (attempts < 3) {
        throw new Error("Error parsing JSON response: status: 502; response: <html>bad gateway</html>");
      }
      return {
        html: '<section><a href="/auth/?provider=google">Kontynuuj z Google</a></section>',
        component: "Panel",
        path: "/",
      };
    },
  });
  assert.equal(attempts, 3);
  assert.equal(result.status, "rendered");
  assert.match(result.html, /Kontynuuj z Google/);
  assert.match(result.html, /name="panel-login-status" content="rendered"/);
  assert.doesNotMatch(result.html, /panel-login-reason/);
});

test("a persistent upstream failure records a safe reason code without response details", async () => {
  const result = await buildPanelLogin({
    env: { PRODUCT_PLASMIC_PROJECT_ID: PROJECT_ID, PRODUCT_PLASMIC_API_TOKEN: TOKEN },
    retryDelayMs: 0,
    render: () => {
      throw new Error("Error parsing JSON response: status: 502; response: <html>bad gateway</html>");
    },
  });
  assert.equal(result.status, "fallback_render_failed");
  assert.equal(result.reason, "upstream_5xx");
  assert.match(result.html, /name="panel-login-reason" content="upstream_5xx"/);
  assert.doesNotMatch(result.html, /bad gateway|response:|<html>/);
  assert.match(result.diagnostic, /status: 502/);
  assert.ok(result.diagnostic.length <= 240);
});

test("the fallback document is self-contained, rebranded and keeps password sign-in reachable", () => {
  const html = renderPanelLoginPage();
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /lang="pl"/);
  assert.match(html, /<title>Panel użytkownika · Żar i Szlif<\/title>/);
  assert.match(html, /<span>Żar i Szlif<\/span>/);
  assert.doesNotMatch(html, /Kompas Zbiórek|kompas-logo\.png/);
  assert.match(html, /href="\/auth\/"/);
  assert.match(html, /noindex/);
  assert.doesNotMatch(html, /<script/);
});

const VENDOR_BUNDLE = new URL("../vendor/panel-ssr.mjs", import.meta.url);

function startLoaderStub({ projectId, fail = false }) {
  const bundle = {
    bundleKey: "test-panel-bundle",
    projects: [{ id: projectId, remoteFonts: [] }],
    components: [
      {
        id: "panel-id",
        projectId,
        name: "Panel",
        displayName: "Panel",
        isPage: true,
        path: "/",
        entry: "entry.js",
        usedComponents: [],
        isCode: false,
        cssFile: "entrypoint.css",
      },
    ],
    modules: {
      browser: [{ fileName: "entrypoint.css", type: "asset", source: "" }],
      server: [
        {
          fileName: "entry.js",
          type: "code",
          imports: [],
          code: 'var React=require("react");exports.default=function Panel(){return React.createElement("section",null,React.createElement("a",{href:"/auth/?provider=google"},"Kontynuuj z Google"));};',
        },
        {
          fileName: "root-provider.js",
          type: "code",
          imports: [],
          code: 'var React=require("react");exports.default=function RootProvider(props){return React.createElement(React.Fragment,null,props.children);};',
        },
      ],
    },
    globalGroups: [],
    activeSplits: [],
  };
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    requests.push({
      path: url.pathname,
      tokenHeader: req.headers["x-plasmic-api-project-tokens"],
    });
    if (fail) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "stub loader denied" } }));
      return;
    }
    if (url.pathname === "/api/v1/loader/code/published") {
      res.writeHead(302, { location: "/bundle.json" });
      res.end();
      return;
    }
    if (url.pathname === "/bundle.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(bundle));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, host: `http://127.0.0.1:${port}`, requests });
    });
  });
}

test("the generated panel-ssr vendor bundle imports as ESM and renders through the loader", async () => {
  const { renderPlasmicPage } = await import(VENDOR_BUNDLE.href);
  assert.equal(typeof renderPlasmicPage, "function");
  const projectId = PROJECT_ID;
  const token = "vendor-test-token-12345678";
  const stub = await startLoaderStub({ projectId });
  try {
    const design = await renderPlasmicPage({
      projectId,
      token,
      host: stub.host,
      component: "Panel",
      revision: "22",
    });
    assert.equal(design.component, "Panel");
    assert.equal(design.path, "/");
    assert.match(design.html, /Kontynuuj z Google/);
    assert.match(design.html, /href="\/auth\/\?provider=google"/);
    assert.ok(stub.requests.some((request) => request.path === "/api/v1/loader/code/published"));
    assert.ok(stub.requests.some((request) => request.tokenHeader === `${projectId}:${token}`));
  } finally {
    stub.server.close();
  }
});

test("the generated panel-ssr vendor bundle surfaces loader errors without a dynamic require", async () => {
  const { renderPlasmicPage } = await import(VENDOR_BUNDLE.href);
  const projectId = PROJECT_ID;
  const stub = await startLoaderStub({ projectId, fail: true });
  try {
    await assert.rejects(
      () =>
        renderPlasmicPage({
          projectId,
          token: "vendor-test-token-12345678",
          host: stub.host,
          component: "Panel",
          revision: "22",
        }),
      (error) => {
        assert.match(error.message, /stub loader denied/);
        assert.doesNotMatch(error.message, /Dynamic require/);
        return true;
      }
    );
  } finally {
    stub.server.close();
  }
});

test("buildPanelLogin config matches the real vendor renderer contract", async () => {
  const { renderPlasmicPage } = await import(VENDOR_BUNDLE.href);
  const projectId = PROJECT_ID;
  const token = "vendor-contract-token-12345678";
  const stub = await startLoaderStub({ projectId });
  try {
    const result = await buildPanelLogin({
      env: { PRODUCT_PLASMIC_PROJECT_ID: projectId, PRODUCT_PLASMIC_API_TOKEN: token },
      retryDelayMs: 0,
      render: (config) => renderPlasmicPage({ ...config, host: stub.host }),
    });
    assert.equal(result.status, "rendered");
    assert.match(result.html, /Kontynuuj z Google/);
    assert.match(result.html, /name="panel-login-status" content="rendered"/);
    assert.ok(stub.requests.some((request) => request.tokenHeader === `${projectId}:${token}`));
  } finally {
    stub.server.close();
  }
});
