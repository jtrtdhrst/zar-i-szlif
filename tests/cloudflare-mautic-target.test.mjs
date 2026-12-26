import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';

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

test('approved config preserves the OAUTH_KV binding required by the scheduled drain', () => {
  const config = JSON.parse(readFileSync(resolve(repo, 'app/cloudflare-worker/wrangler.mautic-bridge.jsonc'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1'));
  const kv = Array.isArray(config.kv_namespaces)
    ? config.kv_namespaces.find((entry) => entry?.binding === 'OAUTH_KV')
    : null;
  assert.ok(kv, 'OAUTH_KV binding must be present');
  assert.equal(kv.id, '2a0acb7d28e249a989ca9ca8ffeca24e');
});
