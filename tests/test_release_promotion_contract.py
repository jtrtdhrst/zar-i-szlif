"""Prevent accidental bypass of the externally controlled Paperclip release lane.

Product CI executes on trusted main push or main dispatch only, never on
unreviewed PR-head workflows. Pre-merge exact-SHA local CI requires independent
native review. The Ubuntu release controller alone verifies admission and
Coolify HTTP readback; this workflow never writes ci-approved.
"""
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github" / "workflows" / "product-ci.yml"


class ReleaseContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = WORKFLOW.read_text(encoding="utf-8")

    def test_source_identifies_external_gated_owner(self):
        self.assertIn("RELEASE_OWNER: native-paperclip-product-promotion-v1", self.source)
        self.assertIn("Enforce external reviewed-promotion contract", self.source)

    def test_ci_repository_owner_matches_current_canonical_source(self):
        self.assertIn("GITHUB_REPOSITORY", self.source)
        self.assertIn("'jtrtdhrst/zar-i-szlif'", self.source)
        self.assertNotIn("miloszspyrka-code/zar-i-szlif", self.source)

    def test_main_checkout_must_match_workflow_sha_before_source_execution(self):
        self.assertIn("Verify checked-out main SHA before executing repository code", self.source)
        self.assertIn('test "$(git rev-parse --verify HEAD)" = "$GITHUB_SHA"', self.source)
        self.assertIn(
            'test "$(git rev-parse --verify HEAD)" = "$(git rev-parse --verify refs/remotes/origin/main)"',
            self.source,
        )
        verification = self.source.index("Verify checked-out main SHA before executing repository code")
        validation = self.source.index("Enforce external reviewed-promotion contract")
        self.assertLess(verification, validation)

    def test_rootless_runner_admission_hook_is_source_controlled_and_fail_closed(self):
        hook = (ROOT / "ops" / "ci" / "zis-product-runner-admission.sh").read_text(encoding="utf-8")
        self.assertTrue(hook.startswith("#!/usr/bin/env bash"))
        self.assertIn("set -Eeuo pipefail", hook)
        self.assertNotIn("miloszspyrka-code/zar-i-szlif", hook)
        self.assertIn("GITHUB_REPOSITORY:-", hook)
        self.assertIn("'jtrtdhrst/zar-i-szlif'", hook)
        self.assertIn("jtrtdhrst/zar-i-szlif/.github/workflows/product-ci.yml@refs/heads/main", hook)
        self.assertIn("actions-zis-product", hook)
        self.assertIn("GITHUB_EVENT_NAME:-", hook)
        self.assertIn("workflow_dispatch", hook)
        self.assertIn("'refs/heads/main'", hook)
        self.assertIn("GITHUB_SHA:-", hook)
        self.assertIn("zis-rootless-docker/docker.sock", hook)
        self.assertIn("! -w /run/docker.sock", hook)
        self.assertIn("! -r /opt/zis-actions-runner-harness/.credentials", hook)
        self.assertIn("exit 86", hook)

    def test_no_automatic_ref_write_or_direct_deployment(self):
        for forbidden in ("  promote-release:", "  verify-production:",
                          "contents: write", "git push origin",
                          "gh api repos/", "git update-ref"):
            with self.subTest(forbidden=forbidden):
                self.assertNotIn(forbidden, self.source)

    def test_product_validation_requires_trusted_main_and_never_runs_pr_head(self):
        # The workflow file on a PR can itself be malicious: no PR-originated
        # workflow may schedule this persistent, production-adjacent runner.
        for forbidden in ("  pull_request:\n", "  pull_request_target:\n"):
            with self.subTest(forbidden=forbidden):
                self.assertNotIn(forbidden, self.source)
        for required in ("  push:\n", "    branches: [main]", "  workflow_dispatch:\n",
                         "if: github.ref == 'refs/heads/main'",
                         "runs-on: ubuntu-latest",
                         "Defense in depth - trusted main on ephemeral hosted runner",
                         "  validate-product:", "npm run validate:code",
                         "docker build --file ops/coolify/Dockerfile",
                         "Verify source SHA is emitted by the real nginx entrypoint",
                         "Reject versionless container starts"):
            with self.subTest(required=required):
                self.assertIn(required, self.source)

    def test_ephemeral_ci_runner_has_no_vps_socket_or_production_credentials(self):
        self.assertIn("runs-on: ubuntu-latest", self.source)
        self.assertIn("test \"${RUNNER_ENVIRONMENT}\" = 'github-hosted'", self.source)
        self.assertIn("test \"${RUNNER_OS}\" = 'Linux'", self.source)
        self.assertNotIn("runs-on: [self-hosted", self.source)
        self.assertNotIn("DOCKER_HOST:", self.source)
        self.assertNotIn("/run/zis-rootless-docker/docker.sock", self.source)
        self.assertNotIn("actions-zis-product", self.source)
        self.assertIn("persist-credentials: false", self.source)
        self.assertIn("permissions:\n  contents: read\n", self.source)

    def test_owned_image_workflows_use_ephemeral_hosted_main_only(self):
        # Mascot retains its dedicated trusted-main hosted publisher for
        # explicit dispatch only. The Web OCI publisher was retired as
        # redundant with the Git-backed Coolify build; its unique health smoke
        # now lives in product-ci.yml.
        paths = (
            ".github/workflows/product-mascot-owned-image.yml",
        )
        for path in paths:
            with self.subTest(workflow=path):
                content = (ROOT / path).read_text(encoding="utf-8")
                self.assertIn("runs-on: ubuntu-latest", content)
                self.assertIn("test \"$RUNNER_ENVIRONMENT\" = github-hosted", content)
                self.assertIn("test \"$RUNNER_OS\" = Linux", content)
                self.assertIn("test -S /var/run/docker.sock", content)
                self.assertNotIn("runs-on: [self-hosted", content)
                self.assertNotIn("DOCKER_HOST:", content)
                self.assertNotIn("/run/zis-rootless-docker/docker.sock", content)
                self.assertIn("github.ref == 'refs/heads/main'", content)
                self.assertIn("github.event_name == 'workflow_dispatch'", content)
                self.assertNotIn("  push:\n", content, "main pushes must not publish automatically")
                self.assertIn("persist-credentials: false", content)
                self.assertIn("node-version: '24'", content)
                self.assertIn("packages: write", content)
                self.assertIn("docker manifest inspect", content)
                self.assertIn("org.opencontainers.image.revision", content)
                self.assertNotIn("pull_request:", content)
                self.assertNotIn("pull_request_target:", content)

    def test_redundant_web_oci_publisher_stays_retired(self):
        # Coolify builds Product Web from Git on main; the rollback target is
        # the previous Coolify deployment digest, not a GHCR tag. No consumer
        # may resurrect the duplicate publisher.
        self.assertFalse((ROOT / ".github/workflows/product-web-owned-image.yml").exists())
        for workflow in sorted((ROOT / ".github" / "workflows").glob("*.yml")):
            self.assertNotIn("ghcr.io/jtrtdhrst/product-web:", workflow.read_text(encoding="utf-8"), workflow.name)

    def test_product_host_has_one_manual_trusted_main_publisher_and_pr_only_verification(self):
        # The legacy Product MCP publisher failed GHCR authorization; never
        # let it coexist with the canonical owned OCI workflow again.
        legacy = ROOT / ".github/workflows/product-host-owned-image.yml"
        self.assertFalse(legacy.exists(), "Duplicate Product MCP publisher must stay removed")
        canonical = (ROOT / ".github/workflows/product-host-oci.yml").read_text(encoding="utf-8")
        for required in (
            "runs-on: ubuntu-latest",
            "  pull_request:\n",
            "  workflow_dispatch:\n",
            "      source_sha:\n",
            "    if: github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'",
            "  contents: read",
            "      packages: write",
            "persist-credentials: false",
            "test \"$GITHUB_REPOSITORY\" = 'jtrtdhrst/zar-i-szlif'",
            "test \"$GITHUB_REF\" = 'refs/heads/main'",
            "test \"$(git rev-parse HEAD)\" = \"$EXPECTED_SHA\"",
            "git merge-base --is-ancestor \"$EXPECTED_SHA\" origin/main",
            "docker buildx imagetools inspect \"$IMAGE\"",
            "docker/build-push-action@v6",
            "          push: true",
            "ghcr.io/${{ github.repository_owner }}/zar-i-szlif-product-host:sha-${{ github.event.inputs.source_sha || github.sha }}",
            "org.opencontainers.image.revision=${{ github.event.inputs.source_sha || github.sha }}",
            "DIGEST: ${{ steps.image.outputs.digest }}",
            "Positive health and negative unauthorized MCP E2E inside isolated container",
            "unauth.status!==401",
            "get.status!==405",
        ):
            with self.subTest(required=required):
                self.assertIn(required, canonical)
        for forbidden in (
            "runs-on: [self-hosted",
            "DOCKER_HOST:",
            "  push:\n",
            "  pull_request_target:\n",
            "ghcr.io/jtrtdhrst/product-mcp-host:",
        ):
            with self.subTest(forbidden=forbidden):
                self.assertNotIn(forbidden, canonical)

    def test_runner_never_executes_dependency_install_on_host(self):
        # A lockfile may contain lifecycle hooks. Run them only in the
        # unprivileged rootless build, not under the persistent runner UID.
        self.assertNotIn("actions/setup-node@", self.source)
        self.assertNotIn("      - name: Install locked dependencies", self.source)
        self.assertNotIn("run: npm ci", self.source)
        self.assertIn('docker build --file ops/coolify/Dockerfile.ci --tag "$CI_VALIDATION_TAG" ops/coolify', self.source)
        self.assertIn('--mount "type=bind,src=$GITHUB_WORKSPACE,dst=/source,readonly"', self.source)
        self.assertIn('--mount "type=volume,src=$volume,dst=/workspace"', self.source)
        self.assertIn("npm --prefix mcp/product-host ci --no-audit --no-fund", self.source)
        self.assertIn("docker run --rm --network none", self.source)

    def test_product_ci_tags_are_unique_per_run_attempt(self):
        self.assertNotIn("CI_BUILD_TAG:", self.source)
        for tag in ("CI_VALIDATION_TAG", "CI_VERIFIED_TAG"):
            self.assertIn(tag + ": product-ci:", self.source)
        self.assertIn("${{ github.run_id }}", self.source)
        self.assertIn("${{ github.run_attempt }}", self.source)
        self.assertNotIn("SOURCE_BUILD_IMAGE=$CI_BUILD_TAG", self.source)
        self.assertIn('--tag "$CI_VERIFIED_TAG" app/web', self.source)
        self.assertIn('name="$CI_CANARY_NAME"', self.source)
        self.assertNotIn("--tag product-ci:build", self.source)
        self.assertNotIn("--tag product-ci:validation", self.source)
        self.assertNotIn("--tag product-ci:verified", self.source)

    def test_rootless_ci_disk_recovery_is_bounded_to_unused_build_cache(self):
        admission = self.source.index("Defense in depth - trusted main on ephemeral hosted runner")
        release_gate = self.source.index("Enforce external reviewed-promotion contract")
        recovery = self.source.index("Reclaim disposable hosted BuildKit cache")
        build = self.source.index("Build disposable validation toolchain")
        self.assertLess(admission, release_gate)
        self.assertLess(release_gate, recovery)
        self.assertLess(recovery, build)
        scope = self.source[recovery:build]
        self.assertIn('df -PB1 "$RUNNER_TEMP"', scope)
        self.assertIn("docker builder prune --all --force", scope)
        self.assertIn("reserve_bytes=$((8 * 1024 * 1024 * 1024))", scope)
        self.assertIn("available_bytes >= reserve_bytes", scope)
        for forbidden in ("docker system prune", "docker image prune", "docker volume prune",
                          "docker volume rm", "rm -rf", "docker rmi"):
            with self.subTest(forbidden=forbidden):
                self.assertNotIn(forbidden, scope)

    def test_global_token_is_read_only(self):
        self.assertIn("permissions:\n  contents: read\n", self.source)


if __name__ == "__main__":
    unittest.main()
