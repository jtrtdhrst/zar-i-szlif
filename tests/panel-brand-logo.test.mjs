// Brand contract for the current Product Web chrome (ZARI-771).
//
// Żar i Szlif is the public product name. The historical compass logo and
// "Kompas Zbiórek" label must not render on current Product surfaces; no new
// logo is invented here (Designer owns authorized brand assets).

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const brandHeader = read("registry/kompas/components/brand-header.js");
const buildStatic = read("panel/scripts/build-static.mjs");
const buildWorker = read("app/cloudflare-worker/build-worker.mjs");
const worker = read("app/cloudflare-worker/worker.js");
const legacyBrand = /Kompas Zbiórek|Kompasu Zbiórek/u;

test("panel brand header renders the Żar i Szlif wordmark without the legacy logo", () => {
  assert.match(brandHeader, /<span class="brand-name">Żar i Szlif<\/span>/);
  assert.match(brandHeader, /aria-label="Strona główna Żar i Szlif"/);
  assert.doesNotMatch(brandHeader, /<img\b/);
  assert.doesNotMatch(brandHeader, /kompas-logo\.png/);
  assert.doesNotMatch(brandHeader, legacyBrand);
});

test("legacy logo bytes stay shipped for rollback while current auth pages use text branding", () => {
  const logoPath = new URL("../panel/public/kompas-logo.png", import.meta.url);
  assert.ok(statSync(logoPath).size > 0, "panel/public/kompas-logo.png must remain intact");
  const header = readFileSync(logoPath).subarray(0, 8);
  assert.deepEqual([...header], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "logo must be a PNG");
  for (const path of [
    "panel/public/auth/index.html",
    "panel/public/oauth/consent/index.html",
  ]) {
    const html = read(path);
    assert.match(html, /Żar i Szlif/);
    assert.doesNotMatch(html, legacyBrand);
    assert.doesNotMatch(html, /kompas-logo\.png/);
  }
  assert.match(buildStatic, /<title>Żar i Szlif<\/title>/);
  assert.match(buildStatic, /cp\(panelPath\("public"\), panelPath\("dist"\), \{/);
  assert.match(buildStatic, /await lstat\(source\)/, "reject symlinks and special asset types");
  assert.match(buildStatic, /Unsupported static asset type/, "fail closed on unsafe assets");
  assert.match(buildStatic, /Reserved generated asset name/, "do not overwrite generated release data");
});

test("the widget build no longer rewrites a retired logo or old brand", () => {
  assert.doesNotMatch(buildWorker, /kompas-logo\.png/);
  assert.doesNotMatch(buildWorker, /Kompas Zbiórek/);
  assert.match(buildWorker, /panel\/dist\/index\.html/);
});

test("the shipped legacy widget bundle carries the current brand and no old host", () => {
  assert.ok(worker.includes("Żar i Szlif"), "generated worker.js must carry the current brand");
  assert.ok(!worker.includes("Kompas Zbiórek"), "generated worker.js must not carry the legacy brand");
  assert.ok(!worker.includes("baza-zabaw.milosz-spyrka.workers.dev"));
});
