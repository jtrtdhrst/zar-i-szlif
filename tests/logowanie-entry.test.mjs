import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const conf = readFileSync(new URL("../ops/coolify/nginx.conf", import.meta.url), "utf8");

test("/logowanie is a fixed same-origin exact redirect entry", function () {
  const block = conf.match(/location\s+=\s*\/logowanie\s*\{([\s\S]*?)\}/);
  assert.ok(block, "missing exact location = /logowanie block");
  const body = block[1];
  assert.match(body, /return\s+302\s+\/auth\/\$is_args\$args;/);
  assert.doesNotMatch(body, /https?:\/\//, "the entry must stay same-origin");
  assert.doesNotMatch(body, /proxy_pass|\$scheme|\$host/, "the entry must not proxy or derive the target from the request");
});

test("/logowanie/ is exact and sibling paths keep the SPA fallback", function () {
  const block = conf.match(/location\s+=\s*\/logowanie\/\s*\{([\s\S]*?)\}/);
  assert.ok(block, "missing exact location = /logowanie/ block");
  assert.match(block[1], /return\s+302\s+\/auth\/\$is_args\$args;/);
  const locations = [...conf.matchAll(/location\s+([^\n{]*?)\s*\/logowanie\b/g)];
  assert.equal(locations.length, 2, "only the two exact login entry locations may match");
  for (const [, modifier] of locations) assert.equal(modifier.trim(), "=", "the login entry must be exact-match");
  assert.doesNotMatch(conf, /location\s+~\*?\s+[^\n{]*logowanie/, "no regex login route");
  assert.doesNotMatch(conf, /location\s+\/logowanie\b/, "no prefix login route");
});

test("/logowanie does not add a second proxy or off-origin redirect", function () {
  const proxyPasses = [...conf.matchAll(/proxy_pass\s+([^;]+);/g)];
  assert.equal(proxyPasses.length, 1, "only the reviewed OAuth callback proxy is allowed");
  assert.match(proxyPasses[0][1], /^https:\/\/supabase-staging\./);
  assert.doesNotMatch(conf, /return\s+30[1278]\s+https?:\/\//, "no hardcoded off-origin redirect");
});
