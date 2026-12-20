import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '..');
const workflows = resolve(repo, '.github', 'workflows');
const manifest = JSON.parse(readFileSync(resolve(repo, 'ops/coolify/product-service-delivery.json'), 'utf8'));
const buildRoots = JSON.parse(readFileSync(resolve(repo, 'ops/service-build-roots.json'), 'utf8'));

const workflow = (name) => readFileSync(resolve(workflows, name), 'utf8');
const service = (id) => manifest.services.find((entry) => entry.id === id);

test('delivery manifest accounts for every Coolify resource exactly once', () => {
  assert.equal(manifest.schema_version, 1);
  assert.equal(manifest.source_repository, 'jtrtdhrst/zar-i-szlif');
  assert.equal(manifest.source_branch, 'main');
  assert.equal(manifest.source_build_manifest, 'ops/service-build-roots.json');

  const production = manifest.services.map((entry) => entry.production_uuid);
  const nonProduction = manifest.non_production_resources.map((entry) => entry.uuid);
  const all = [...production, ...nonProduction];
  assert.equal(new Set(all).size, all.length, 'a Coolify resource cannot have two delivery roles');
  assert.deepEqual(new Set(all), new Set(buildRoots.resources.map((entry) => entry.uuid)));

  assert.equal(manifest.services.length, 3);
  assert.equal(service('product-web').production_uuid, 'k0vwdsjazxguvgmh4qixjgxn');
  assert.equal(service('product-mascot-worker').production_uuid, 'e8rnh91jkim7cladg7lqdmfu');
  assert.equal(service('product-mcp-host').production_uuid, 'xevk2uwgf7lgbnflyvwkaoqp');
  assert.equal(manifest.non_production_resources.find((entry) => entry.id === 'zar-i-szlif-mcp-host-image-rollback').uuid, 'z4ikllc2j5zvhjr2tyloovmg');
  assert.equal(manifest.non_production_resources.find((entry) => entry.id === 'zar-i-szlif-image-canary').uuid, 'cs847jiwtuq5rlm8ntjeohgf');
});

test('each service has one declared production resource and no second delivery path', () => {
  assert.deepEqual(
    manifest.services.map((entry) => [entry.id, entry.delivery]),
    [
      ['product-web', 'git'],
      ['product-mascot-worker', 'git'],
      ['product-mcp-host', 'git'],
    ],
  );

  const imageServices = manifest.services.filter((entry) => entry.delivery === 'image');
  assert.equal(imageServices.length, 0);

  for (const entry of manifest.services) {
    if (entry.delivery === 'git') {
      assert.equal(entry.post_merge_image_workflow, null, `${entry.id} must not declare an image delivery path`);
    } else {
      assert.ok(entry.post_merge_image_workflow, `${entry.id} must name its image publisher`);
    }
  }

  const gitServices = manifest.services.filter((entry) => entry.delivery === 'git');
  assert.ok(gitServices.length > 0);
  for (const entry of gitServices) {
    assert.ok(entry.watch_manifest, `${entry.id} must declare its watch contract`);
    assert.ok(existsSync(resolve(repo, entry.watch_manifest)), entry.watch_manifest);
    const watch = JSON.parse(readFileSync(resolve(repo, entry.watch_manifest), 'utf8'));
    assert.equal(watch.application_uuid, entry.production_uuid, entry.id);
    assert.equal(watch.branch, manifest.source_branch, entry.id);
  }
});

test('consumer evidence is separated from owner-declared or attested topology', () => {
  const web = service('product-web');
  assert.equal(web.consumer_evidence.status, 'VERIFIED_PUBLIC_RELEASE');
  assert.equal(web.consumer_evidence.uuid_status, 'OWNER_DECLARED');
  assert.match(web.consumer_evidence.readback, /^https:\/\/panel\.zariszlif\.pl\/__release\.json$/);

  const mascot = service('product-mascot-worker');
  assert.equal(mascot.consumer_evidence.status, 'UNVERIFIED');
  assert.equal(mascot.consumer_evidence.uuid_status, 'OWNER_DECLARED');
  assert.ok(mascot.consumer_evidence.blocker.length > 30);
  assert.equal(mascot.consumer_evidence.owner, 'COO');
  assert.ok(mascot.consumer_evidence.rollback_consequence.length > 30);

  // The MCP Host public consumer is verified, but its UUID binding and
  // internal runtime facts are attested, and authenticated E2E is NOT_VERIFIED.
  const host = service('product-mcp-host');
  assert.equal(host.consumer_evidence.status, 'VERIFIED_PUBLIC_RELEASE');
  assert.equal(host.consumer_evidence.uuid_status, 'ATTESTED');
  assert.match(host.consumer_evidence.readback, /^https:\/\/mcp\.zariszlif\.pl\/__release\.json$/);
  assert.match(host.consumer_evidence.blocker, /NOT_VERIFIED/);
  assert.match(host.consumer_evidence.blocker, /attested/);
  assert.equal(host.consumer_evidence.owner, 'COO');
  assert.ok(host.consumer_evidence.rollback_consequence.length > 30);

  for (const entry of manifest.services) {
    if (entry.consumer_evidence.status !== 'VERIFIED_PUBLIC_RELEASE') {
      assert.ok(entry.consumer_evidence.blocker, `${entry.id} cannot claim verified delivery without readback`);
    }
  }
});

test('MCP publisher is immutable, manual-only and is not presented as a production promotion', () => {
  const host = workflow('product-host-oci.yml');
  assert.doesNotMatch(host, /^  push:/m, 'main pushes must not publish automatically');
  assert.match(host, /^  pull_request:$/m);
  assert.match(host, /^  workflow_dispatch:$/m);
  assert.match(host, /needs: verify/);
  assert.match(host, /if: github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/main'/);
  assert.match(host, /git merge-base --is-ancestor "\$EXPECTED_SHA" origin\/main/);
  assert.match(host, /docker buildx imagetools inspect "\$IMAGE"/);
  assert.match(host, /docker\/build-push-action@v6/);
  assert.match(host, /push: true/);
  assert.match(host, /zar-i-szlif-product-host:sha-\$\{\{ github\.event\.inputs\.source_sha \|\| github\.sha \}\}/);
  assert.match(host, /org\.opencontainers\.image\.revision=\$\{\{ github\.event\.inputs\.source_sha \|\| github\.sha \}\}/);
  assert.match(host, /DIGEST: \$\{\{ steps\.image\.outputs\.digest \}\}/);
  assert.match(host, /\[\[ "\$DIGEST" =~ \^sha256:\[0-9a-f\]\{64\}\$ \]\]/);
  assert.doesNotMatch(host, /:latest\b/, 'the publisher must not use a mutable tag');

  // The Git cutover superseded the image promotion path, and the retained
  // rollback resource reads a local registry tag, not this GHCR tag. The
  // workflow is kept for explicit dispatch only.
  const hostService = service('product-mcp-host');
  assert.equal(hostService.production_promotion, undefined);
  const retention = hostService.redundant_oci_publisher;
  assert.equal(retention.workflow, '.github/workflows/product-host-oci.yml');
  assert.equal(retention.status, 'RETAINED_DISPATCH_ONLY');
  assert.equal(retention.automatic_publication, false);
  assert.equal(retention.owner, 'COO');
  assert.ok(retention.retire_only_after.length >= 3);
  assert.equal(
    manifest.non_production_resources.find((entry) => entry.id === 'zar-i-szlif-mcp-host-image-rollback').uuid,
    'z4ikllc2j5zvhjr2tyloovmg',
  );

  for (const file of readdirSync(workflows).filter((entry) => entry.endsWith('.yml'))) {
    const text = workflow(file);
    assert.doesNotMatch(text, /secrets\.COOLIFY|COOLIFY_(?:TOKEN|API|URL)|api\.coolify|\/api\/v1\/deploy/, `unexpected Coolify promotion capability: ${file}`);
  }
});

test('Mascot OCI lane is dispatch-only after the no-consumer audit', () => {
  const mascot = service('product-mascot-worker');
  assert.equal(mascot.consumer_evidence.status, 'UNVERIFIED');
  assert.equal(mascot.consumer_evidence.owner, 'COO');
  assert.match(mascot.consumer_evidence.detail, /found no active or rollback consumer/);
  assert.match(mascot.consumer_evidence.blocker, /operator-declared/);
  assert.equal(mascot.artifact_workflow_automatic, false);
  assert.equal(mascot.artifact_workflow, '.github/workflows/product-mascot-owned-image.yml');
  assert.match(mascot.artifact_workflow_role, /dispatch-only/);
  assert.match(mascot.rollback, /No verified rollback image/);
  assert.equal(mascot.rollback_evidence.status, 'UNAVAILABLE');

  // Production remains the native Coolify Git build; no second delivery path.
  assert.equal(mascot.delivery, 'git');
  assert.equal(mascot.post_merge_image_workflow, null);

  const source = workflow('product-mascot-owned-image.yml');
  assert.doesNotMatch(source, /^  push:/m, 'affected and unrelated main pushes must not publish');
  assert.match(source, /^  workflow_dispatch:$/m);
  assert.match(source, /if: github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/main'/);
  assert.match(source, /test "\$GITHUB_REPOSITORY" = "jtrtdhrst\/zar-i-szlif"/);
  assert.match(source, /test "\$GITHUB_REF" = refs\/heads\/main/);
  assert.match(source, /test "\$\(git rev-parse HEAD\)" = "\$GITHUB_SHA"/);
  assert.match(source, /docker manifest inspect "\$ref"/);
  assert.match(source, /Missing immutable registry digest/);

  assert.equal(existsSync(resolve(workflows, 'product-web-owned-image.yml')), false);
  for (const file of readdirSync(workflows).filter((entry) => entry.endsWith('.yml'))) {
    if (file === 'product-host-oci.yml' || file === 'product-mascot-owned-image.yml') continue;
    assert.doesNotMatch(workflow(file), /push: true|docker push/, `unexpected OCI publisher: ${file}`);
  }
});

test('the historical ci-approved Web contract is explicitly superseded by main watch paths', () => {
  const historical = readFileSync(resolve(repo, 'ops/coolify/CI_GATED_RELEASE.md'), 'utf8');
  assert.match(historical, /Historical contract, superseded 2026-12-17/);
  assert.match(historical, /Coolify Git-backed watch paths on `main`/);
  assert.match(historical, /must not be reactivated as a second promoter/);
  assert.match(historical, /docs\/ops\/product-service-delivery\.md/);

  const sourceRoots = readFileSync(resolve(repo, 'tests/service-source-roots.test.mjs'), 'utf8');
  assert.match(sourceRoots, /Git-backed Product Web currently deploys main/);
  assert.doesNotMatch(sourceRoots, /Git-backed production currently deploys ci-approved/);
});

test('negative delivery fixtures fail closed', () => {
  function validate(candidate) {
    const production = candidate.services.map((entry) => entry.production_uuid);
    if (new Set(production).size !== production.length) throw new Error('duplicate production UUID');
    const all = [...production, ...candidate.non_production_resources.map((entry) => entry.uuid)];
    if (new Set(all).size !== all.length) throw new Error('duplicate Coolify UUID');
    for (const entry of candidate.services) {
      if (entry.delivery === 'git' && entry.post_merge_image_workflow) throw new Error('git service has image publisher');
      if (entry.delivery === 'image' && !entry.post_merge_image_workflow) throw new Error('image service lacks publisher');
      if (entry.cutover?.status === 'VERIFIED_PARTIAL' && entry.cutover.authenticated_e2e_verified) {
        throw new Error('partial cutover must not claim authenticated PASS');
      }
      if (entry.consumer_evidence.status !== 'VERIFIED_PUBLIC_RELEASE' &&
        (!entry.consumer_evidence.blocker || !entry.consumer_evidence.owner)) {
        throw new Error('unverified consumer lacks blocker or owner');
      }
    }
    return true;
  }

  const replace = (id, change) => ({
    ...manifest,
    services: manifest.services.map((entry) => (entry.id === id ? { ...entry, ...change } : entry)),
  });

  assert.equal(validate(manifest), true);
  assert.throws(() => validate({ ...manifest, services: [...manifest.services, { ...manifest.services[0], id: 'duplicate' }] }), /duplicate production UUID/);
  assert.throws(() => validate({
    ...manifest,
    non_production_resources: manifest.non_production_resources.map((entry) => (
      entry.id === 'zar-i-szlif-mcp-host-image-rollback' ? { ...entry, uuid: 'xevk2uwgf7lgbnflyvwkaoqp' } : entry
    )),
  }), /duplicate Coolify UUID/);
  assert.throws(() => validate(replace('product-web', { post_merge_image_workflow: '.github/workflows/product-host-oci.yml' })), /git service has image publisher/);
  assert.throws(() => validate(replace('product-mcp-host', { delivery: 'image' })), /image service lacks publisher/);
  assert.throws(() => validate(replace('product-mcp-host', {
    cutover: { ...service('product-mcp-host').cutover, authenticated_e2e_verified: true },
  })), /partial cutover must not claim authenticated PASS/);
  assert.throws(() => validate(replace('product-mascot-worker', {
    consumer_evidence: { ...service('product-mascot-worker').consumer_evidence, blocker: null },
  })), /unverified consumer lacks blocker or owner/);
});
