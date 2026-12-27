import test from "node:test";
import assert from "node:assert/strict";
import {
  PLASMIC_PROJECT_ID,
  PLASMIC_PUBLISHED_REVISION,
  ROUTE_PAGE_MAP,
} from "../panel/scripts/plasmic-page-routes.mjs";

test("Product panel uses pinned native Plasmic Pages", () => {
  assert.equal(PLASMIC_PROJECT_ID, "uSQPKY9PsZvrZSxJGSdBbi");
  assert.equal(PLASMIC_PUBLISHED_REVISION, 149);
  assert.equal(ROUTE_PAGE_MAP.length, 15);
  assert.ok(ROUTE_PAGE_MAP.some((entry) => entry.route === "/" && entry.page === "Panel Home"));
  assert.ok(ROUTE_PAGE_MAP.some((entry) => entry.route === "/auth/"));
  assert.ok(ROUTE_PAGE_MAP.every((entry) => !/arena/i.test(entry.page)));
});
