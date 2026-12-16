import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

// The real Coolify Web build runs `npm test` in a node:24-bookworm-slim stage
// without a git binary, so the Git behavior fixture must skip there instead of
// spawning a missing executable.
const gitAvailable = spawnSync("git", ["--version"], { stdio: "ignore" }).status === 0;

const repo = resolve(import.meta.dirname, "..");
const workflows = resolve(repo, ".github", "workflows");
const gate = readFileSync(resolve(workflows, "pr-merge-gate.yml"), "utf8");

// The main-protection ruleset requires both Actions contexts by exact name and
// one workflow must own each of them, or a merge blocks forever.
test("one workflow owns both required merge contexts", () => {
  for (const context of ["PR baseline", "Verify GitHub PR and main checkout"]) {
    assert.match(gate, new RegExp(`^    name: ${context}$`, "m"), context);
    for (const file of readdirSync(workflows).filter((entry) => entry.endsWith(".yml"))) {
      if (file === "pr-merge-gate.yml") continue;
      const content = readFileSync(resolve(workflows, file), "utf8");
      assert.ok(!content.includes(`name: ${context}`), `${file} duplicates required context ${context}`);
    }
  }
  assert.equal(existsSync(resolve(workflows, "native-git-delivery-e2e.yml")), false);
});

test("exact-main verification runs on push while the expensive baseline stays PR-only", () => {
  const trigger = gate.split("\npermissions:")[0];
  assert.match(trigger, /^  pull_request:\n    branches: \[main\]$/m);
  assert.match(trigger, /^  push:\n    branches: \[main\]$/m);
  assert.match(trigger, /^  workflow_dispatch:$/m);
  assert.doesNotMatch(trigger, /^    paths:/m, "exact-main verification must not be path-filtered");

  const nativeJob = gate.slice(gate.indexOf("  native-git-delivery:"), gate.indexOf("  pr-baseline:"));
  assert.match(nativeJob, /name: Verify GitHub PR and main checkout/);
  assert.doesNotMatch(nativeJob, /\n    if:/, "checkout verification must run on every gate event");
  assert.match(nativeJob, /persist-credentials: false/);
  assert.match(nativeJob, /test "\$GITHUB_REPOSITORY" = "\$EXPECTED_REPO"/);
  assert.match(nativeJob, /test "\$\(git rev-parse --verify HEAD\)" = "\$EXPECTED_SHA"/);
  assert.match(nativeJob, /pull_request\) test "\$BASE_REF" = main/);
  assert.match(nativeJob, /push\) test "\$REF_NAME" = refs\/heads\/main/);
  assert.match(nativeJob, /workflow_dispatch\) test "\$REF_NAME" = refs\/heads\/main/);
  assert.match(nativeJob, /! git config --local --get http\.https:\/\/github\.com\/\.extraheader/);

  const baseline = gate.slice(gate.indexOf("  pr-baseline:"));
  assert.match(
    baseline,
    /if: github\.event_name == 'pull_request' \|\| github\.event_name == 'workflow_dispatch'/,
    "baseline builds must not rerun on every main push",
  );
});

test(
  "changed-path selection sees both sides of a rename and every delete",
  { skip: gitAvailable ? false : "git binary is not installed in this build environment" },
  () => {
  const dir = mkdtempSync(join(tmpdir(), "merge-gate-"));
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=CI", "-c", "user.email=ci@example.invalid", ...args], {
      cwd: dir,
      encoding: "utf8",
    });
  try {
    git("init", "-q");
    mkdirSync(join(dir, "ops", "mascot-worker"), { recursive: true });
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "ops", "mascot-worker", "moved.mjs"), "export {};\n");
    writeFileSync(join(dir, "ops", "mascot-worker", "deleted.mjs"), "export {};\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    git("mv", "ops/mascot-worker/moved.mjs", "docs/moved.mjs");
    git("rm", "-q", "ops/mascot-worker/deleted.mjs");
    git("commit", "-q", "-m", "rename and delete");

    const command = gate.match(/changed="\$\(git diff --name-only ([^"]*)HEAD\^1 HEAD\)"/);
    assert.ok(command, "merge gate changed-path command is missing");
    const changed = git("diff", "--name-only", ...command[1].trim().split(/\s+/), "HEAD^1", "HEAD")
      .trim()
      .split("\n");
    assert.deepEqual(
      new Set(changed),
      new Set(["ops/mascot-worker/moved.mjs", "docs/moved.mjs", "ops/mascot-worker/deleted.mjs"]),
      "rename source, rename destination and delete must all remain visible",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
