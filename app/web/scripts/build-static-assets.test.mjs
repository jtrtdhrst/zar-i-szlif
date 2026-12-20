import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import "./personal-tasks.test.mjs";

const source = new URL("../public/", import.meta.url);
const output = new URL("../dist/", import.meta.url);

async function listPublicFiles(directory, prefix = "") {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await listPublicFiles(new URL(`${entry.name}/`, directory), relative)));
    } else {
      assert.ok(entry.isFile(), `Unexpected public asset type: ${relative}`);
      files.push(relative);
    }
  }
  return files;
}

test("static builder copies all public files byte-for-byte", async () => {
  const entries = await readdir(source, { withFileTypes: true });
  assert.ok(entries.some((entry) => entry.name === "kompas-logo.png"));
  assert.ok(entries.some((entry) => entry.name === "__delivery-e2e.json"));
  const files = await listPublicFiles(source);
  assert.ok(files.includes("auth/index.html"));
  assert.ok(files.includes("auth/vendor/supabase-js-2.120.1.js"));
  for (const file of files) {
    const expected = await readFile(new URL(file, source));
    const actual = await readFile(new URL(file, output));
    assert.deepEqual(actual, expected, `Public asset not in dist: ${file}`);
  }
});

test("native delivery marker is a valid public JSON artifact", async () => {
  const marker = JSON.parse(await readFile(new URL("__delivery-e2e.json", output), "utf8"));
  assert.equal(marker.check, "native-github-coolify-delivery");
  assert.equal(marker.repository, "jtrtdhrst/zar-i-szlif");
  assert.equal(marker.component, "product-web");
});
