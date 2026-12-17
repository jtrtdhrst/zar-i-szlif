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
  assert.equal(service('product-mcp-host').production_uuid, 'z4ikllc2j5zvhjr2tyloovmg');
  assert.equal(manifest.non_production_resources.find((entry) => entry.id === 'zar-i-szlif-mcp-host').uuid, 'xevk2uwgf7lgbnflyvwkaoqp');
  assert.equal(manifest.non_production_resources.find((entry) => entry.id === 'zar-i-szlif-image-canary').uuid, 'cs847jiwtuq5rlm8ntjeohgf');
});

test('each service has one declared production resource and no second delivery path', () => {
  assert.deepEqual(
    manifest.services.map((entry) => [entry.id, entry.delivery]),
    [
      ['product-web', 'git'],
      ['product-mascot-worker', 'git'],
      ['product-mcp-host', 'image'],
    ],
  );

  const imageServices = manifest.services.filter((entry) => entry.delivery === 'image');
  assert.equal(imageServices.length, 1);
  assert.equal(imageServices[0].id, 'product-mcp-host');

  for (const entry of manifest.services) {
    if (entry.delivery === 'git') {
      assert.equal(entry.post_merge_image_workflow, null, `${entry.id} must not declare an image delivery path`);
    } else {
      assert.ok(entry.post_merge_image_workflow, `${entry.id} must name its image publisher`);
    }
  }

  const web = service('product-web');
  assert.ok(existsSync(resolve(repo, web.watch_manifest)), web.watch_manifest);
  const watch = JSON.parse(readFileSync(resolve(repo, web.watch_manifest), 'utf8'));
  assert.equal(watch.application_uuid, web.production_uuid);
  assert.equal(watch.branch, manifest.source_branch);
});

test('consumer evidence is separated from owner-declared topology', () => {
  const web = service('product-web');
  assert.equal(web.consumer_evidence.status, 'VERIFIED_PUBLIC_RELEASE');
  assert.equal(web.consumer_evidence.uuid_status, 'OWNER_DECLARED');
  assert.match(web.consumer_evidence.readback, /^https:\/\/panel\.zariszlif\.pl\/__release\.json$/);

  for (const id of ['product-mascot-worker', 'product-mcp-host']) {
    const evidence = service(id).consumer_evidence;
    assert.equal(evidence.status, 'UNVERIFIED', id);
    assert.equal(evidence.uuid_status, 'OWNER_DECLARED', id);
    assert.ok(evidence.blocker.length > 30, `${id} must record the readback blocker`);
    assert.equal(evidence.owner, 'COO', id);
    assert.ok(evidence.rollback_consequence.length > 30, `${id} must record the rollback consequence`);
  }
  for (const entry of manifest.services) {
    if (entry.delivery_status !== 'VERIFIED_PUBLIC_RELEASE') {
      assert.ok(entry.consumer_evidence.blocker, `${entry.id} cannot claim verified delivery without readback`);
    }
  }
});

test('MCP publisher is immutable but is not presented as a production promotion', () => {
  const host = workflow('product-host-oci.yml');
  assert.match(host, /^  push:\n    branches: \[main\]/m);
  assert.match(host, /needs: verify/);
  assert.match(host, /if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/);
  assert.match(host, /docker\/build-push-action@v6/);
  assert.match(host, /push: true/);
  assert.match(host, /zar-i-szlif-product-host:sha-\$\{\{ github\.sha \}\}/);
  assert.match(host, /org\.opencontainers\.image\.revision=\$\{\{ github\.sha \}\}/);
  assert.match(host, /DIGEST: \$\{\{ steps\.image\.outputs\.digest \}\}/);
  assert.match(host, /\[\[ "\$DIGEST" =~ \^sha256:\[0-9a-f\]\{64\}\$ \]\]/);
  assert.doesNotMatch(host, /:latest\b/, 'the publisher must not use a mutable tag');

  const promotion = service('product-mcp-host').production_promotion;
  assert.equal(promotion.status, 'BLOCKED');
  assert.equal(promotion.artifact_only, true);
  assert.equal(promotion.owner, 'COO');
  assert.equal(promotion.publisher, '.github/workflows/product-host-oci.yml');
  assert.ok(promotion.blocker.length > 30);
  assert.ok(promotion.reentry.length > 30);

  for (const file of readdirSync(workflows).filter((entry) => entry.endsWith('.yml'))) {
    const text = workflow(file);
    assert.doesNotMatch(text, /secrets\.COOLIFY|COOLIFY_(?:TOKEN|API|URL)|api\.coolify|\/api\/v1\/deploy/, `unexpected Coolify promotion capability: ${file}`);
  }
});

test('unverified Mascot consumer retains the existing automatic artifact lane', () => {
  const mascot = service('product-mascot-worker');
  assert.equal(mascot.consumer_evidence.status, 'UNVERIFIED');
  assert.equal(mascot.artifact_workflow_automatic, true);
  assert.equal(mascot.artifact_workflow, '.github/workflows/product-mascot-owned-image.yml');

  const source = workflow('product-mascot-owned-image.yml');
  assert.match(source, /^  push:\n    branches: \[main\]/m, 'do not remove an unverified rollback source');
  assert.match(source, /^  workflow_dispatch:$/m);
  assert.match(source, /docker manifest inspect "\$ref"/);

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
    if (candidate.services.filter((entry) => entry.delivery === 'image').length !== 1) {
      throw new Error('expected exactly one image service');
    }
    for (const entry of candidate.services) {
      if (entry.delivery === 'git' && entry.post_merge_image_workflow) throw new Error('git service has image publisher');
      if (entry.delivery === 'image' && !entry.post_merge_image_workflow) throw new Error('image service lacks publisher');
      if (entry.consumer_evidence.status !== 'VERIFIED_PUBLIC_RELEASE' &&
        (!entry.consumer_evidence.blocker || !entry.consumer_evidence.owner)) {
        throw new Error('unverified consumer lacks blocker or owner');
      }
      if (entry.production_promotion?.artifact_only && entry.production_promotion.status !== 'BLOCKED') {
        throw new Error('artifact-only path must be blocked, not claimed as promotion');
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
  assert.throws(() => validate(replace('product-web', { post_merge_image_workflow: '.github/workflows/product-host-oci.yml' })), /git service has image publisher/);
  assert.throws(() => validate(replace('product-mcp-host', { delivery: 'git' })), /expected exactly one image service/);
  assert.throws(() => validate(replace('product-mcp-host', { post_merge_image_workflow: null })), /image service lacks publisher/);
  assert.throws(() => validate(replace('product-mcp-host', {
    consumer_evidence: { ...service('product-mcp-host').consumer_evidence, blocker: null },
  })), /unverified consumer lacks blocker or owner/);
  assert.throws(() => validate(replace('product-mcp-host', {
    production_promotion: { ...service('product-mcp-host').production_promotion, status: 'READY' },
  })), /artifact-only path must be blocked/);
});
