import test from "node:test";
import assert from "node:assert/strict";
import {ROUTE_PAGE_MAP,PLASMIC_PUBLISHED_REVISION} from "./plasmic-page-routes.mjs";
test("map size",function(){assert.equal(PLASMIC_PUBLISHED_REVISION,149);assert.equal(ROUTE_PAGE_MAP.length,15);});
test("home auth",function(){assert.ok(ROUTE_PAGE_MAP.some(function(e){return e.route==="/"&&e.page==="Panel Home";}));assert.ok(ROUTE_PAGE_MAP.some(function(e){return e.route==="/auth/";}));});
