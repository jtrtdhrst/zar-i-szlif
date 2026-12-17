import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '..');
const read = (path) => readFileSync(resolve(repo, path), 'utf8');
const readJson = (path) => JSON.parse(read(path));

const watch = readJson('ops/coolify/product-mcp-host-watch-paths.json');
const delivery = readJson('ops/coolify/product-service-delivery.json');
const service = delivery.services.find((entry) => entry.id === 'product-mcp-host');
const imageRollback = delivery.non_production_resources.find((entry) => entry.uuid === 'z4ikllc2j5zvhjr2tyloovmg');
const ociWorkflowPath = '.github/workflows/product-host-oci.yml';

// Same gitignore-style subset as the Product Web watch contract: ordered
// entries, exact files or directory prefix globs, no negation.
function matches(patterns, path) {
  return patterns.reduce((included, entry) => {
    const excluded = entry.startsWith('!');
    const pattern = excluded ? entry.slice(1) : entry;
    const hit = pattern.endsWith('/**')
      ? path.startsWith(pattern.slice(0, -2))
      : path === pattern;
    return hit ? !excluded : included;
  }, false);
}

// git diff --name-status -z: a rename/copy lists BOTH paths, so a move in or
// out of a watched root is still selected by its old or new path.
function parseNameStatus(output) {
  const fields = output.split('\0');
  const changed = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index++];
    if (!status) continue;
    changed.push(fields[index++]);
    if (status.startsWith('R') || status.startsWith('C')) changed.push(fields[index++]);
  }
  return changed.filter(Boolean);
}

const deploys = (paths) => paths.some((path) => matches(watch.watch_paths, path));

test('MCP Host watch contract targets the native Git production application on main', () => {
  assert.equal(watch.schema_version, 1);
  assert.equal(watch.application_uuid, 'xevk2uwgf7lgbnflyvwkaoqp');
  assert.equal(watch.repository, 'jtrtdhrst/zar-i-szlif');
  assert.equal(watch.branch, 'main');
  assert.equal(watch.role, 'native-git-main-push-candidate');
  assert.equal(watch.observed_build.base_directory, '/mcp/product-host');
  assert.equal(watch.observed_build.dockerfile_location, '/Dockerfile');
  assert.equal(watch.observed_build.context, 'mcp/product-host');
  assert.match(watch.observed_build.note, /Owner-declared/);
  assert.match(watch.observed_build.note, /does not prove the application or its consumers/);

  assert.equal(new Set(watch.watch_paths).size, watch.watch_paths.length, 'watch paths must be unique');
  assert.ok(watch.watch_paths.every((entry) => !entry.startsWith('!')), 'negations are not modeled');
  for (const entry of watch.watch_paths) {
    if (entry.endsWith('/**')) continue;
    assert.ok(existsSync(resolve(repo, entry)), `watched exact file is missing: ${entry}`);
  }

  // The Git application is the recorded production delivery after the
  // COO-authorized cutover; the image resource is retained only for rollback.
  assert.equal(service.delivery, 'git');
  assert.equal(service.production_uuid, watch.application_uuid);
  assert.equal(service.watch_manifest, 'ops/coolify/product-mcp-host-watch-paths.json');
  assert.equal(service.post_merge_image_workflow, null);
  assert.equal(delivery.non_production_resources.some((entry) => entry.uuid === watch.application_uuid), false);
  assert.equal(imageRollback.id, 'zar-i-szlif-mcp-host-image-rollback');
  assert.equal(imageRollback.watch_manifest, null);
});

test('watch paths cover every Dockerfile build input and the context ignore file', () => {
  const dockerfile = read('mcp/product-host/Dockerfile');
  const localCopies = [...dockerfile.matchAll(/^COPY\s+(.+)$/gm)]
    .map(([, value]) => value.trim())
    .filter((line) => !line.includes('--from='));
  assert.ok(localCopies.length > 0);

  const inputs = [];
  for (const line of localCopies) {
    const tokens = line.split(/\s+/).filter((token) => !token.startsWith('--'));
    const sources = tokens.slice(0, -1);
    assert.ok(sources.length > 0, `COPY without a source: ${line}`);
    for (const source of sources) {
      assert.ok(!source.startsWith('/') && !source.split('/').includes('..'), `COPY escapes its context: ${source}`);
      const full = resolve(repo, 'mcp/product-host', source);
      assert.ok(existsSync(full), `COPY source is missing: ${source}`);
      inputs.push(statSync(full).isDirectory() ? `${source}/probe.ts` : source);
    }
  }

  for (const input of inputs) {
    assert.equal(
      matches(watch.watch_paths, `mcp/product-host/${input}`),
      true,
      `Dockerfile input is not watched: ${input}`,
    );
  }

  // .dockerignore changes the build context itself, so it is a build input.
  assert.ok(watch.watch_paths.includes('mcp/product-host/.dockerignore'));
  const dockerignore = read('mcp/product-host/.dockerignore');
  assert.match(dockerignore, /^test$/m);
  // test/ is excluded from the image context and tsconfig.test.json is
  // CI-only: changing them does not change the deployed image.
  assert.equal(matches(watch.watch_paths, 'mcp/product-host/test/http.test.ts'), false);
  assert.equal(matches(watch.watch_paths, 'mcp/product-host/tsconfig.test.json'), false);
  // Migrations are applied by the controller, not baked into this image.
  assert.equal(matches(watch.watch_paths, 'mcp/product-host/migrations/001.sql'), false);
});

test('relevant changes deploy while unrelated repository changes do not', () => {
  for (const path of [
    'mcp/product-host/src/index.ts',
    'mcp/product-host/src/http/added-route.ts',
    'mcp/product-host/package.json',
    'mcp/product-host/package-lock.json',
    'mcp/product-host/tsconfig.json',
    'mcp/product-host/Dockerfile',
    'mcp/product-host/.dockerignore',
  ]) assert.equal(matches(watch.watch_paths, path), true, path);

  for (const path of [
    'package.json',
    'package-lock.json',
    'app/web/Dockerfile',
    'app/web/src/static-app-v2.js',
    'registry/kompas/ui/kompas-button.js',
    'ops/coolify/Dockerfile',
    'ops/coolify/product-service-delivery.json',
    'ops/coolify/product-mcp-host-watch-paths.json',
    'ops/mascot-worker/Dockerfile',
    'mcp/posthog.server.mjs',
    'mcp/README.md',
    'mcp/product-host-other/src/index.ts',
    'mcp/product-host/README.md',
    'mcp/product-host/e2e/canary.md',
    'tests/product-host-delivery.test.mjs',
    'docs/ops/product-service-delivery.md',
    '.github/workflows/product-host-oci.yml',
    'unclassified/new-input.bin',
  ]) assert.equal(matches(watch.watch_paths, path), false, path);
});

test('renames, additions and deletions use both sides of the Git diff', () => {
  assert.equal(deploys(parseNameStatus('A\0mcp/product-host/src/added.ts\0')), true);
  assert.equal(deploys(parseNameStatus('D\0mcp/product-host/src/deleted.ts\0')), true);
  assert.equal(
    deploys(parseNameStatus('R100\0mcp/product-host/src/old.ts\0mcp/product-host/src/new.ts\0')),
    true,
    'rename inside the root must deploy',
  );
  assert.equal(
    deploys(parseNameStatus('R100\0mcp/product-host/src/old.ts\0mcp/other/new.ts\0')),
    true,
    'rename out of the root must deploy for the removed path',
  );
  assert.equal(
    deploys(parseNameStatus('R100\0mcp/other/old.ts\0mcp/product-host/src/new.ts\0')),
    true,
    'rename into the root must deploy for the added path',
  );
  assert.equal(
    deploys(parseNameStatus('R100\0mcp/product-host/test/old.test.ts\0mcp/product-host/test/new.test.ts\0')),
    false,
    'test-only rename must not deploy',
  );
  assert.equal(deploys(parseNameStatus('D\0mcp/product-host/test/removed.test.ts\0')), false);
  assert.equal(deploys(parseNameStatus('R100\0mcp/other/old.ts\0mcp/other/new.ts\0')), false);
  assert.equal(deploys(parseNameStatus('')), false, 'no changed paths must not deploy');
  assert.deepEqual(
    parseNameStatus('R100\0mcp/product-host/src/old.ts\0mcp/other/new.ts\0'),
    ['mcp/product-host/src/old.ts', 'mcp/other/new.ts'],
  );
});

// The delivery contract is fail-closed: a cutover is atomic and only a
// COO-authorized receipt may rewrite the declared production path. A receipt
// with open verification gaps is recorded as VERIFIED_PARTIAL, which can never
// claim a live authenticated PASS.
const CUTOVER_STATES = new Set(['NOT_PERFORMED', 'FAILED', 'UNAUTHORIZED', 'VERIFIED', 'VERIFIED_PARTIAL']);

function validateDelivery(state) {
  const services = state.services ?? [];
  const nonProduction = state.non_production_resources ?? [];
  const all = [...services.map((entry) => entry.production_uuid), ...nonProduction.map((entry) => entry.uuid)];
  if (new Set(all).size !== all.length) throw new Error('duplicate Coolify UUID');

  for (const entry of services) {
    const cutover = entry.cutover;
    if (!cutover) continue;
    if (!CUTOVER_STATES.has(cutover.status)) throw new Error(`${entry.id}: missing cutover state`);

    if (entry.delivery === 'git') {
      if (!['VERIFIED', 'VERIFIED_PARTIAL'].includes(cutover.status)) {
        throw new Error(`${entry.id}: git delivery requires a verified cutover`);
      }
      if (entry.production_uuid !== cutover.application_uuid) {
        throw new Error(`${entry.id}: git delivery must bind the verified application`);
      }
      if (!entry.watch_manifest) throw new Error(`${entry.id}: git delivery requires a watch manifest`);
      const watchManifest = JSON.parse(readFileSync(resolve(repo, entry.watch_manifest), 'utf8'));
      if (watchManifest.application_uuid !== entry.production_uuid) {
        throw new Error(`${entry.id}: watch manifest targets another application`);
      }
      if (cutover.authority !== 'COO') throw new Error(`${entry.id}: cutover requires COO authority`);
      if (!/^[0-9a-f]{40}$/.test(cutover.main_sha ?? '') || cutover.main_sha !== cutover.deployed_sha) {
        throw new Error(`${entry.id}: deployed SHA must equal exact main SHA`);
      }
      if (cutover.consumer_readback_verified !== true) throw new Error(`${entry.id}: cutover requires consumer readback`);
      if (!cutover.rollback_identity) throw new Error(`${entry.id}: cutover requires rollback identity`);

      if (cutover.status === 'VERIFIED') {
        if (cutover.authenticated_e2e_verified !== true) throw new Error(`${entry.id}: verified cutover requires authenticated E2E`);
      } else {
        if (cutover.authenticated_e2e_verified !== false) throw new Error(`${entry.id}: partial cutover must not claim authenticated E2E`);
        if (cutover.authenticated_e2e_status !== 'NOT_VERIFIED') throw new Error(`${entry.id}: partial cutover must record NOT_VERIFIED`);
        if ((cutover.authenticated_e2e_detail ?? '').length < 30) throw new Error(`${entry.id}: partial cutover must record why E2E is not verified`);
        if (!Array.isArray(cutover.open_gaps) || cutover.open_gaps.length === 0) throw new Error(`${entry.id}: partial cutover must list open gaps`);
      }
    } else if (entry.delivery === 'image') {
      if (!entry.post_merge_image_workflow) throw new Error(`${entry.id}: image delivery requires a publisher`);
      if (['VERIFIED', 'VERIFIED_PARTIAL'].includes(cutover.status)) {
        throw new Error(`${entry.id}: verified cutover must switch delivery to git`);
      }
      if (cutover.main_sha || cutover.deployed_sha) {
        throw new Error(`${entry.id}: unverified cutover must not record deployment SHAs`);
      }
    } else {
      throw new Error(`${entry.id}: unsupported delivery`);
    }
  }
  return true;
}

test('current MCP Host state records the completed cutover without overstating verified scope', () => {
  assert.equal(validateDelivery(delivery), true);
  assert.equal(service.cutover.status, 'VERIFIED_PARTIAL');
  assert.equal(service.cutover.authority, 'COO');
  assert.equal(service.cutover.application_uuid, watch.application_uuid);
  assert.equal(service.cutover.main_sha, '164c8c67644731ee78578dd973b20add10773d6a');
  assert.equal(service.cutover.deployed_sha, service.cutover.main_sha);
  assert.equal(service.cutover.consumer_readback_verified, true);
  assert.equal(service.cutover.authenticated_e2e_verified, false);
  assert.equal(service.cutover.authenticated_e2e_status, 'NOT_VERIFIED');
  assert.match(service.cutover.authenticated_e2e_detail, /No legitimate Supabase Auth session/);
  assert.ok(service.cutover.open_gaps.length >= 3);
  assert.match(service.cutover.evidence.attested_only, /operator\/COO-attested/);
  assert.match(service.cutover.evidence.attested_only, /returns 404 for both application UUIDs/);
  assert.match(service.cutover.evidence.authorization, /HOLD is superseded only for this migration/);
  assert.match(service.cutover.failure_policy, /restores the saved Caddy route/);
});

test('failed, partial or unauthorized cutover claims fail closed', () => {
  const clone = () => structuredClone(delivery);
  const host = (state) => state.services.find((entry) => entry.id === 'product-mcp-host');

  // A future complete receipt may upgrade the record to VERIFIED.
  const complete = clone();
  Object.assign(host(complete).cutover, {
    status: 'VERIFIED',
    authenticated_e2e_verified: true,
    authenticated_e2e_status: 'VERIFIED',
  });
  assert.equal(validateDelivery(complete), true, 'complete COO receipt is accepted');

  assert.throws(() => validateDelivery((() => { const s = clone(); host(s).cutover.authority = 'Engineer'; return s; })()), /COO authority/);
  assert.throws(() => validateDelivery((() => { const s = clone(); host(s).cutover.deployed_sha = 'b'.repeat(40); return s; })()), /exact main SHA/);
  assert.throws(() => validateDelivery((() => { const s = clone(); host(s).cutover.rollback_identity = ''; return s; })()), /rollback identity/);
  assert.throws(() => validateDelivery((() => { const s = clone(); host(s).cutover.consumer_readback_verified = false; return s; })()), /consumer readback/);
  assert.throws(() => validateDelivery((() => { const s = clone(); host(s).cutover.status = 'VERIFIED'; return s; })()), /authenticated E2E/);
  assert.throws(() => validateDelivery((() => { const s = clone(); host(s).cutover.authenticated_e2e_verified = true; return s; })()), /must not claim authenticated E2E/);
  assert.throws(() => validateDelivery((() => { const s = clone(); host(s).cutover.authenticated_e2e_status = 'PASS'; return s; })()), /must record NOT_VERIFIED/);
  assert.throws(() => validateDelivery((() => { const s = clone(); host(s).cutover.authenticated_e2e_detail = ''; return s; })()), /why E2E is not verified/);
  assert.throws(() => validateDelivery((() => { const s = clone(); host(s).cutover.open_gaps = []; return s; })()), /must list open gaps/);
  assert.throws(() => validateDelivery((() => { const s = clone(); host(s).watch_manifest = 'ops/coolify/product-web-watch-paths.json'; return s; })()), /watch manifest targets another application/);
  assert.throws(() => validateDelivery((() => { const s = clone(); host(s).production_uuid = 'aaaaaaaaaaaaaaaaaaaaaaaa'; return s; })()), /bind the verified application/);

  // One Coolify resource cannot be both production and rollback.
  const doubleRole = clone();
  doubleRole.non_production_resources.find((item) => item.uuid === 'z4ikllc2j5zvhjr2tyloovmg').uuid = watch.application_uuid;
  assert.throws(() => validateDelivery(doubleRole), /duplicate Coolify UUID/);

  // An image-delivery record is still fail-closed: a verified receipt must
  // have switched delivery to git, and an unverified one records no SHA.
  const imagePath = clone();
  const imageEntry = host(imagePath);
  imageEntry.delivery = 'image';
  imageEntry.watch_manifest = null;
  imageEntry.production_uuid = 'z4ikllc2j5zvhjr2tyloovmg';
  imageEntry.post_merge_image_workflow = ociWorkflowPath;
  imagePath.non_production_resources = imagePath.non_production_resources.filter(
    (item) => item.uuid !== 'z4ikllc2j5zvhjr2tyloovmg',
  );
  assert.throws(() => validateDelivery(imagePath), /verified cutover must switch delivery to git/);
  Object.assign(imageEntry.cutover, { status: 'NOT_PERFORMED', main_sha: null, deployed_sha: null });
  assert.equal(validateDelivery(imagePath), true, 'unperformed image cutover is representable');
  imageEntry.post_merge_image_workflow = null;
  assert.throws(() => validateDelivery(imagePath), /image delivery requires a publisher/);
  imageEntry.post_merge_image_workflow = ociWorkflowPath;
  imageEntry.cutover.main_sha = 'a'.repeat(40);
  assert.throws(() => validateDelivery(imagePath), /must not record deployment SHAs/);
});

test('redundant OCI publisher is retained while the image is the rollback consumer', () => {
  const retirement = service.redundant_oci_publisher;
  assert.equal(retirement.workflow, ociWorkflowPath);
  assert.equal(retirement.published_image, 'ghcr.io/jtrtdhrst/zar-i-szlif-product-host');
  assert.equal(retirement.status, 'RETAINED');
  assert.equal(retirement.owner, 'COO');
  assert.ok(retirement.retire_only_after.length >= 3);
  assert.equal(service.cutover.authenticated_e2e_verified, false, 'retention is required while E2E is unverified');
  assert.equal(service.production_promotion, undefined, 'the superseded image promotion path is not a second delivery path');

  assert.ok(existsSync(resolve(repo, ociWorkflowPath)), 'do not remove a possible rollback source');
  const workflow = read(ociWorkflowPath);
  assert.match(workflow, /^  push:\n    branches: \[main\]/m);
  assert.match(workflow, /DIGEST: \$\{\{ steps\.image\.outputs\.digest \}\}/);
  assert.match(workflow, /\[\[ "\$DIGEST" =~ \^sha256:\[0-9a-f\]\{64\}\$ \]\]/);
});
