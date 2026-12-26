import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const repo = resolve(import.meta.dirname, "..");
const workflowPath = ".github/workflows/product-agent-secret-consumption.yml";
const workflow = readFileSync(resolve(repo, workflowPath), "utf8");

test("secret consumption workflow is manual-only on main with read-only permissions", () => {
  assert.match(workflow, /^on:\n  workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^  push:/m);
  assert.doesNotMatch(workflow, /^  pull_request/m);
  assert.match(workflow, /permissions:\n  contents: read/);
  assert.match(workflow, /if: github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/main'/);
});

test("secret consumption workflow uses explicit named repository secrets", () => {
  assert.match(workflow, /CLIENT_ID: \$\{\{ secrets\.CLIENT_ID \}\}/);
  assert.match(workflow, /CLIENT_SECRET: \$\{\{ secrets\.CLIENT_SECRET \}\}/);
  assert.match(workflow, /GOOGLE_INTEGRATION_CLIENT_ID: \$\{\{ secrets\.CLIENT_ID \}\}/);
  assert.match(workflow, /GOOGLE_INTEGRATION_CLIENT_SECRET: \$\{\{ secrets\.CLIENT_SECRET \}\}/);
});

test("secret consumption workflow validates presence without disclosing values", () => {
  assert.match(workflow, /test -n "\$CLIENT_ID"/);
  assert.match(workflow, /test -n "\$CLIENT_SECRET"/);
  assert.doesNotMatch(workflow, /echo .*CLIENT_ID|echo .*CLIENT_SECRET|cat .*CLIENT/);
  assert.match(workflow, /length=%s/);
});

test("secret consumption workflow checks out without persisted credentials", () => {
  assert.match(workflow, /persist-credentials: false/);
});
