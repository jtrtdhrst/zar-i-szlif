// Focused tests for the build-time Plasmic panel host and its /auth fallback.
import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_PROJECT_ID,
  PLASMIC_HOST,
  buildPanelLogin,
  isSafePublishedPanel,
  parsePlasmicConfig,
  renderPanelLoginPage,
} from "./panel-login.mjs";

const TOKEN = "test-project-token-abcdefgh";

test("an unconfigured build falls back to the existing sign-in page", async () => {
  for (const env of [{}, { PRODUCT_PLASMIC_PROJECT_ID: DEFAULT_PROJECT_ID }]) {
    const result = await buildPanelLogin({ env, render: () => assert.fail("must not render") });
    assert.equal(result.status, "fallback_unconfigured");
    assert.match(result.html, /href="\/auth\/"/);
    assert.doesNotMatch(result.html, /uSQPKY9PsZvrZSxJGSdBbi/);
  }
});

test("the token is required and never appears in the output", async () => {
  const result = await buildPanelLogin({ env: {}, render: () => assert.fail("must not render") });
  assert.doesNotMatch(result.html, new RegExp(TOKEN));
});

test("configuration is validated before it can reach the renderer", () => {
  assert.equal(parsePlasmicConfig({ PRODUCT_PLASMIC_API_TOKEN: TOKEN }).projectId, DEFAULT_PROJECT_ID);
  assert.equal(parsePlasmicConfig({ PRODUCT_PLASMIC_API_TOKEN: TOKEN }).host, PLASMIC_HOST);
  const invalid = [
    { PRODUCT_PLASMIC_API_TOKEN: " short " },
    { PRODUCT_PLASMIC_API_TOKEN: 'has"quote' },
    { PRODUCT_PLASMIC_API_TOKEN: "<script>" },
    { PRODUCT_PLASMIC_API_TOKEN: TOKEN, PRODUCT_PLASMIC_PROJECT_ID: "bad project id" },
    { PRODUCT_PLASMIC_API_TOKEN: TOKEN, PRODUCT_PLASMIC_PROJECT_ID: "<script>" },
    { PRODUCT_PLASMIC_API_TOKEN: TOKEN, PRODUCT_PLASMIC_COMPONENT: "page name" },
    { PRODUCT_PLASMIC_API_TOKEN: TOKEN, PRODUCT_PLASMIC_REVISION: "latest" },
    { PRODUCT_PLASMIC_API_TOKEN: TOKEN, PRODUCT_PLASMIC_REVISION: "-1" },
  ];
  for (const env of invalid) assert.equal(parsePlasmicConfig(env), null, JSON.stringify(Object.keys(env)));
});

test("the project token can come from a BuildKit secret file", () => {
  const config = parsePlasmicConfig(
    { PRODUCT_PLASMIC_API_TOKEN_FILE: "/run/secrets/PRODUCT_PLASMIC_API_TOKEN" },
    (path) => {
      assert.equal(path, "/run/secrets/PRODUCT_PLASMIC_API_TOKEN");
      return `${TOKEN}\n`;
    }
  );
  assert.equal(config.apiToken, TOKEN);
});

test("an unreadable or empty secret file falls back instead of throwing", () => {
  for (const read of [
    () => {
      throw new Error("ENOENT: no such file");
    },
    () => "   ",
  ]) {
    assert.equal(parsePlasmicConfig({ PRODUCT_PLASMIC_API_TOKEN_FILE: "/run/secrets/x" }, read), null);
  }
});

test("the secret file takes precedence over a local token variable", () => {
  const config = parsePlasmicConfig(
    {
      PRODUCT_PLASMIC_API_TOKEN_FILE: "/run/secrets/x",
      PRODUCT_PLASMIC_API_TOKEN: "local-token-12345678",
    },
    () => TOKEN
  );
  assert.equal(config.apiToken, TOKEN);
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
    apiToken: TOKEN,
    host: PLASMIC_HOST,
    component: "Auth/Panel",
    revision: "21",
  });
});

test("a successful render is embedded as static markup", async () => {
  const result = await buildPanelLogin({
    env: { PRODUCT_PLASMIC_API_TOKEN: TOKEN },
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

test("an unsafe published design falls back instead of exposing credential controls", async () => {
  const unsafe = [
    '<div><a href="/auth/">Zaloguj</a><form><input type="password"/></form></div>',
    '<div><a href="/auth/">Zaloguj</a><input type="email"/></div>',
    '<div><a href="/auth/">Zaloguj</a><script>alert(1)</script></div>',
    '<div><a href="/auth/">Zaloguj</a><button onclick="steal()">Send</button></div>',
    '<div><a href="https://evil.example/auth/">Zaloguj</a></div>',
    '<div>Kontynuuj z Google</div>',
  ];
  for (const html of unsafe) {
    assert.equal(isSafePublishedPanel(html), false, html);
    const result = await buildPanelLogin({
      env: { PRODUCT_PLASMIC_API_TOKEN: TOKEN },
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

test("a failed or empty render falls back without leaking the error or the token", async () => {
  const failed = await buildPanelLogin({
    env: { PRODUCT_PLASMIC_API_TOKEN: TOKEN },
    render: () => {
      throw new Error(`unauthorized ${TOKEN}`);
    },
  });
  assert.equal(failed.status, "fallback_render_failed");
  assert.match(failed.html, /href="\/auth\/"/);
  assert.doesNotMatch(failed.html, /unauthorized|failed|Error/);
  assert.doesNotMatch(failed.html, new RegExp(TOKEN));

  for (const empty of [null, {}, { html: "   " }]) {
    const result = await buildPanelLogin({ env: { PRODUCT_PLASMIC_API_TOKEN: TOKEN }, render: () => empty });
    assert.equal(result.status, "fallback_render_failed");
    assert.match(result.html, /href="\/auth\/"/);
  }
});

test("the fallback document is self-contained and keeps the password sign-in reachable", () => {
  const html = renderPanelLoginPage();
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /lang="pl"/);
  assert.match(html, /href="\/auth\/"/);
  assert.match(html, /noindex/);
  assert.doesNotMatch(html, /<script/);
});
