import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_FIREWALL_WRAPPERS,
  MANIFEST_TS_PATH,
  renderTypedManifest,
  scanDirectFirewallUsages,
  scanSourceForDirectFirewallUsage,
  validateManifestParity,
} from './firewall-rule-inventory.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('scanSourceForDirectFirewallUsage catches multiline, dynamic, and re-export bypasses', () => {
  const bypasses = [
    `import {\n  checkRateLimit as rl,\n} from '@vercel/firewall';`,
    `const mod = await import('@vercel/firewall');`,
    `export { checkRateLimit } from "@vercel/firewall";`,
    `const fw = require('@vercel/firewall');`,
  ];
  for (const src of bypasses) {
    assert.ok(
      scanSourceForDirectFirewallUsage('apps/web/src/fake.ts', src).length > 0,
      `expected violation for: ${src}`
    );
  }
  assert.deepEqual(
    scanSourceForDirectFirewallUsage(
      'apps/web/src/ok.ts',
      `// from '@vercel/firewall'\n/* import('@vercel/firewall') */\nconst doc = "do not import '@vercel/firewall' or call checkRateLimit('x')";\nexport const x = doc;`
    ),
    []
  );
});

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

  const checkedInTs = readFileSync(resolve(REPO_ROOT, MANIFEST_TS_PATH), 'utf8');
  assert.equal(
    checkedInTs,
    renderTypedManifest(manifest),
    `${MANIFEST_TS_PATH} is stale; run: node scripts/firewall-rule-inventory.mjs --write`
  );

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

test('generated firewall window maps mirror each rule configured window', () => {
  const { manifest } = validateManifestParity(REPO_ROOT);
  const rendered = renderTypedManifest(manifest);
  for (const [projectName, project] of Object.entries(manifest.projects)) {
    for (const rule of project.rules) {
      assert.ok(
        rendered.includes(`  '${rule.id}': ${rule.window},`),
        `${projectName}/${rule.id}: generated manifest must carry window ${rule.window}`
      );
    }
  }
});

test('both firewall workspaces pin the same @vercel/firewall >= 2.0.0 and lockfile agrees', () => {
  const manifests = ['apps/web/package.json', 'packages/web-shared/package.json'].map(path => {
    const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, path), 'utf8'));
    return { path, version: pkg.dependencies?.['@vercel/firewall'] };
  });

  for (const { path, version } of manifests) {
    assert.equal(typeof version, 'string', `${path} must declare @vercel/firewall`);
    assert.match(version, /^\d+\.\d+\.\d+$/, `${path} must pin an exact @vercel/firewall version`);
    assert.ok(
      Number(version.split('.')[0]) >= 2,
      `${path} must use @vercel/firewall 2.0.0 or newer, got ${version}`
    );
  }

  const version = manifests[0].version;
  assert.equal(manifests[1].version, version, 'both firewall workspaces must pin the same version');

  const lockfile = readFileSync(resolve(REPO_ROOT, 'pnpm-lock.yaml'), 'utf8');
  const importerEntries = [
    ...lockfile.matchAll(
      /^      '@vercel\/firewall':\n        specifier: ([^\n]+)\n        version: ([^\n]+)$/gm
    ),
  ].map(match => ({ specifier: match[1], version: match[2] }));
  assert.equal(importerEntries.length, 2, 'both workspaces must appear in pnpm-lock.yaml');
  for (const entry of importerEntries) {
    assert.equal(entry.specifier, version);
    assert.equal(entry.version, version);
  }

  const resolvedVersions = new Set(
    [...lockfile.matchAll(/^  '@vercel\/firewall@([^':]+)'/gm)].map(match => match[1])
  );
  assert.deepEqual([...resolvedVersions], [version]);
});
