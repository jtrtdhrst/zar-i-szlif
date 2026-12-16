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

test('each service has one declared post-merge delivery mode and no second publisher', () => {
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
      assert.equal(entry.post_merge_image_workflow, null, `${entry.id} must not have an image delivery path`);
    } else {
      assert.ok(entry.post_merge_image_workflow, `${entry.id} must name its image delivery workflow`);
    }
  }

  const web = service('product-web');
  assert.ok(existsSync(resolve(repo, web.watch_manifest)), web.watch_manifest);
  const watch = JSON.parse(readFileSync(resolve(repo, web.watch_manifest), 'utf8'));
  assert.equal(watch.application_uuid, web.production_uuid);
  assert.equal(watch.branch, manifest.source_branch);
});

test('MCP image-backed production has exactly one exact-SHA publisher', () => {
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
  assert.doesNotMatch(host, /:latest\b/, 'production must consume an immutable SHA reference, not a mutable tag');
});

test('Git-backed services have no automatic image publisher on main', () => {
  assert.equal(existsSync(resolve(workflows, 'product-web-owned-image.yml')), false);

  const mascot = workflow('product-mascot-owned-image.yml');
  assert.doesNotMatch(mascot, /^  push:/m, 'Mascot production is Git-backed; the OCI lane must stay manual');
  assert.match(mascot, /^  workflow_dispatch:$/m);
  assert.match(mascot, /github\.event_name == 'workflow_dispatch'/);

  for (const file of readdirSync(workflows).filter((entry) => entry.endsWith('.yml'))) {
    if (file === 'product-host-oci.yml' || file === 'product-mascot-owned-image.yml') continue;
    const text = workflow(file);
    assert.doesNotMatch(text, /push: true|docker push/, `unexpected OCI publisher: ${file}`);
  }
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
});
