import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_FIREWALL_WRAPPERS,
  scanDirectFirewallUsages,
  validateManifestParity,
} from './firewall-rule-inventory.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('no production file outside the typed wrappers imports @vercel/firewall or calls checkRateLimit', () => {
  const violations = scanDirectFirewallUsages(REPO_ROOT);
  assert.deepEqual(
    violations,
    [],
    `Direct @vercel/firewall usage found outside ${[...ALLOWED_FIREWALL_WRAPPERS].join(', ')}:\n` +
      violations.map(v => `  ${v.file}:${v.line}  ${v.text}`).join('\n')
  );
});

test('vercel-firewall-rules.json and firewall-rate-limit-manifest.ts stay in exact parity', () => {
  const { webJsonIds, webTsIds, gwJsonIds, gwTsIds, manifest } = validateManifestParity(REPO_ROOT);

  assert.ok(webJsonIds.length > 0, 'kilocode-app must declare at least one firewall rule');
  assert.ok(gwJsonIds.length > 0, 'kilocode-ai-gateway must declare at least one firewall rule');

  assert.equal(new Set(webJsonIds).size, webJsonIds.length, 'duplicate kilocode-app rule IDs');
  assert.equal(new Set(gwJsonIds).size, gwJsonIds.length, 'duplicate kilocode-ai-gateway rule IDs');

  assert.deepEqual([...webJsonIds].sort(), [...webTsIds].sort());
  assert.deepEqual([...gwJsonIds].sort(), [...gwTsIds].sort());

  for (const [projectName, project] of Object.entries(manifest.projects)) {
    for (const rule of project.rules) {
      assert.equal(typeof rule.id, 'string', `${projectName}: rule.id must be string`);
      assert.equal(
        rule.action,
        'rate_limit',
        `${projectName}/${rule.id}: action must be rate_limit`
      );
      assert.equal(
        rule.algo,
        'fixed_window',
        `${projectName}/${rule.id}: algo must be fixed_window`
      );
      assert.ok(
        Array.isArray(rule.keys) && rule.keys.includes('header:x-vercel-rate-limit-key'),
        `${projectName}/${rule.id}: keys must include header:x-vercel-rate-limit-key`
      );
      assert.ok(
        Number.isInteger(rule.limit) && rule.limit > 0,
        `${projectName}/${rule.id}: limit must be positive integer`
      );
      assert.ok(
        Number.isInteger(rule.window) && rule.window > 0,
        `${projectName}/${rule.id}: window must be positive integer`
      );
      assert.ok(
        Number.isInteger(rule.minLimit) && rule.minLimit > 0 && rule.minLimit <= rule.limit,
        `${projectName}/${rule.id}: minLimit must be in (0, limit]`
      );
      assert.ok(
        Number.isInteger(rule.maxWindow) && rule.maxWindow >= rule.window,
        `${projectName}/${rule.id}: maxWindow must be >= window`
      );
    }
  }
});
