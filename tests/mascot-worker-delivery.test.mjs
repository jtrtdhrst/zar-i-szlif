import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '..');
const read = (path) => readFileSync(resolve(repo, path), 'utf8');
const readJson = (path) => JSON.parse(read(path));

const BUNDLE = 'ops/coolify/product-mascot-worker-watch-paths.json';
const CONTEXT = 'ops/mascot-worker';
const watch = readJson(BUNDLE);
const delivery = readJson('ops/coolify/product-service-delivery.json');
const buildRoots = readJson('ops/service-build-roots.json');
const service = delivery.services.find((entry) => entry.id === 'product-mascot-worker');

const ROLLBACK_STATES = new Set(['AVAILABLE', 'UNAVAILABLE', 'MISSING', 'STALE']);
const isRevision = (value) => /^[0-9a-f]{40}$/.test(value ?? '');
const isDigest = (value) => /^sha256:[0-9a-f]{64}$/.test(value ?? '');

// Fail-closed rollback contract. Native availability is authoritative:
// docker_images_to_keep is a cleanup limit, and a preserved archive is a
// checkpoint, never a rollback. A rollback exists only when the previous
// revision is natively available with the exact digest bound to it.
function validateRollbackEvidence(evidence) {
  const previous = evidence.previous_revision ?? {};
  const current = evidence.current_revision ?? {};
  const native = evidence.native_availability ?? {};
  const recorded = evidence.recorded_rollback_image ?? {};
  const archive = evidence.recoverable_archive ?? {};

  if (!isRevision(previous.revision)) throw new Error('previous revision is not exact');
  if (!isRevision(current.revision)) throw new Error('current revision is not exact');
  if (previous.revision === current.revision) throw new Error('current revision is not the previous revision');
  if (!isDigest(current.image_digest)) throw new Error('current image identity is not an immutable digest');
  if (!Number.isInteger(native.docker_images_to_keep) || native.docker_images_to_keep < 1) {
    throw new Error('native retention limit is missing');
  }
  if (!Array.isArray(native.rollback_images)) throw new Error('native rollback images are missing');
  for (const image of native.rollback_images) {
    if (!isRevision(image.tag) || !isDigest(image.image_digest)) throw new Error('native rollback image is not exact');
  }
  const currentImage = native.rollback_images.find((image) => image.tag === current.revision);
  if (currentImage && currentImage.image_digest !== current.image_digest) {
    throw new Error('current tag resolves to another image');
  }
  const currentOnly =
    native.rollback_images.length > 0 && native.rollback_images.every((image) => image.tag === current.revision);

  if (archive.restores_previous !== false) throw new Error('a preserved archive is not a rollback');
  if (archive.revision === current.revision && archive.image_digest !== current.image_digest) {
    throw new Error('archive identity does not match its revision');
  }

  if (!ROLLBACK_STATES.has(evidence.status)) throw new Error('unsupported rollback state');

  if (evidence.status === 'AVAILABLE') {
    if (currentOnly) throw new Error('current-only native evidence is not a rollback');
    const previousImage = native.rollback_images.find((image) => image.tag === previous.revision);
    if (!previousImage) throw new Error('previous revision is not natively available');
    if (!isDigest(recorded.digest)) throw new Error('available rollback requires the exact image digest');
    if (recorded.digest !== previousImage.image_digest) throw new Error('stale rollback digest does not match native availability');
    if (recorded.digest === current.image_digest) throw new Error('current image is not the previous image');
    if (recorded.bound_revision !== previous.revision) throw new Error('rollback image is not bound to the previous revision');
  } else {
    if (currentOnly && evidence.status !== 'UNAVAILABLE') {
      throw new Error('current-only native evidence must be recorded as UNAVAILABLE');
    }
    if (native.rollback_images.some((image) => image.tag === previous.revision)) {
      throw new Error('a natively available previous image must not be recorded as unavailable');
    }
    if (!evidence.missing_artifact?.owner) throw new Error('unavailable rollback must name its owner');
  }
  return true;
}

// Faithful port of the installed native Coolify matcher
// (Application::globToRegex / Application::matchPaths): '*' matches anything
// except '/', '**' matches any number of directories (consuming an optional
// following '/'), '?' matches one non-'/' character, character classes are
// supported, patterns are anchored, and '!' excludes with last-match-wins
// ordering.
function globToRegex(pattern) {
  let regex = '';
  let inGroup = false;
  const chars = [...pattern];
  for (let index = 0; index < chars.length; index += 1) {
    const character = chars[index];
    if (character === '*') {
      if (chars[index + 1] === '*') {
        regex += '.*';
        index += 1;
        if (chars[index + 1] === '/') index += 1;
      } else {
        regex += '[^/]*';
      }
    } else if (character === '?') {
      regex += '[^/]';
    } else if (character === '[') {
      if (!inGroup && !pattern.includes(']', index + 1)) {
        regex += '\\[';
      } else {
        inGroup = true;
        regex += '[';
        if (chars[index + 1] === '!' || chars[index + 1] === '^') {
          regex += '^';
          index += 1;
        }
      }
    } else if (character === ']') {
      if (inGroup) {
        inGroup = false;
        regex += ']';
      } else {
        regex += '\\]';
      }
    } else if ('.()+{}$^|#\\'.includes(character)) {
      regex += `\\${character}`;
    } else {
      regex += character;
    }
  }
  return new RegExp(`^${regex}$`);
}

const globMatch = (pattern, path) => globToRegex(pattern).test(path);

function matchPaths(files, patterns) {
  return files.filter((file) => {
    let shouldInclude = null;
    for (const raw of patterns) {
      const pattern = raw.trim();
      if (!pattern) continue;
      const exclusion = pattern.startsWith('!');
      if (globMatch(exclusion ? pattern.slice(1) : pattern, file)) shouldInclude = !exclusion;
    }
    if (shouldInclude === null) {
      return !patterns.some((entry) => !entry.trim().startsWith('!'));
    }
    return shouldInclude;
  });
}

const deploys = (files) => matchPaths(files, watch.watch_paths).length > 0;

// git diff --name-status -z: a rename/copy lists BOTH paths, so a move in or
// out of the watched set is still selected by its old or new path.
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

test('Mascot Worker watch contract targets the declared Git application on main', () => {
  assert.equal(watch.schema_version, 1);
  assert.equal(watch.application_uuid, 'e8rnh91jkim7cladg7lqdmfu');
  assert.equal(watch.repository, 'jtrtdhrst/zar-i-szlif');
  assert.equal(watch.branch, 'main');
  assert.equal(watch.role, 'native-git-main-watch-candidate');
  assert.equal(watch.observed_build.base_directory, '/ops/mascot-worker');
  assert.equal(watch.observed_build.dockerfile_location, '/Dockerfile');
  assert.equal(watch.observed_build.context, CONTEXT);
  assert.match(watch.observed_build.note, /Owner-declared/);
  assert.match(watch.observed_build.note, /does not prove the application/);

  assert.equal(new Set(watch.watch_paths).size, watch.watch_paths.length, 'watch paths must be unique');
  assert.ok(watch.watch_paths.every((entry) => !entry.startsWith('!')), 'negations are not modeled');
  for (const entry of watch.watch_paths) {
    assert.ok(existsSync(resolve(repo, entry)), `watched exact file is missing: ${entry}`);
  }

  assert.equal(service.delivery, 'git');
  assert.equal(service.production_uuid, watch.application_uuid);
  assert.equal(service.watch_manifest, BUNDLE);
  assert.equal(service.post_merge_image_workflow, null);
  assert.equal(delivery.non_production_resources.some((entry) => entry.uuid === watch.application_uuid), false);

  const buildRoot = buildRoots.resources.find((entry) => entry.uuid === watch.application_uuid);
  assert.equal(buildRoot.source_root, watch.observed_build.context);
  assert.equal(buildRoot.build_dockerfile, `${CONTEXT}/Dockerfile`);

  // The retained OCI artifacts stay available for explicit dispatch, but the
  // operator audit found no active or rollback consumer, so main pushes must
  // not publish automatically.
  assert.equal(service.artifact_workflow, '.github/workflows/product-mascot-owned-image.yml');
  assert.equal(service.artifact_workflow_automatic, false);
  assert.match(service.artifact_workflow_role, /dispatch-only/);
  assert.match(service.rollback, /No verified rollback image/);
  assert.equal(service.rollback_evidence.status, 'UNAVAILABLE');
  assert.ok(existsSync(resolve(repo, service.artifact_workflow)));

  // The operator read the applied value back on 2026-12-20; the prior broad
  // value is preserved for rollback. Coding agents cannot read Coolify, so
  // this stays operator evidence, never an independent verification.
  const applied = service.watch_application;
  assert.equal(applied.status, 'APPLIED_OPERATOR_READBACK');
  assert.equal(applied.readback_at, '2026-12-20');
  assert.equal(applied.auto_deploy, true);
  assert.deepEqual(applied.applied_watch_paths, watch.watch_paths);
  assert.deepEqual(applied.rollback_watch_paths, [`${CONTEXT}/**`]);
  assert.notDeepEqual(applied.rollback_watch_paths, applied.applied_watch_paths);
  assert.equal(applied.owner, 'COO');
  assert.match(applied.current_evidence, /2026-12-20/);
  assert.match(applied.current_evidence, /Auto Deploy on/);
  assert.match(applied.current_evidence, /Operator evidence only/);
  assert.match(applied.current_evidence, /no Coolify readback credential/);
  assert.match(applied.requirement, /rollback history/);
});

test('watch paths are exactly the Dockerfile build inputs', () => {
  const dockerfile = read(`${CONTEXT}/Dockerfile`);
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
      const full = resolve(repo, CONTEXT, source);
      assert.ok(existsSync(full), `COPY source is missing: ${source}`);
      assert.ok(statSync(full).isFile(), `unexpected directory source: ${source}`);
      inputs.push(`${CONTEXT}/${source}`);
    }
  }

  assert.deepEqual(watch.watch_paths, [`${CONTEXT}/Dockerfile`, ...inputs]);

  // The entrypoint named by CMD and the same-context module it imports are
  // both shipped by name, so both must be watched.
  const cmd = JSON.parse(dockerfile.match(/^CMD (.+)$/m)[1]);
  assert.equal(cmd[0], 'node');
  assert.ok(watch.watch_paths.includes(`${CONTEXT}/${cmd[1]}`), `CMD target is not watched: ${cmd[1]}`);
  const entrypoint = read(`${CONTEXT}/mascot-factory-service.mjs`);
  for (const [, imported] of entrypoint.matchAll(/from '(\.\/[^']+)'/g)) {
    assert.ok(watch.watch_paths.includes(`${CONTEXT}/${imported.slice(2)}`), `local import is not watched: ${imported}`);
  }

  // Docker reads .dockerignore from the build-context root. This context has
  // none today; if one is added it is a build input and must be watched. The
  // repository-root .dockerignore is not read for a subdirectory context.
  assert.equal(
    existsSync(resolve(repo, CONTEXT, '.dockerignore')),
    false,
    'a context .dockerignore is a build input: add it to the watch manifest and this test',
  );
  assert.equal(watch.watch_paths.includes('.dockerignore'), false);
});

test('native matcher semantics: the old broad pattern matched docs, the exact entries do not', () => {
  // The defect this contract fixes: '**' crosses directories, so
  // ops/mascot-worker/** selected ops/mascot-worker/README.md.
  assert.equal(globMatch(`${CONTEXT}/**`, `${CONTEXT}/README.md`), true);
  assert.equal(globMatch(`${CONTEXT}/**`, `${CONTEXT}/nested/file.mjs`), true);
  // '*' does not cross '/'.
  assert.equal(globMatch(`${CONTEXT}/*`, `${CONTEXT}/README.md`), true);
  assert.equal(globMatch(`${CONTEXT}/*`, `${CONTEXT}/nested/file.mjs`), false);
  // Exact entries are anchored literals: no prefix, suffix or directory match.
  assert.equal(globMatch(`${CONTEXT}/mascot-factory.mjs`, `${CONTEXT}/mascot-factory.mjs`), true);
  assert.equal(globMatch(`${CONTEXT}/mascot-factory.mjs`, `${CONTEXT}/mascot-factory-service.mjs`), false);
  assert.equal(globMatch(`${CONTEXT}/mascot-factory.mjs`, `${CONTEXT}/nested/mascot-factory.mjs`), false);
  assert.equal(globMatch(`${CONTEXT}/mascot-factory.mjs`, `x/${CONTEXT}/mascot-factory.mjs`), false);

  assert.equal(deploys([`${CONTEXT}/README.md`]), false);
  assert.equal(deploys([`${CONTEXT}/mascot-factory.mjs`]), true);
});

test('relevant changes deploy while unrelated repository changes do not', () => {
  for (const path of watch.watch_paths) assert.equal(deploys([path]), true, path);

  for (const path of [
    `${CONTEXT}/README.md`,
    `${CONTEXT}/docs/notes.md`,
    `${CONTEXT}/new-helper.mjs`,
    `${CONTEXT}-other/mascot-factory.mjs`,
    'scripts/mascot-factory.mjs',
    'scripts/mascot-factory-service.mjs',
    'docs/mascot-factory.md',
    'docs/ops/product-service-delivery.md',
    'tests/mascot-factory.test.mjs',
    'tests/mascot-worker-delivery.test.mjs',
    'ops/coolify/product-service-delivery.json',
    'ops/coolify/product-mascot-worker-watch-paths.json',
    'ops/coolify/product-web-watch-paths.json',
    'ops/service-build-roots.json',
    'ops/coolify/Dockerfile',
    '.github/workflows/product-mascot-owned-image.yml',
    '.github/workflows/product-ci.yml',
    'package.json',
    'package-lock.json',
    '.dockerignore',
    'mcp/product-host/src/index.ts',
    'app/web/src/static-app-v2.js',
    'README.md',
    'unclassified/new-input.bin',
  ]) assert.equal(deploys([path]), false, path);
});

test('renames, additions and deletions use both sides of the Git diff', () => {
  assert.equal(deploys(parseNameStatus(`A\0${CONTEXT}/reference-pins.json\0`)), true);
  assert.equal(deploys(parseNameStatus(`D\0${CONTEXT}/mascot-factory.mjs\0`)), true);
  assert.equal(deploys(parseNameStatus(`M\0${CONTEXT}/Dockerfile\0`)), true);

  assert.equal(
    deploys(parseNameStatus(`R100\0${CONTEXT}/mascot-factory.mjs\0${CONTEXT}/runner.mjs\0`)),
    true,
    'rename inside the context must deploy for the removed old side',
  );
  assert.equal(
    deploys(parseNameStatus(`R100\0scripts/mascot-factory.mjs\0${CONTEXT}/mascot-factory.mjs\0`)),
    true,
    'rename into the context must deploy for the added new side',
  );
  assert.equal(
    deploys(parseNameStatus(`R100\0${CONTEXT}/reference-pins.json\0ops/reference-pins.json\0`)),
    true,
    'rename out of the context must deploy for the removed old side',
  );

  assert.equal(
    deploys(parseNameStatus(`R100\0${CONTEXT}/README.md\0docs/mascot-worker-readme.md\0`)),
    false,
    'docs-only rename must not deploy',
  );
  assert.equal(
    deploys(parseNameStatus(`R100\0${CONTEXT}/README.md\0${CONTEXT}/README-v2.md\0`)),
    false,
    'docs rename inside the context must not deploy',
  );
  assert.equal(deploys(parseNameStatus(`D\0${CONTEXT}/README.md\0`)), false);
  assert.equal(deploys(parseNameStatus(`A\0${CONTEXT}/notes.txt\0`)), false);
  assert.equal(deploys(parseNameStatus('')), false, 'no changed paths must not deploy');

  assert.deepEqual(
    parseNameStatus(`R100\0${CONTEXT}/mascot-factory.mjs\0${CONTEXT}/runner.mjs\0`),
    [`${CONTEXT}/mascot-factory.mjs`, `${CONTEXT}/runner.mjs`],
  );
});

test('rollback evidence distinguishes revision, image identity, native availability and archive', () => {
  const evidence = service.rollback_evidence;
  assert.equal(validateRollbackEvidence(evidence), true);
  assert.equal(evidence.status, 'UNAVAILABLE');
  assert.equal(evidence.authority, 'COO');
  assert.notEqual(evidence.previous_revision.revision, evidence.current_revision.revision);
  assert.equal(evidence.previous_revision.image_digest, null, 'the previous image digest was never recorded');
  assert.equal(evidence.current_revision.image_digest, 'sha256:4d1b747968a29dd9082afeafae2bd6b31e4725bf52d3cd60c7d8aaa4fdf92949');
  assert.deepEqual(
    evidence.native_availability.rollback_images.map((image) => image.tag),
    [evidence.current_revision.revision],
  );
  assert.equal(evidence.native_availability.status, 'CURRENT_ONLY');
  assert.equal(evidence.native_availability.docker_images_to_keep, 2);
  assert.equal(evidence.recorded_rollback_image.native_available, false);
  assert.equal(evidence.recorded_rollback_image.bound_revision, null);
  assert.equal(evidence.recoverable_archive.restores_previous, false);
  assert.equal(evidence.recoverable_archive.revision, evidence.current_revision.revision);
  assert.notEqual(evidence.recoverable_archive.image_digest, evidence.recorded_rollback_image.digest);
  assert.equal(evidence.missing_artifact.owner, 'COO');
});

test('rollback retention and failure cases fail closed', () => {
  const fixture = (change) => {
    const state = structuredClone(service.rollback_evidence);
    change(state);
    return state;
  };
  const previousImage = (state) => ({
    tag: state.previous_revision.revision,
    image_digest: `sha256:${'a'.repeat(64)}`,
  });
  const withPreviousImage = (state) => {
    const image = previousImage(state);
    state.status = 'AVAILABLE';
    state.native_availability.rollback_images.push(image);
    state.recorded_rollback_image = {
      digest: image.image_digest,
      bound_revision: state.previous_revision.revision,
      native_available: true,
      status: 'AVAILABLE',
    };
  };

  assert.equal(validateRollbackEvidence(fixture(withPreviousImage)), true, 'a retained previous image is a rollback');

  // docker_images_to_keep=2 is a cleanup limit, not a rollback guarantee: the
  // native list, not the setting, decides availability.
  assert.throws(() => validateRollbackEvidence(fixture((state) => { state.status = 'AVAILABLE'; })), /current-only/);
  assert.throws(
    () => validateRollbackEvidence(fixture((state) => {
      state.status = 'AVAILABLE';
      state.native_availability.rollback_images.push(previousImage(state));
      state.recorded_rollback_image.digest = null;
    })),
    /exact image digest/,
  );
  assert.throws(
    () => validateRollbackEvidence(fixture((state) => {
      withPreviousImage(state);
      state.recorded_rollback_image.digest = `sha256:${'b'.repeat(64)}`;
    })),
    /stale rollback digest/,
  );
  assert.throws(
    () => validateRollbackEvidence(fixture((state) => {
      // Tag identity failure: the previous tag resolves to the current image.
      state.status = 'AVAILABLE';
      state.native_availability.rollback_images.push({
        tag: state.previous_revision.revision,
        image_digest: state.current_revision.image_digest,
      });
      state.recorded_rollback_image = {
        digest: state.current_revision.image_digest,
        bound_revision: state.previous_revision.revision,
        native_available: true,
        status: 'AVAILABLE',
      };
    })),
    /current image is not the previous image/,
  );
  assert.throws(
    () => validateRollbackEvidence(fixture((state) => {
      withPreviousImage(state);
      state.recorded_rollback_image.bound_revision = state.current_revision.revision;
    })),
    /bound to the previous revision/,
  );
  assert.throws(
    () => validateRollbackEvidence(fixture((state) => {
      state.previous_revision.revision = state.current_revision.revision;
    })),
    /not the previous revision/,
  );
  assert.throws(
    () => validateRollbackEvidence(fixture((state) => { state.recoverable_archive.restores_previous = true; })),
    /archive is not a rollback/,
  );
  assert.throws(
    () => validateRollbackEvidence(fixture((state) => { state.missing_artifact.owner = ''; })),
    /name its owner/,
  );
  assert.throws(
    () => validateRollbackEvidence(fixture((state) => { state.status = 'STALE'; })),
    /must be recorded as UNAVAILABLE/,
  );
});
