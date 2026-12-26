import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '..');
const script = resolve(repo, 'scripts/verify-cloudflare-mautic-target.mjs');

function run(config) {
  return spawnSync(process.execPath, [script, config], { encoding: 'utf8' });
}

test('approved Mautic bridge config passes target verification', () => {
  const result = run(resolve(repo, 'app/cloudflare-worker/wrangler.mautic-bridge.jsonc'));
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('wrong Cloudflare targets are rejected', () => {
  for (const config of ['wrangler.jsonc', 'wrangler.panel.jsonc']) {
    const result = run(resolve(repo, 'app/cloudflare-worker', config));
    assert.notEqual(result.status, 0, `${config} should be rejected`);
  }
});
