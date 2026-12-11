import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";

const script = fileURLToPath(new URL("../scripts/test_coo_release_grant.py", import.meta.url));

test("Product COO grant contract passes positive and fail-closed fixtures", () => {
  const result = spawnSync("python3", [script], { encoding: "utf8" });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /Ran 9 tests/);
  assert.match(result.stderr, /OK/);
});
