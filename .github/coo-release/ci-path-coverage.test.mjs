import assert from "node:assert/strict";
import { test } from "node:test";
import { PROJECT_MAP, classifyPath } from "../../scripts/ci-path-coverage.mjs";

const releaseProject = PROJECT_MAP.find(
  ({ id }) => id === "b78c0f66-8b70-4eda-bead-950df106d49e",
);

test("COO contract fixtures use the mapped non-release lane", () => {
  assert.equal(classifyPath(".github/coo-release/coo_release_grant.py"), "non-release");
  assert.deepEqual(
    [...releaseProject.lanes].sort(),
    ["code", "frontend", "non-release"],
  );
});

test("release workflow remains covered by the code lane", () => {
  assert.equal(classifyPath(".github/workflows/coo-release-contract.yml"), "code");
});
