import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import "./personal-tasks.test.mjs";

const source = new URL("../public/", import.meta.url);
const output = new URL("../dist/", import.meta.url);

async function listFiles(root, prefix = "") {
  const entries = await readdir(root, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relative = `${prefix}${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...(await listFiles(new URL(`${entry.name}/`, root), `${relative}/`)));
    } else {
      assert.ok(entry.isFile(), `Unexpected public asset type: ${relative}`);
      files.push(relative);
    }
  }
  return files;
}

test("static builder copies all public files byte-for-byte", async () => {
  const files = await listFiles(source);
  assert.ok(files.includes("kompas-logo.png"));
  assert.ok(files.includes("__delivery-e2e.json"));
  assert.ok(files.includes("oauth/consent/index.html"));
  assert.ok(files.includes("oauth/consent/vendor/supabase.js"));
  for (const relative of files) {
    const expected = await readFile(new URL(relative, source));
    const actual = await readFile(new URL(relative, output));
    assert.deepEqual(actual, expected, `Public asset not in dist: ${relative}`);
  }
});

test("native delivery marker is a valid public JSON artifact", async () => {
  const marker = JSON.parse(await readFile(new URL("__delivery-e2e.json", output), "utf8"));
  assert.equal(marker.check, "native-github-coolify-delivery");
  assert.equal(marker.repository, "jtrtdhrst/zar-i-szlif");
  assert.equal(marker.component, "product-web");
});
