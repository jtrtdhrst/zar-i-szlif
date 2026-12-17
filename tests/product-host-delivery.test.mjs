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
const candidate = delivery.non_production_resources.find((entry) => entry.id === 'zar-i-szlif-mcp-host');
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

test('MCP Host watch contract targets only the native Git candidate on main', () => {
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

  // The candidate is not production until the COO cutover receipt exists.
  assert.equal(service.intended_delivery, 'git');
  assert.equal(service.intended_production_uuid, watch.application_uuid);
  assert.equal(service.intended_watch_manifest, 'ops/coolify/product-mcp-host-watch-paths.json');
  assert.equal(candidate.uuid, watch.application_uuid);
  assert.equal(candidate.watch_manifest, service.intended_watch_manifest);
  assert.equal(service.delivery, 'image');
  assert.equal(service.production_uuid, 'z4ikllc2j5zvhjr2tyloovmg');
  assert.notEqual(service.production_uuid, watch.application_uuid);
  assert.equal(service.cutover.status, 'NOT_PERFORMED');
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
// COO-verified receipt may rewrite the declared production path.
const CUTOVER_STATES = new Set(['NOT_PERFORMED', 'FAILED', 'UNAUTHORIZED', 'VERIFIED']);

function validateDelivery(state) {
  const services = state.services ?? [];
  const nonProduction = state.non_production_resources ?? [];
  const all = [...services.map((entry) => entry.production_uuid), ...nonProduction.map((entry) => entry.uuid)];
  if (new Set(all).size !== all.length) throw new Error('duplicate Coolify UUID');

  for (const entry of services) {
    if (!entry.intended_delivery) continue;
    const intended = nonProduction.find((resource) => resource.uuid === entry.intended_production_uuid);
    const cutover = entry.cutover;
    if (!cutover || !CUTOVER_STATES.has(cutover.status)) throw new Error(`${entry.id}: missing cutover state`);

    if (entry.delivery === 'image') {
      if (entry.production_uuid === entry.intended_production_uuid) {
        throw new Error(`${entry.id}: image delivery must not use the Git candidate`);
      }
      if (!intended) throw new Error(`${entry.id}: intended UUID is not a declared candidate`);
      if (intended.watch_manifest !== entry.intended_watch_manifest) {
        throw new Error(`${entry.id}: candidate watch manifest mismatch`);
      }
      if (cutover.status === 'VERIFIED') throw new Error(`${entry.id}: verified cutover must switch delivery to git`);
      if (cutover.main_sha || cutover.deployed_sha) {
        throw new Error(`${entry.id}: unverified cutover must not record deployment SHAs`);
      }
    } else if (entry.delivery === 'git') {
      if (intended) throw new Error(`${entry.id}: cut-over candidate must not remain non-production`);
      if (cutover.status !== 'VERIFIED') throw new Error(`${entry.id}: git delivery requires a verified cutover`);
      if (entry.production_uuid !== entry.intended_production_uuid) {
        throw new Error(`${entry.id}: git delivery must bind the verified candidate`);
      }
      if (entry.watch_manifest !== entry.intended_watch_manifest) {
        throw new Error(`${entry.id}: git delivery watch manifest mismatch`);
      }
      if (cutover.authority !== 'COO') throw new Error(`${entry.id}: cutover requires COO authority`);
      if (!/^[0-9a-f]{40}$/.test(cutover.main_sha ?? '') || cutover.main_sha !== cutover.deployed_sha) {
        throw new Error(`${entry.id}: deployed SHA must equal exact main SHA`);
      }
      if (cutover.consumer_readback_verified !== true) throw new Error(`${entry.id}: cutover requires consumer readback`);
      if (cutover.authenticated_e2e_verified !== true) throw new Error(`${entry.id}: cutover requires authenticated E2E`);
      if (!cutover.rollback_identity) throw new Error(`${entry.id}: cutover requires rollback identity`);
    } else {
      throw new Error(`${entry.id}: unsupported delivery`);
    }
  }
  return true;
}

test('current MCP Host state stays on the image path until an authorized cutover', () => {
  assert.equal(validateDelivery(delivery), true);
  assert.equal(service.cutover.authority, 'COO');
  assert.equal(service.cutover.application_uuid, watch.application_uuid);
  assert.equal(service.cutover.consumer_readback_verified, false);
  assert.equal(service.cutover.authenticated_e2e_verified, false);
  assert.ok(service.cutover.required_before_cutover.length >= 5);
  assert.match(service.cutover.failure_policy, /leaves z4ikllc2j5zvhjr2tyloovmg serving its previous image/);
});

test('failed, partial or unauthorized cutover claims fail closed', () => {
  const clone = () => structuredClone(delivery);
  const verifiedReceipt = {
    status: 'VERIFIED',
    authority: 'COO',
    application_uuid: watch.application_uuid,
    main_sha: 'a'.repeat(40),
    deployed_sha: 'a'.repeat(40),
    consumer_readback_verified: true,
    authenticated_e2e_verified: true,
    rollback_identity: 'previous image digest and previous Git deployment',
  };
  const cutoverTo = (mutate) => {
    const state = clone();
    const entry = state.services.find((item) => item.id === 'product-mcp-host');
    Object.assign(entry, {
      delivery: 'git',
      production_uuid: entry.intended_production_uuid,
      watch_manifest: entry.intended_watch_manifest,
      cutover: { ...verifiedReceipt },
    });
    // A cut-over resource has exactly one role: the candidate entry moves
    // from non-production to production, it is never both.
    state.non_production_resources = state.non_production_resources.filter(
      (item) => item.uuid !== entry.intended_production_uuid,
    );
    mutate?.(state, entry);
    return state;
  };

  assert.equal(validateDelivery(cutoverTo()), true, 'complete COO receipt is accepted');
  assert.throws(() => validateDelivery(cutoverTo((state, entry) => { entry.cutover.authority = 'Engineer'; })), /COO authority/);
  assert.throws(() => validateDelivery(cutoverTo((state, entry) => { entry.cutover.deployed_sha = 'b'.repeat(40); })), /exact main SHA/);
  assert.throws(() => validateDelivery(cutoverTo((state, entry) => { entry.cutover.rollback_identity = ''; })), /rollback identity/);
  assert.throws(() => validateDelivery(cutoverTo((state, entry) => { entry.cutover.consumer_readback_verified = false; })), /consumer readback/);
  assert.throws(() => validateDelivery(cutoverTo((state, entry) => { entry.cutover.authenticated_e2e_verified = false; })), /authenticated E2E/);
  assert.throws(() => validateDelivery(cutoverTo((state, entry) => { entry.watch_manifest = 'ops/coolify/product-web-watch-paths.json'; })), /watch manifest mismatch/);
  assert.throws(() => validateDelivery(cutoverTo((state, entry) => { entry.production_uuid = 'aaaaaaaaaaaaaaaaaaaaaaaa'; })), /bind the verified candidate/);

  // Pre-cutover: a swapped candidate UUID or watch manifest is rejected.
  const swapped = clone();
  swapped.non_production_resources.find((item) => item.id === 'zar-i-szlif-mcp-host').uuid = 'k0vwdsjazxguvgmh4qixjgxn';
  assert.throws(() => validateDelivery(swapped), /duplicate Coolify UUID/);
  const wrongWatch = clone();
  wrongWatch.non_production_resources.find((item) => item.id === 'zar-i-szlif-mcp-host').watch_manifest = 'ops/coolify/product-web-watch-paths.json';
  assert.throws(() => validateDelivery(wrongWatch), /candidate watch manifest mismatch/);

  // Partial state: production UUID moved but delivery/cutover not recorded.
  const partial = clone();
  const partialEntry = partial.services.find((item) => item.id === 'product-mcp-host');
  partialEntry.production_uuid = partialEntry.intended_production_uuid;
  partial.non_production_resources = partial.non_production_resources.filter(
    (item) => item.uuid !== partialEntry.intended_production_uuid,
  );
  assert.throws(() => validateDelivery(partial), /must not use the Git candidate/);

  // A verified receipt while delivery still claims the image path is inconsistent.
  const stale = clone();
  stale.services.find((item) => item.id === 'product-mcp-host').cutover = { ...verifiedReceipt };
  assert.throws(() => validateDelivery(stale), /switch delivery to git/);

  // A failed cutover may be recorded, but must not move production or SHAs.
  const failed = clone();
  const failedEntry = failed.services.find((item) => item.id === 'product-mcp-host');
  failedEntry.cutover = { ...failedEntry.cutover, status: 'FAILED' };
  assert.equal(validateDelivery(failed), true);
  failedEntry.cutover.main_sha = 'a'.repeat(40);
  assert.throws(() => validateDelivery(failed), /must not record deployment SHAs/);
});

test('redundant OCI publisher is retained until the Git cutover and readback are verified', () => {
  const retirement = service.redundant_oci_publisher;
  assert.equal(retirement.workflow, ociWorkflowPath);
  assert.equal(retirement.status, 'RETAINED');
  assert.equal(retirement.owner, 'COO');
  assert.ok(retirement.retire_only_after.length >= 3);

  if (service.cutover.status !== 'VERIFIED') {
    assert.ok(existsSync(resolve(repo, ociWorkflowPath)), 'do not remove a possible rollback source');
    const workflow = read(ociWorkflowPath);
    assert.match(workflow, /^  push:\n    branches: \[main\]/m);
    assert.match(workflow, /DIGEST: \$\{\{ steps\.image\.outputs\.digest \}\}/);
    assert.match(workflow, /\[\[ "\$DIGEST" =~ \^sha256:\[0-9a-f\]\{64\}\$ \]\]/);
  }
});
