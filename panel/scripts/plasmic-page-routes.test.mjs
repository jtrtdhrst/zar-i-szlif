import test from "node:test";
import assert from "node:assert/strict";
import {
  PLASMIC_PROJECT_ID,
  PLASMIC_PUBLISHED_REVISION,
  ROUTE_PAGE_MAP,
  PANEL_RUNTIME_ROUTE_MAP,
  panelRouteOutputPath,
} from "./plasmic-page-routes.mjs";

const EXPECTED_ROUTES = [
  "/",
  "/panel-login/",
  "/auth/",
  "/integrations/google/callback/",
  "/aktywnosci/planowanie/",
  "/aktywnosci/podsumowanie/",
  "/aktywnosci/problemy/",
  "/eksperymenty/",
  "/eksperymenty/eksperyment/",
  "/eksperymenty/problem/",
  "/plan-roczny/",
  "/kontekst-zastepu/",
  "/kontekst-zastepu/role/",
  "/kontekst-zastepu/sprawnosci/",
  "/picker-google/",
];

test("pinned Plasmic project and revision", () => {
  assert.equal(PLASMIC_PROJECT_ID, "uSQPKY9PsZvrZSxJGSdBbi");
  assert.equal(PLASMIC_PUBLISHED_REVISION, 149);
});

test("route map covers every audited Product view exactly once", () => {
  assert.equal(ROUTE_PAGE_MAP.length, 15);
  const routes = ROUTE_PAGE_MAP.map((entry) => entry.route);
  assert.deepEqual([...routes].sort(), [...EXPECTED_ROUTES].sort());
  assert.equal(new Set(routes).size, routes.length, "routes must be unique");
});

test("every entry is a well-formed native Page mapping", () => {
  for (const entry of ROUTE_PAGE_MAP) {
    assert.equal(typeof entry.route, "string");
    assert.equal(typeof entry.page, "string");
    assert.equal(typeof entry.pageId, "string");
    assert.ok(entry.route.startsWith("/"), entry.route);
    assert.ok(entry.page.length > 0, entry.route);
    assert.ok(entry.pageId.length > 0, entry.route);
    assert.doesNotMatch(entry.page, /arena/i, entry.route);
  }
  const pageIds = ROUTE_PAGE_MAP.map((entry) => entry.pageId);
  assert.equal(new Set(pageIds).size, pageIds.length, "page ids must be unique");
});

test("home and auth routes are mapped", () => {
  assert.ok(ROUTE_PAGE_MAP.some((e) => e.route === "/" && e.page === "Panel Home"));
  assert.ok(ROUTE_PAGE_MAP.some((e) => e.route === "/auth/"));
  assert.ok(ROUTE_PAGE_MAP.some((e) => e.route === "/panel-login/"));
  assert.ok(ROUTE_PAGE_MAP.some((e) => e.route === "/integrations/google/callback/"));
});

test("no Custom Arena or ArenaFrame entries remain", () => {
  for (const entry of ROUTE_PAGE_MAP) {
    assert.doesNotMatch(entry.page, /arena/i);
  }
});


test("runtime routes use native Pages while auth handlers remain real", () => {
  assert.equal(PANEL_RUNTIME_ROUTE_MAP.length, ROUTE_PAGE_MAP.length - 2);
  assert.ok(PANEL_RUNTIME_ROUTE_MAP.some((entry) => entry.route === "/"));
  assert.ok(PANEL_RUNTIME_ROUTE_MAP.some((entry) => entry.route === "/panel-login/"));
  assert.ok(!PANEL_RUNTIME_ROUTE_MAP.some((entry) => entry.route === "/auth/"));
  assert.ok(!PANEL_RUNTIME_ROUTE_MAP.some((entry) => entry.route === "/integrations/google/callback/"));
  assert.equal(panelRouteOutputPath("/"), "dist/index.html");
  assert.equal(panelRouteOutputPath("/plan-roczny/"), "dist/plan-roczny/index.html");
  assert.throws(() => panelRouteOutputPath("/unknown/"), /Unknown Product panel route/);
});
