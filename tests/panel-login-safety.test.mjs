import test from "node:test";
import assert from "node:assert/strict";
import { LOGIN_ENTRY_PATH, isSafePublishedPanel } from "../panel/scripts/panel-login.mjs";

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

test("the fixed code-owned login path remains /logowanie", function () {
  assert.equal(LOGIN_ENTRY_PATH, "/logowanie");
});
