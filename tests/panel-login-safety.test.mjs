import test from "node:test";
import assert from "node:assert/strict";
import {
  LOGIN_ENTRY_PATH,
  buildPanelLogin,
  isSafePublishedPanel,
  renderPanelLoginPage,
} from "../panel/scripts/panel-login.mjs";

const TOKEN = "test-project-token-abcdefgh";

test("off-origin auth or login links remain unsafe while same-origin entries pass", function () {
  for (const html of [
    "<div><a href=\"https://evil.example/auth/\">Zaloguj</a></div>",
    "<div><a href=\"https://evil.example/logowanie\">Zaloguj</a></div>",
    "<div><a href=\"//evil.example/auth/\">Zaloguj</a></div>",
    "<div><a href=\"/other/auth/\">Zaloguj</a></div>",
  ]) {
    assert.equal(isSafePublishedPanel(html), false, html);
  }
  for (const html of [
    "<a href=\"/auth/\">Zaloguj</a>",
    "<a href=\"https://panel.zariszlif.pl/auth/?provider=google\">Google</a>",
    "<a href=\"/logowanie\">Zaloguj</a>",
    "<a href=\"/logowanie?provider=google\">Google</a>",
    "<section><h1>Panel</h1></section>",
  ]) {
    assert.equal(isSafePublishedPanel(html), true, html);
  }
});

test("executable URL schemes are rejected in quoted, unquoted and HTML-encoded links", function () {
  for (const html of [
    "<a href=\"javascript:alert(1)\">x</a>",
    "<a href=\x27javascript:alert(1)\x27>x</a>",
    "<a href=javascript:alert(1)>x</a>",
    "<a HREF=\" JaVaScRiPt:alert(1)\">x</a>",
    "<a href=\"java&#x73;cript:alert(1)\">x</a>",
    "<a href=\"&#106;avascript:alert(1)\">x</a>",
    "<a href=\"javascript&colon;alert(1)\">x</a>",
    "<a href=\"java&#x0a;script:alert(1)\">x</a>",
    "<a href=java&#x73;cript:alert(1)>x</a>",
    "<a href=\"&#x6a;avascript&#58;alert(1)\">x</a>",
    "<a href=\"&#x6A;&#x61;&#x76;&#x61;&#x73;&#x63;&#x72;&#x69;&#x70;&#x74;&#x3A;alert(1)\">x</a>",
    "<a href=\"vbscript:msgbox(1)\">x</a>",
    "<a href=\"data:text/html,hello\">x</a>",
    "<a href=data:text/html,hello>x</a>",
  ]) {
    assert.equal(isSafePublishedPanel(html), false, html);
  }
  for (const html of [
    "<a href=\"https://example.com/pomoc\">Pomoc</a>",
    "<a href=\"/logowanie\">Zaloguj</a>",
    "<a href=\"https://panel.zariszlif.pl/auth/?provider=google\">Google</a>",
    "<section><h1>Panel</h1><p>Kontynuuj z Google</p></section>",
  ]) {
    assert.equal(isSafePublishedPanel(html), true, html);
  }
});

test("active embedding and document-control elements are rejected with encoded srcdoc", function () {
  for (const html of [
    "<iframe srcdoc=\"&lt;script&gt;parent.alert(1)&lt;/script&gt;\"></iframe>",
    "<IFRAME SRCDOC=\"&lt;script&gt;alert(1)&lt;/script&gt;\"></IFRAME>",
    "<iframe src=\"javascript:alert(1)\"></iframe>",
    "<iframe src=\"https://evil.example/\"></iframe>",
    "<object data=\"https://evil.example/\"></object>",
    "<embed src=\"https://evil.example/\">",
    "<applet code=\"Evil.class\"></applet>",
    "<frame src=\"https://evil.example/\">",
    "<frameset><frame src=\"https://evil.example/\"></frameset>",
    "<portal src=\"https://evil.example/\"></portal>",
    "<base href=\"https://evil.example/\">",
    "<meta http-equiv=\"refresh\" content=\"0;url=https://evil.example/\">",
    "<link rel=\"stylesheet\" href=\"https://evil.example/x.css\">",
    "<svg><a xlink:href=\"javascript:alert(1)\">x</a></svg>",
    "<math><mtext>x</mtext></math>",
  ]) {
    assert.equal(isSafePublishedPanel(html), false, html);
  }
  for (const html of [
    "<section><h1>Panel</h1><p>Kontynuuj z Google</p></section>",
    "<div><p>Static presentation</p><a href=\"/logowanie\">Zaloguj</a></div>",
  ]) {
    assert.equal(isSafePublishedPanel(html), true, html);
  }
});

test("a render with an executable link or active embed falls back without rendering it", async function () {
  for (const html of [
    "<a href=javascript:alert(1)>x</a>",
    "<iframe srcdoc=\"&lt;script&gt;parent.alert(1)&lt;/script&gt;\"></iframe>",
  ]) {
    const result = await buildPanelLogin({
      env: { PRODUCT_PLASMIC_API_TOKEN: TOKEN },
      render: () => ({ html, component: "Panel Auth", path: "/" }),
    });
    assert.equal(result.status, "fallback_unsafe_design", html);
    assert.doesNotMatch(result.html, /javascript:|iframe|srcdoc/i);
  }
});

test("the fixed code-owned login link renders as a real same-origin anchor", function () {
  const html = renderPanelLoginPage({ design: { html: "<main><p>Panel</p></main>" } });
  assert.match(html, /<p class="panel-login-auth-entry"><a href="\/logowanie">Logowanie hasłem lub sesją<\/a><\/p>/);
  assert.doesNotMatch(html, />p class="panel-login-auth-entry"/);
  assert.equal(LOGIN_ENTRY_PATH, "/logowanie");
});
