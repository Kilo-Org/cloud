import assert from 'node:assert/strict';
import test from 'node:test';

import { DEPENDENCY_INPUTS } from '../affected-workspaces.mjs';
import { evaluateFilters, loadFilters, matchesFilterPattern } from './match-path-filters.mjs';

test('resources filter matches DEPENDENCY_INPUTS exactly', () => {
  const filters = loadFilters();
  assert.deepEqual(filters.resources, DEPENDENCY_INPUTS);
});

test('mainReused disables every filter cleanly', () => {
  const out = evaluateFilters({
    changedFiles: ['package.json'],
    baseValid: true,
    mainReused: true,
  });
  for (const name of Object.keys(loadFilters())) {
    assert.equal(out[name], 'false', name);
  }
  assert.equal(out.manifests, 'false');
});

test('invalid base fails closed by enabling every filter and full web tests', () => {
  const out = evaluateFilters({ changedFiles: [], baseValid: false, eventName: 'pull_request' });
  for (const name of Object.keys(loadFilters())) {
    assert.equal(out[name], 'true', name);
  }
  assert.equal(out.manifests, 'true');
  assert.equal(out.web_test_mode, 'full');
  assert.equal(out.web_test_shards, '[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16]');
});

test('docs-only PR matches zero filters', () => {
  const out = evaluateFilters({
    changedFiles: ['docs/plans/microdollar-usage-v2.md'],
    baseValid: true,
    eventName: 'pull_request',
  });
  for (const name of Object.keys(loadFilters())) {
    assert.equal(out[name], 'false', name);
  }
  assert.equal(out.manifests, 'false');
});

test('PR web source change selects related web test mode while merge_group selects full 16 shards', () => {
  const prOut = evaluateFilters({
    changedFiles: ['apps/web/src/routers/user-router.ts'],
    baseValid: true,
    eventName: 'pull_request',
  });
  assert.equal(prOut.kilocode_backend, 'true');
  assert.equal(prOut.test_scripts, 'false');
  assert.equal(prOut.web_test_mode, 'related');
  assert.equal(prOut.web_test_shards, '[1]');
  assert.deepEqual(JSON.parse(prOut.web_test_files), ['apps/web/src/routers/user-router.ts']);

  const mgOut = evaluateFilters({
    changedFiles: ['apps/web/src/routers/user-router.ts'],
    baseValid: true,
    eventName: 'merge_group',
  });
  assert.equal(mgOut.web_test_mode, 'full');
  assert.equal(mgOut.web_test_shards, '[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16]');

  const dbOut = evaluateFilters({
    changedFiles: ['packages/db/src/schema.ts', 'apps/web/src/routers/user-router.ts'],
    baseValid: true,
    eventName: 'pull_request',
  });
  assert.equal(dbOut.web_test_mode, 'full');
});

test('browser ACL and firewall rule filters match their inputs and not docs', () => {
  const cases = [
    [
      'browser_acl',
      [
        'packages/db/src/migrations/0001.sql',
        'services/sts/sql/browser-acl/check-browser-acl.sh',
        '.github/workflows/ci.yml',
      ],
      ['apps/web/src/page.tsx', 'docs/notes.md'],
    ],
    [
      'vercel_firewall_rules',
      [
        'packages/web-shared/src/lib/vercel-firewall-rules.json',
        'scripts/vercel-firewall-rules.mjs',
        '.github/workflows/check-vercel-firewall-rules.yml',
        '.github/workflows/ci.yml',
      ],
      ['apps/web/src/page.tsx', 'docs/notes.md'],
    ],
  ];
  for (const [name, hits, misses] of cases) {
    assert.equal(
      evaluateFilters({ changedFiles: hits, baseValid: true, eventName: 'merge_group' })[name],
      'true',
      name
    );
    for (const miss of misses) {
      assert.equal(
        evaluateFilters({
          changedFiles: [miss],
          baseValid: true,
          eventName: 'merge_group',
        })[name],
        'false',
        `${name}: ${miss}`
      );
    }
  }
});

test('matchesFilterPattern handles root, nested **, dot-segments, and non-ASCII paths', () => {
  assert.equal(matchesFilterPattern('package.json', '**/package.json'), true);
  assert.equal(matchesFilterPattern('apps/web/package.json', '**/package.json'), true);
  assert.equal(
    matchesFilterPattern('services/uts/wrangler.jsonc', 'services/**/wrangler*.json*'),
    true
  );
  assert.equal(
    matchesFilterPattern('apps/web/src/app/api/foo/route.ts', 'apps/web/src/app/**/route.ts'),
    true
  );
  assert.equal(
    matchesFilterPattern('apps/web/src/app/.well-known/webauthn/route.ts', 'apps/web/src/**'),
    true
  );
  assert.equal(
    matchesFilterPattern(
      'apps/web/src/app/.well-known/webauthn/route.ts',
      'apps/web/src/app/**/route.ts'
    ),
    true
  );
  assert.equal(
    matchesFilterPattern('services/session-ingest/.dev.vars.example', 'services/session-ingest/**'),
    true
  );
  assert.equal(matchesFilterPattern('apps/web/src/app/café/page.tsx', 'apps/web/src/**'), true);
});

test('PR touching both web source and another workspace falls back to full 16-shard web-test', () => {
  const mixed = evaluateFilters({
    changedFiles: [
      'apps/web/src/lib/utils.ts',
      'services/cloud-agent-next/src/shared/preview-port.ts',
    ],
    baseValid: true,
    eventName: 'pull_request',
  });
  assert.equal(mixed.kilocode_backend, 'true');
  assert.equal(mixed.web_test_mode, 'full');
  assert.equal(mixed.web_test_shards, '[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16]');

  const withDocs = evaluateFilters({
    changedFiles: ['apps/web/src/lib/utils.ts', 'docs/notes.md'],
    baseValid: true,
    eventName: 'pull_request',
  });
  assert.equal(withDocs.web_test_mode, 'related');
});
