import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import test from 'node:test';

import {
  DEPENDENCY_INPUTS,
  isNeutral,
  relativeReferences,
  workspaceDirs,
} from '../affected-workspaces.mjs';

import {
  CAN_DISJOINT_PREFIXES,
  MAX_RELATED_WEB_FILES,
  WEB_DISJOINT_PREFIXES,
  WEB_JEST_TEST_RE,
  WEB_SOURCE_GUARD_TESTS,
  evaluateFilters,
  loadFilters,
  matchesFilterPattern,
  webTestFromTestOnly,
} from './match-path-filters.mjs';

import { MIGRATION_INPUT_PATTERNS } from './check-uts-migrations-needed.mjs';

test('resources filter matches DEPENDENCY_INPUTS exactly', () => {
  const filters = loadFilters();
  assert.deepEqual(filters.resources, DEPENDENCY_INPUTS);
});

test('explicit full forces every filter even when main was reused', () => {
  const out = evaluateFilters({
    changedFiles: [],
    baseValid: true,
    mainReused: true,
    full: true,
    eventName: 'push',
  });
  for (const name of Object.keys(loadFilters())) {
    assert.equal(out[name], 'true', name);
  }
  assert.equal(out.web_test_mode, 'full');
  assert.equal(
    out.web_test_shards,
    '[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,52,53,54,55,56,57,58,59,60,61,62,63,64,65,66,67,68,69,70,71,72,73,74,75,76,77,78,79,80,81,82,83,84,85,86,87,88,89,90,91,92,93,94,95,96]'
  );
  assert.equal(out.web_test_shard_count, '96');
  assert.equal(JSON.parse(out.uts_postgres_suites).length, 6);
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
  assert.equal(
    out.web_test_shards,
    '[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,52,53,54,55,56,57,58,59,60,61,62,63,64,65,66,67,68,69,70,71,72,73,74,75,76,77,78,79,80,81,82,83,84,85,86,87,88,89,90,91,92,93,94,95,96]'
  );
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

test('web-test from test_only files requires a Jest test under apps/web', () => {
  // A mobile-only change read as data by the Playwright mermaid-host spec
  // selects the web package, but Jest never runs that spec: zero shards.
  assert.equal(
    webTestFromTestOnly({
      test_only_packages: ['cloudflare-latency-ingest', 'web'],
      test_only_files: [
        'apps/web/tests/mobile-mermaid-host/diagram.spec.ts',
        'services/latency-ingest/src/ingest.test.ts',
      ],
    }),
    'false'
  );
  // A real apps/web Jest test file in test_only_files runs web-test.
  assert.equal(
    webTestFromTestOnly({
      test_only_packages: ['web'],
      test_only_files: ['apps/web/src/lib/foo.test.ts'],
    }),
    'true'
  );
  // No apps/web test file listed beside the web package fails closed.
  assert.equal(webTestFromTestOnly({ test_only_packages: ['web'], test_only_files: [] }), 'true');
  // One Jest test beside a Playwright spec still runs web-test.
  assert.equal(
    webTestFromTestOnly({
      test_only_packages: ['web'],
      test_only_files: [
        'apps/web/tests/mobile-mermaid-host/diagram.spec.ts',
        'apps/web/src/lib/foo.test.tsx',
      ],
    }),
    'true'
  );
  // A package other than web never triggers web-test.
  assert.equal(
    webTestFromTestOnly({
      test_only_packages: ['cloudflare-latency-ingest'],
      test_only_files: ['apps/web/src/lib/foo.test.ts'],
    }),
    'false'
  );
  // apps/web/src/scripts tests are ignored by Jest unless listed in testMatch.
  assert.equal(
    webTestFromTestOnly({
      test_only_packages: ['web'],
      test_only_files: ['apps/web/src/scripts/db-script.test.ts'],
    }),
    'false'
  );
  assert.equal(
    webTestFromTestOnly({
      test_only_packages: ['web'],
      test_only_files: ['apps/web/src/scripts/mcp-catalog/catalog.test.ts'],
    }),
    'true'
  );
  assert.equal(
    webTestFromTestOnly({
      test_only_packages: ['web'],
      test_only_files: ['apps/web/src/scripts/ai-attribution/test-admin-attributions.test.ts'],
    }),
    'true'
  );
  assert.equal(
    webTestFromTestOnly({
      test_only_packages: ['web'],
      test_only_files: ['apps/web/src/scripts/managed-indexing/smoke.test.ts'],
    }),
    'true'
  );
  assert.equal(
    webTestFromTestOnly({
      test_only_packages: ['web'],
      test_only_files: ['apps/web/src/scripts/managed-indexing/garbage-collect.test.ts'],
    }),
    'true'
  );
  assert.equal(
    webTestFromTestOnly({
      test_only_packages: ['web'],
      test_only_files: ['apps/web/src/scripts/lib/script-entry-guard.test.ts'],
    }),
    'true'
  );
  assert.equal(
    webTestFromTestOnly({
      test_only_packages: ['web'],
      test_only_files: ['apps/web/src/scripts/d2025-07-15_fix-failed-top-ups.test.ts'],
    }),
    'true'
  );
  assert.equal(
    webTestFromTestOnly({
      test_only_packages: ['web'],
      test_only_files: [
        'apps/web/src/scripts/d2026-12-02_backfill-organization-stripe-trust-metadata.test.ts',
      ],
    }),
    'true'
  );
});

test('scoped PR and merge_group web source changes select related web test mode while push selects full 96 shards', () => {
  for (const eventName of ['pull_request', 'merge_group']) {
    const out = evaluateFilters({
      changedFiles: ['apps/web/src/routers/user-router.ts'],
      baseValid: true,
      eventName,
    });
    assert.equal(out.kilocode_backend, 'true', eventName);
    assert.equal(out.test_scripts, 'false', eventName);
    assert.equal(out.web_test_mode, 'related-sharded', eventName);
    assert.equal(
      out.web_test_shards,
      '[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36]',
      eventName
    );
    assert.equal(out.web_test_shard_count, '36', eventName);
    assert.deepEqual(JSON.parse(out.web_test_files), [
      'apps/web/src/routers/user-router.ts',
      ...WEB_SOURCE_GUARD_TESTS,
    ]);
  }

  const push = evaluateFilters({
    changedFiles: ['apps/web/src/routers/user-router.ts'],
    baseValid: true,
    eventName: 'push',
  });
  assert.equal(push.web_test_mode, 'full');
  assert.equal(
    push.web_test_shards,
    '[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,52,53,54,55,56,57,58,59,60,61,62,63,64,65,66,67,68,69,70,71,72,73,74,75,76,77,78,79,80,81,82,83,84,85,86,87,88,89,90,91,92,93,94,95,96]'
  );
  assert.equal(push.web_test_shard_count, '96');
});

test('related web-test shard count uses the six-worker estimate with narrow fast paths', () => {
  const components = count =>
    Array.from({ length: count }, (_, index) => `apps/web/src/components/C${index}.tsx`);
  const componentTests = count =>
    Array.from({ length: count }, (_, index) => `apps/web/src/components/C${index}.test.tsx`);
  const select = changedFiles =>
    evaluateFilters({ changedFiles, baseValid: true, eventName: 'merge_group' });

  // 1-3 non-heavy test files split the 21 guards across two shards (no 1/1 bypass).
  for (const count of [1, 2, 3]) {
    const out = select(componentTests(count));
    assert.equal(out.web_test_mode, 'related-sharded');
    assert.equal(out.web_test_shards, '[1,2]');
    assert.equal(out.web_test_shard_count, '2');
  }

  // A single heavy test file misses the two-shard fast path and uses the estimate.
  for (const heavyFile of [
    'apps/web/src/routers/user-router.test.ts',
    'apps/web/src/lib/kilo-pass-org/consumption.test.ts',
    'apps/web/src/lib/providers/openrouter/sync-alias-pins.test.ts',
    'packages/web-shared/src/lib/trpc/init.test.ts',
  ]) {
    const singleHeavyTest = select([heavyFile]);
    assert.equal(singleHeavyTest.web_test_mode, 'related-sharded', heavyFile);
    assert.equal(singleHeavyTest.web_test_shard_count, '6', heavyFile);
  }

  // A single `.tsx` component leaf runs across two shards, while `.ts`
  // helpers/hooks under `components/` use the full estimator.
  const singleLeaf = select(['apps/web/src/components/C0.tsx']);
  assert.equal(singleLeaf.web_test_mode, 'related-sharded');
  assert.equal(singleLeaf.web_test_shards, '[1,2]');
  assert.equal(singleLeaf.web_test_shard_count, '2');

  // `.test.js` files share the same extension set as heavy test classification.
  const singleJsTest = select(['apps/web/src/components/C0.test.js']);
  assert.equal(singleJsTest.web_test_mode, 'related-sharded');
  assert.equal(singleJsTest.web_test_shards, '[1,2]');
  assert.equal(singleJsTest.web_test_shard_count, '2');

  // Every other source change, 2-3 sources, and mixed batches use the estimate.
  for (const changedFiles of [
    ['apps/web/src/components/helper.ts'],
    ['apps/web/src/hooks/use-a.ts'],
    components(2),
    components(3),
    ['apps/web/src/hooks/use-a.ts', 'apps/web/src/hooks/use-b.ts'],
    [...components(2), componentTests(1)[0]],
  ]) {
    const out = select(changedFiles);
    assert.equal(out.web_test_mode, 'related-sharded', changedFiles.join(','));
    assert.ok(Number(out.web_test_shard_count) >= 6, changedFiles.join(','));
    assert.equal(out.web_test_shard_count, '6', changedFiles.join(','));
  }

  // API/middleware/gateway sources use the same calculated estimate.
  for (const file of [
    'apps/web/src/app/api/foo/route.ts',
    'apps/web/src/middleware.ts',
    'apps/ai-gateway/src/index.ts',
  ]) {
    const out = select([file]);
    assert.equal(out.web_test_mode, 'related-sharded', file);
    assert.equal(out.web_test_shard_count, '6', file);
  }

  const testPlusSource = select([
    'apps/web/src/routers/user-router.test.ts',
    'apps/web/src/routers/user-router.ts',
  ]);
  assert.equal(testPlusSource.web_test_mode, 'related-sharded');
  assert.equal(
    testPlusSource.web_test_shards,
    '[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36]'
  );
  assert.equal(testPlusSource.web_test_shard_count, '36');

  // Larger or heavy DB/integration test-only batches honor the calculated count.
  const mixedHeavyTests = select([
    componentTests(1)[0],
    'apps/web/src/lib/one.integration.test.ts',
  ]);
  assert.equal(mixedHeavyTests.web_test_mode, 'related-sharded');
  assert.equal(mixedHeavyTests.web_test_shard_count, '6');

  const fourTests = select(componentTests(4));
  assert.equal(fourTests.web_test_mode, 'related-sharded');
  assert.equal(fourTests.web_test_shard_count, '8');

  const twoIntegrationTests = select([
    'apps/web/src/lib/one.integration.test.ts',
    'apps/web/src/lib/two.integration.test.ts',
  ]);
  assert.equal(twoIntegrationTests.web_test_mode, 'related-sharded');
  assert.equal(twoIntegrationTests.web_test_shard_count, '6');

  const four = select(components(4));
  assert.equal(four.web_test_mode, 'related-sharded');
  assert.equal(four.web_test_shards, '[1,2,3,4,5,6,7,8]');
  assert.equal(four.web_test_shard_count, '8');

  const capped = select(
    Array.from({ length: 20 }, (_, index) => `apps/web/src/lib/module-${index}.ts`)
  );
  assert.equal(capped.web_test_mode, 'related-sharded');
  assert.equal(
    capped.web_test_shards,
    '[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36]'
  );
  assert.equal(capped.web_test_shard_count, '36');
});

test('merge_group fails closed to full web tests for shared inputs, too many files, or no valid base', () => {
  const cases = [
    [
      'a migration',
      ['apps/web/src/routers/user-router.ts', 'packages/db/src/migrations/0001_new.sql'],
    ],
    ['a root manifest', ['apps/web/src/routers/user-router.ts', 'package.json']],
    ['the lockfile', ['apps/web/src/routers/user-router.ts', 'pnpm-lock.yaml']],
    ['a global workflow', ['apps/web/src/routers/user-router.ts', '.github/workflows/ci.yml']],
    ['web jest config', ['apps/web/src/routers/user-router.ts', 'apps/web/jest.config.ts']],
    [
      'a test setup file',
      ['apps/web/src/routers/user-router.ts', 'apps/web/src/tests/setup/workerSetup.ts'],
    ],
    [
      'another workspace',
      [
        'apps/web/src/routers/user-router.ts',
        'services/cloud-agent-next/src/shared/preview-port.ts',
      ],
    ],
    ['a kfactory migration under web lib', ['apps/web/src/lib/kfactory/migrations/0001.sql']],
    ['usage partition provisioner', ['apps/web/src/lib/usage-partitions.ts']],
    [
      'webhook event partition provisioner',
      ['apps/web/src/lib/integrations/db/webhook-event-partitions.ts'],
    ],
    ['a web-shared email template', ['packages/web-shared/src/emails/welcome.tsx']],
    ['core drizzle hub', ['packages/web-shared/src/lib/drizzle.ts']],
    ['core config.server hub', ['packages/web-shared/src/lib/config.server.ts']],
    [
      'more than 30 files',
      Array.from({ length: 31 }, (_, index) => `apps/web/src/routers/file-${index}.ts`),
    ],
  ];
  for (const [label, changedFiles] of cases) {
    const out = evaluateFilters({ changedFiles, baseValid: true, eventName: 'merge_group' });
    assert.equal(out.web_test_mode, 'full', label);
    assert.equal(
      out.web_test_shards,
      '[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,52,53,54,55,56,57,58,59,60,61,62,63,64,65,66,67,68,69,70,71,72,73,74,75,76,77,78,79,80,81,82,83,84,85,86,87,88,89,90,91,92,93,94,95,96]',
      label
    );
    assert.deepEqual(JSON.parse(out.web_test_files), [], label);
  }

  const invalidBase = evaluateFilters({
    changedFiles: ['apps/web/src/routers/user-router.ts'],
    baseValid: false,
    eventName: 'merge_group',
  });
  assert.equal(invalidBase.web_test_mode, 'full');
  assert.equal(
    invalidBase.web_test_shards,
    '[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,52,53,54,55,56,57,58,59,60,61,62,63,64,65,66,67,68,69,70,71,72,73,74,75,76,77,78,79,80,81,82,83,84,85,86,87,88,89,90,91,92,93,94,95,96]'
  );

  const empty = evaluateFilters({
    changedFiles: [],
    baseValid: true,
    eventName: 'merge_group',
  });
  assert.equal(empty.web_test_mode, 'full');

  for (const [label, changedFiles] of [
    ['shared web lib source', ['apps/web/src/lib/auth/session.ts']],
    ['web-shared source', ['packages/web-shared/src/lib/user.ts']],
  ]) {
    for (const eventName of ['pull_request', 'merge_group']) {
      const out = evaluateFilters({ changedFiles, baseValid: true, eventName });
      assert.equal(out.web_test_mode, 'related-sharded', `${label} (${eventName})`);
      assert.equal(
        out.web_test_shards,
        '[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36]',
        `${label} (${eventName})`
      );
      assert.equal(out.web_test_shard_count, '36', `${label} (${eventName})`);
      assert.deepEqual(
        JSON.parse(out.web_test_files),
        [...changedFiles, ...WEB_SOURCE_GUARD_TESTS],
        `${label} (${eventName})`
      );
    }
    const push = evaluateFilters({ changedFiles, baseValid: true, eventName: 'push' });
    assert.equal(push.web_test_mode, 'full', `${label} (push)`);
  }

  const docsOnly = evaluateFilters({
    changedFiles: ['docs/notes.md'],
    baseValid: true,
    eventName: 'merge_group',
  });
  assert.equal(docsOnly.web_test_mode, 'full');

  const neutralPlusWeb = evaluateFilters({
    changedFiles: ['apps/web/src/routers/user-router.ts', 'docs/notes.md'],
    baseValid: true,
    eventName: 'merge_group',
  });
  assert.equal(neutralPlusWeb.web_test_mode, 'related-sharded');
  assert.equal(
    neutralPlusWeb.web_test_shards,
    '[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36]'
  );
  assert.deepEqual(JSON.parse(neutralPlusWeb.web_test_files), [
    'apps/web/src/routers/user-router.ts',
    ...WEB_SOURCE_GUARD_TESTS,
  ]);
});

test('a neutral file matching the web test filter alone keeps full web tests', () => {
  for (const eventName of ['pull_request', 'merge_group']) {
    const out = evaluateFilters({
      changedFiles: ['apps/web/src/scripts/mcp-catalog/skill-template.md'],
      baseValid: true,
      eventName,
    });
    assert.equal(out.web_test_mode, 'full', eventName);
    assert.deepEqual(JSON.parse(out.web_test_files), [], eventName);
  }
});

test('a neutral file matching the web test filter cannot narrow web tests beside a web source', () => {
  const neutralFiles = [
    'apps/web/src/scripts/mcp-catalog/skill-template.md',
    'packages/web-shared/src/README.md',
    'apps/ai-gateway/src/README.md',
  ];
  for (const neutral of neutralFiles) {
    for (const eventName of ['pull_request', 'merge_group']) {
      const out = evaluateFilters({
        changedFiles: [neutral, 'apps/web/src/components/X.tsx'],
        baseValid: true,
        eventName,
      });
      assert.equal(out.web_test_mode, 'full', `${neutral} (${eventName})`);
      assert.deepEqual(JSON.parse(out.web_test_files), [], `${neutral} (${eventName})`);
    }
  }
});

test('a neutral file outside the web test filter keeps related web tests', () => {
  for (const eventName of ['pull_request', 'merge_group']) {
    const out = evaluateFilters({
      changedFiles: ['README.md', 'apps/web/src/components/X.tsx'],
      baseValid: true,
      eventName,
    });
    assert.equal(out.web_test_mode, 'related-sharded', eventName);
    assert.equal(out.web_test_shards, '[1,2]', eventName);
    assert.deepEqual(JSON.parse(out.web_test_files), [
      'apps/web/src/components/X.tsx',
      ...WEB_SOURCE_GUARD_TESTS,
    ]);
  }
});

test('a doc file alone keeps full web tests', () => {
  for (const eventName of ['pull_request', 'merge_group']) {
    const out = evaluateFilters({
      changedFiles: ['docs/kfactory-operations.md'],
      baseValid: true,
      eventName,
    });
    assert.equal(out.kilocode_backend, 'true', eventName);
    assert.equal(out.web_test_mode, 'full', eventName);
    assert.deepEqual(JSON.parse(out.web_test_files), [], eventName);
  }
});

test('a doc file beside a web source stays full web mode', () => {
  for (const eventName of ['pull_request', 'merge_group']) {
    const out = evaluateFilters({
      changedFiles: ['docs/kfactory-operations.md', 'apps/web/src/components/X.tsx'],
      baseValid: true,
      eventName,
    });
    assert.equal(out.kilocode_backend, 'true', eventName);
    assert.equal(out.web_test_mode, 'full', eventName);
    assert.deepEqual(JSON.parse(out.web_test_files), [], eventName);
  }
});

test('the MCP skill doc beside a web source stays full web mode', () => {
  for (const eventName of ['pull_request', 'merge_group']) {
    const out = evaluateFilters({
      changedFiles: ['.kilo/skills/kilo-mcp/SKILL.md', 'apps/web/src/components/X.tsx'],
      baseValid: true,
      eventName,
    });
    assert.equal(out.kilocode_backend, 'true', eventName);
    assert.equal(out.web_test_mode, 'full', eventName);
    assert.deepEqual(JSON.parse(out.web_test_files), [], eventName);
  }
});

test('a kfactory skill doc beside a web source stays full web mode', () => {
  for (const eventName of ['pull_request', 'merge_group']) {
    const out = evaluateFilters({
      changedFiles: [
        'docs/kfactory-skills/kfactory-planning/SKILL.md',
        'apps/web/src/components/X.tsx',
      ],
      baseValid: true,
      eventName,
    });
    assert.equal(out.kilocode_backend, 'true', eventName);
    assert.equal(out.web_test_mode, 'full', eventName);
    assert.deepEqual(JSON.parse(out.web_test_files), [], eventName);
  }
});

test('a neutral file beside a web source is full whenever it alone starts web tests', () => {
  const filters = loadFilters();
  const startsWebTestsAlone = file =>
    filters.kilocode_backend.some(pattern => matchesFilterPattern(file, pattern));
  const neutralPaths = [
    'README.md',
    'docs/notes.md',
    'docs/kfactory-operations.md',
    'docs/kfactory-messages-api.md',
    'docs/kfactory-configurations-api.md',
    'docs/kfactory-examples/x.json',
    '.kilo/skills/kilo-mcp/SKILL.md',
    'packages/usage-contracts/routing-metadata.md',
    'apps/web/src/README.md',
    'apps/web/src/scripts/mcp-catalog/README.md',
    'packages/web-shared/README.md',
    'apps/ai-gateway/src/README.md',
    'packages/notifications/README.md',
    'tools/lib/README.md',
    'packages/trpc/README.md',
    'apps/web/README.md',
  ];
  for (const file of neutralPaths) {
    assert.equal(isNeutral(file), true, file);
    const expected = startsWebTestsAlone(file) ? 'full' : 'related-sharded';
    for (const eventName of ['pull_request', 'merge_group']) {
      const out = evaluateFilters({
        changedFiles: [file, 'apps/web/src/components/X.tsx'],
        baseValid: true,
        eventName,
      });
      assert.equal(out.web_test_mode, expected, `${file} (${eventName})`);
    }
  }
});

function jestConfigArrayBody(text, marker) {
  const markerIndex = text.indexOf(marker);
  assert.ok(markerIndex >= 0, `apps/web/jest.config.ts must declare ${marker}`);
  const open = text.indexOf('[', markerIndex);
  let depth = 0;
  let quote = '';
  for (let index = open; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      if (char === '\\') index++;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      continue;
    }
    if (char === '/' && text[index + 1] === '/') {
      const newline = text.indexOf('\n', index);
      if (newline < 0) break;
      index = newline;
      continue;
    }
    if (char === '[') depth++;
    else if (char === ']') {
      depth--;
      if (depth === 0) return text.slice(open + 1, index);
    }
  }
  assert.fail(`apps/web/jest.config.ts ${marker} must close`);
}

// The dev-local spread entries are selected only when a local Jest run carries a
// `/dev/local/` argv path (`isDevLocalTestRun`); CI never does. They are the one
// explicit exception to the outside-apps/web coverage checks below.
const DEV_LOCAL_ROOT_SPREAD = "...(isDevLocalTestRun ? ['<rootDir>/../../dev/local'] : []),";
const DEV_LOCAL_TEST_MATCH_SPREAD = '...(isDevLocalTestRun ? devLocalJestCompatibleTests : []),';
const DB_BACKED_SUITES_MANIFEST = new URL(
  '../../packages/db/database-backed-suites.json',
  import.meta.url
);
const DB_BACKED_SUITES_SPREAD =
  '...databaseBackedSuitePaths.map(suite => `<rootDir>/../../packages/db/${suite}`),';

function webJestTestMatchEntries() {
  const text = readFileSync(new URL('../../apps/web/jest.config.ts', import.meta.url), 'utf8');
  const body = jestConfigArrayBody(text, 'testMatch: [');
  const entries = [];
  let sawDatabaseBackedSuitesSpread = false;
  for (const rawLine of body.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//')) continue;
    if (line === DEV_LOCAL_TEST_MATCH_SPREAD) continue;
    if (line === DB_BACKED_SUITES_SPREAD) {
      sawDatabaseBackedSuitesSpread = true;
      const suitePaths = JSON.parse(readFileSync(DB_BACKED_SUITES_MANIFEST, 'utf8'));
      for (const suite of suitePaths) {
        entries.push(`<rootDir>/../../packages/db/${suite}`);
      }
      continue;
    }
    const match = /^'([^']+)',?$/.exec(line);
    assert.ok(match, `apps/web/jest.config.ts testMatch has an unexpected line: ${line}`);
    entries.push(match[1]);
  }
  assert.ok(
    sawDatabaseBackedSuitesSpread,
    'apps/web/jest.config.ts testMatch must spread packages/db/database-backed-suites.json'
  );
  assert.ok(entries.length > 0, 'the web Jest testMatch list must not be empty');
  return entries;
}

function webJestRoots() {
  const text = readFileSync(new URL('../../apps/web/jest.config.ts', import.meta.url), 'utf8');
  const body = jestConfigArrayBody(text, 'roots: [');
  const roots = [];
  for (const rawLine of body.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//')) continue;
    if (line === DEV_LOCAL_ROOT_SPREAD) continue;
    const match = /^'([^']+)',?$/.exec(line);
    assert.ok(match, `apps/web/jest.config.ts roots has an unexpected line: ${line}`);
    roots.push(match[1]);
  }
  assert.ok(roots.length > 0, 'the web Jest roots list must not be empty');
  return roots;
}

function outsideWebJestRoots() {
  return webJestRoots()
    .map(root => posix.normalize(root.replace('<rootDir>', 'apps/web')))
    .filter(root => root !== 'apps/web' && !root.startsWith('apps/web/'));
}

function outsideWebTestMatchEntries() {
  return webJestTestMatchEntries()
    .filter(entry => !entry.startsWith('!') && /^(?:<rootDir>|\.\.)\//.test(entry))
    .map(entry => posix.normalize(entry.replace('<rootDir>', 'apps/web')))
    .filter(resolved => resolved !== 'apps/web' && !resolved.startsWith('apps/web/'));
}

function expandBraceGroups(pattern) {
  const match = /\{([^}]+)\}/.exec(pattern);
  if (!match) return [pattern];
  return match[1]
    .split(',')
    .flatMap(part =>
      expandBraceGroups(
        pattern.slice(0, match.index) + part + pattern.slice(match.index + match[0].length)
      )
    );
}

function webJestDependencyEntries() {
  const text = readFileSync(new URL('../../apps/web/jest.config.ts', import.meta.url), 'utf8');
  const body = jestConfigArrayBody(text, "'**': [");
  const entries = [];
  for (const match of body.matchAll(/'([^'\n]+)'/g)) entries.push(match[1]);
  const leftovers = body
    .replace(/'[^'\n]+'/g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/[\s,]/g, '');
  assert.equal(leftovers, '', 'the web Jest ** dependency list must contain only literal strings');
  assert.ok(entries.length > 0, 'the web Jest ** dependency list must not be empty');
  return entries;
}

test('every web Jest dependency input matches the web test gate filter', () => {
  const filter = loadFilters().kilocode_backend;
  const representative = entry => entry.replace(/\*\*/g, 'a/b').replace(/\*/g, 'a');
  const entries = webJestDependencyEntries();
  assert.ok(entries.length > 0, 'the dependency list has inputs to check');
  for (const entry of entries) {
    const sample = representative(entry);
    assert.ok(
      filter.some(pattern => matchesFilterPattern(sample, pattern)),
      `web Jest dependency ${entry} must match kilocode_backend`
    );
  }
});

test('every outside-apps/web Jest testMatch entry matches the web test gate filter', () => {
  const filter = loadFilters().kilocode_backend;
  const entries = outsideWebTestMatchEntries();
  assert.ok(entries.length > 0, 'the Jest testMatch list has an outside-apps/web entry to check');
  for (const entry of entries) {
    const sample = entry.replace(/\*\*/g, 'a/b').replace(/\*/g, 'a');
    for (const path of expandBraceGroups(sample)) {
      assert.ok(
        filter.some(pattern => matchesFilterPattern(path, pattern)),
        `outside web Jest testMatch ${entry} must match kilocode_backend`
      );
    }
  }
});

test('every **/ Jest testMatch pattern is covered for every outside-apps/web root', () => {
  const filter = loadFilters().kilocode_backend;
  const roots = outsideWebJestRoots();
  const patterns = webJestTestMatchEntries().filter(
    entry => !entry.startsWith('!') && entry.startsWith('**/')
  );
  assert.ok(roots.length > 0, 'the Jest roots list has an outside-apps/web root to check');
  assert.ok(patterns.length > 0, 'the Jest testMatch list has a **/ pattern to check');
  const tracked = execFileSync('git', ['ls-files', ...roots], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\n')
    .filter(Boolean);
  const sample = pattern => expandBraceGroups(pattern.replace(/\*\*/g, 'a/b').replace(/\*/g, 'a'));
  const covered = path => filter.some(pattern => matchesFilterPattern(path, pattern));
  for (const root of roots) {
    for (const entry of patterns) {
      for (const path of sample(`${root}/${entry.slice(3)}`)) {
        assert.ok(
          covered(path),
          `outside web Jest root ${root} with testMatch ${entry} must match kilocode_backend`
        );
      }
      const leading = sample(`${root}/a/${entry.slice(3)}`);
      const directPattern = `${root}/${entry.slice(3)}`;
      const trackedForRoot = tracked.filter(
        file => file.startsWith(`${root}/`) && matchesFilterPattern(file, entry)
      );
      for (const file of trackedForRoot) {
        assert.ok(covered(file), `tracked web Jest test ${file} must match kilocode_backend`);
      }
      if (leading.some(path => !covered(path))) {
        const leadingTracked = trackedForRoot.filter(
          file => !matchesFilterPattern(file, directPattern)
        );
        assert.deepEqual(
          leadingTracked,
          [],
          `leading-directory form for ${root} with ${entry} has tracked test files`
        );
      }
    }
  }
});

test('every positive Jest testMatch entry has a checked form', () => {
  for (const entry of webJestTestMatchEntries()) {
    if (entry.startsWith('!')) continue;
    assert.ok(
      entry.startsWith('**/') || entry.startsWith('<rootDir>/') || entry.startsWith('../'),
      `unchecked Jest testMatch form: ${entry}`
    );
  }
});

test('a setup-only change selects jobs with independent install filters', () => {
  const outputs = evaluateFilters({
    changedFiles: ['.github/actions/ci-tools/action.yml'],
    baseValid: true,
    eventName: 'pull_request',
  });
  for (const filter of [
    'wiring',
    'cloud_agent_own',
    'harness_sdk',
    'ai_gateway_secure_proxy',
    'mobile_diagram_host',
    'sts_db_lease',
    'auto_routing_postgres',
    'test_scripts_db',
  ]) {
    assert.equal(outputs[filter], 'true', filter);
  }
  assert.deepEqual(JSON.parse(outputs.uts_postgres_suites), ['migration-gate']);
});

test('a change to the web Jest config alone runs the wiring suites that hold these guards', () => {
  for (const eventName of ['pull_request', 'merge_group', 'push']) {
    assert.equal(
      evaluateFilters({
        changedFiles: ['apps/web/jest.config.ts'],
        baseValid: true,
        eventName,
      }).wiring,
      'true',
      eventName
    );
  }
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

test('the UTS helper files select the uts jobs', () => {
  for (const file of [
    'services/uts/scripts/ci-postgres.ts',
    'services/uts/scripts/issuance-cleanup.ts',
    'services/uts/scripts/register-stop-signals.ts',
    'services/uts/scripts/process-group.ts',
    'scripts/ci/private-postgres.mjs',
    'scripts/ci/private-postgres.d.mts',
    'scripts/ci/process-liveness.mjs',
    'scripts/ci/process-liveness.d.mts',
  ]) {
    const out = evaluateFilters({
      changedFiles: [file],
      baseValid: true,
      eventName: 'pull_request',
    });
    assert.equal(out.uts, 'true', file);
  }
  const unrelated = evaluateFilters({
    changedFiles: ['scripts/ci/match-path-filters.mjs'],
    baseValid: true,
    eventName: 'pull_request',
  });
  assert.equal(unrelated.uts, 'false');
});

test('the UTS migration gate filter matches migration inputs and not other UTS files', () => {
  const selects = (changedFiles, eventName = 'pull_request') =>
    evaluateFilters({ changedFiles, baseValid: true, eventName });
  // Every path the gate script (services/uts/test/migration-gate.sh) reads or
  // executes, plus the install inputs of the job that runs it.
  const gateInputs = [
    'services/uts/migrations/0099_new_table.sql',
    'services/uts/drizzle/0005_new_table.sql',
    'services/uts/drizzle/meta/_journal.json',
    'services/uts/drizzle/meta/0005_snapshot.json',
    'services/uts/test/migration-gate.sh',
    'services/uts/scripts/migrate.sh',
    // Imported by scripts/migrate.ts and scripts/migrate-local.ts, which the gate runs.
    'services/uts/scripts/migrator.ts',
    'services/uts/scripts/connection.ts',
    'services/uts/scripts/local-postgres.ts',
    // Pins the Postgres image digest the gate starts.
    'services/uts/scripts/local-db.sh',
    'services/uts/package.json',
    'packages/sts-contracts/src/index.ts',
    'pnpm-lock.yaml',
    // The job mounts the pnpm store through this local action before installing.
    '.github/actions/pnpm-store/action.yml',
    '.github/workflows/ci.yml',
    'scripts/ci/ci-path-filters.json',
    'scripts/ci/match-path-filters.mjs',
    'scripts/ci/check-uts-migrations-needed.mjs',
  ];
  for (const file of gateInputs) {
    assert.equal(selects([file]).uts_migration_gate, 'true', file);
  }
  // The gate inputs under the `uts` filter select the other rows too; the
  // install and selection inputs outside it select only the gate row through
  // its own filter, so a lockfile-adjacent or matcher change cannot skip it.
  for (const file of [
    'services/uts/migrations/0099_new_table.sql',
    'packages/sts-contracts/src/index.ts',
    'pnpm-lock.yaml',
    '.github/workflows/ci.yml',
  ]) {
    assert.equal(selects([file]).uts, 'true', file);
  }
  for (const file of ['package.json', 'scripts/ci/match-path-filters.mjs']) {
    const out = selects([file]);
    assert.equal(out.uts, 'false', file);
    assert.equal(out.uts_migration_gate, 'true', file);
  }
  // UTS changes outside the gate's inputs still select the other uts-postgres
  // rows through `uts`, but not the migration-gate row.
  for (const file of [
    'services/uts/src/index.ts',
    'services/uts/src/db/tables.ts',
    'services/uts/test/db/privileges.test.ts',
    'services/uts/README.md',
  ]) {
    const out = selects([file]);
    assert.equal(out.uts, 'true', file);
    assert.equal(out.uts_migration_gate, 'false', file);
  }
  // A merge group diffs from the cumulative base below the whole chain, so a
  // migration changed by a lower queue entry selects the gate even when the
  // top entry touches no migration input.
  const chain = selects(
    ['services/uts/src/index.ts', 'services/uts/migrations/0099_new_table.sql'],
    'merge_group'
  );
  assert.equal(chain.uts_migration_gate, 'true');
  const topOnly = selects(['services/uts/src/index.ts'], 'merge_group');
  assert.equal(topOnly.uts_migration_gate, 'false');
  // An invalid base fails closed for the gate too.
  const noBase = evaluateFilters({ changedFiles: [], baseValid: false, eventName: 'merge_group' });
  assert.equal(noBase.uts_migration_gate, 'true');

  // The uts-postgres matrix rows derived from the two filters.
  const suites = out => JSON.parse(out.uts_postgres_suites);
  const allRows = [
    'identity-store-1',
    'identity-store-2',
    'identity-store-3',
    'identity-store-4',
    'migration-gate',
    'issuance-receipts',
  ];
  const noGate = allRows.filter(row => row !== 'migration-gate');
  assert.deepEqual(suites(selects(['services/uts/migrations/0099_new_table.sql'])), allRows);
  assert.deepEqual(suites(selects(['services/uts/src/index.ts'])), noGate);
  // A gate input outside the `uts` filter runs only the gate row.
  assert.deepEqual(suites(selects(['package.json'])), ['migration-gate']);
  // The merge-group chain above selects the gate row through the matrix too.
  assert.deepEqual(suites(chain), allRows);
  assert.deepEqual(suites(topOnly), noGate);
  // A push to main keeps the old behaviour: the gate row runs whenever `uts`
  // matched, and no row runs for an unrelated push.
  assert.deepEqual(suites(selects(['services/uts/src/index.ts'], 'push')), allRows);
  assert.deepEqual(suites(selects(['docs/notes.md'], 'push')), []);
  assert.deepEqual(suites(noBase), allRows);
  const reused = evaluateFilters({
    changedFiles: ['services/uts/migrations/0099_new_table.sql'],
    baseValid: true,
    mainReused: true,
    eventName: 'push',
  });
  assert.deepEqual(suites(reused), []);
  // A file in a brand-new top-level directory under services/uts does not
  // select the gate, but it selects the identity-store rows, whose db suite
  // carries the top-level directory guard
  // (services/uts/test/db/top-level-directories.test.ts). The guard therefore
  // runs on the change that adds the directory, in this run, not on a later
  // unrelated one.
  for (const file of ['services/uts/seeds/0001.sql', 'services/uts/docs/x.md']) {
    const out = selects([file]);
    assert.equal(out.uts_migration_gate, 'false', file);
    assert.deepEqual(suites(out), noGate, file);
  }
});

test('the UTS migration gate filter covers the production migration input patterns', () => {
  // The production pattern sources are pinned verbatim: widening, narrowing,
  // adding or removing one fails here until this list and the gate filter
  // are updated together, so the two definitions cannot drift apart.
  assert.deepEqual(
    MIGRATION_INPUT_PATTERNS.map(pattern => pattern.source),
    [
      '^services\\/uts\\/migrations\\/',
      '^services\\/uts\\/drizzle\\/',
      '^services\\/uts\\/scripts\\/',
      '^services\\/uts\\/production-migration-target\\.json$',
      '^services\\/uts\\/drizzle\\.config',
      '^services\\/uts\\/package\\.json$',
      '^packages\\/sts-contracts\\/',
      '^package\\.json$',
      '^pnpm-workspace\\.yaml$',
      '^patches\\/',
      '^\\.github\\/workflows\\/ci\\.yml$',
      '^\\.github\\/workflows\\/uts-production-migrations\\.yml$',
      '^\\.github\\/actions\\/sts-db-lease\\/',
      '^scripts\\/ci\\/check-uts-migrations-needed\\.mjs$',
      '^pnpm-lock\\.yaml$',
      '^\\.nvmrc$',
    ]
  );
  const patterns = loadFilters().uts_migration_gate;
  // Generated candidate paths: several per production pattern, including the
  // edges where a regex and a glob can disagree (nested paths, and the
  // extensionless or suffixed names the `drizzle.config` prefix accepts). A
  // new pattern in check-uts-migrations-needed.mjs matches no candidate here
  // and fails this test until the gate filter covers it too: one definition
  // of migration inputs.
  const candidates = [
    'services/uts/migrations/0000_roles.sql',
    'services/uts/migrations/nested/deep.sql',
    'services/uts/drizzle/0000_baseline.sql',
    'services/uts/drizzle/meta/_journal.json',
    'services/uts/scripts/migrate.ts',
    'services/uts/scripts/nested/helper.ts',
    'services/uts/production-migration-target.json',
    'services/uts/drizzle.config',
    'services/uts/drizzle.config.ts',
    'services/uts/drizzle.config.prod.mts',
    'services/uts/drizzle.configx',
    'services/uts/package.json',
    'packages/sts-contracts/src/index.ts',
    'packages/sts-contracts/package.json',
    'package.json',
    'pnpm-workspace.yaml',
    'patches/example.patch',
    'patches/nested/example.patch',
    '.github/workflows/ci.yml',
    '.github/workflows/uts-production-migrations.yml',
    '.github/actions/sts-db-lease/action.yml',
    '.github/actions/sts-db-lease/nested/run.sh',
    'scripts/ci/check-uts-migrations-needed.mjs',
    'pnpm-lock.yaml',
    '.nvmrc',
  ];
  for (const pattern of MIGRATION_INPUT_PATTERNS) {
    assert.ok(
      candidates.some(candidate => pattern.test(candidate)),
      `no candidate path covers production pattern ${pattern}`
    );
  }
  for (const candidate of candidates) {
    if (!MIGRATION_INPUT_PATTERNS.some(pattern => pattern.test(candidate))) continue;
    assert.ok(
      patterns.some(pattern => matchesFilterPattern(candidate, pattern)),
      `uts_migration_gate must cover production migration input ${candidate}`
    );
  }
});

test('every file under the UTS migration directories selects the migration gate', () => {
  const patterns = loadFilters().uts_migration_gate;
  const repoRoot = new URL('../../', import.meta.url);
  const utsRoot = new URL('services/uts/', repoRoot);
  // The set of top-level directories itself is pinned by
  // services/uts/test/db/top-level-directories.test.ts, which runs in the
  // uts-postgres rows selected for every services/uts change; this suite
  // runs only for wiring changes, so pinning the set here would fail a later
  // unrelated run instead of the run that adds the directory.
  for (const dir of ['migrations', 'drizzle', 'scripts']) {
    const files = readdirSync(new URL(`${dir}/`, utsRoot), {
      recursive: true,
      withFileTypes: true,
    })
      .filter(entry => entry.isFile())
      .map(entry => {
        const parent = entry.parentPath ?? entry.path;
        return `services/uts/${posix.relative(
          posix.normalize(utsRoot.pathname),
          posix.join(parent, entry.name)
        )}`;
      });
    assert.ok(files.length > 0, `${dir} has files to check`);
    for (const file of files) {
      assert.ok(
        patterns.some(pattern => matchesFilterPattern(file, pattern)),
        `uts_migration_gate must cover ${file}`
      );
    }
  }
  assert.ok(
    patterns.some(pattern => matchesFilterPattern('services/uts/test/migration-gate.sh', pattern)),
    'uts_migration_gate must cover the gate script itself'
  );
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

test('cloud_agent_own follows the service prefix while cloud_agent_next keeps workflow changes', () => {
  for (const file of [
    'services/cloud-agent-next/src/index.ts',
    '.github/workflows/ci.yml',
    'scripts/ci/cloud-agent-plan.mjs',
    'scripts/ci/run-cloud-agent-parts.sh',
    'scripts/ci/ci-path-filters.json',
    'scripts/ci/match-path-filters.mjs',
    '.github/actions/pnpm-store/action.yml',
  ]) {
    const own = evaluateFilters({
      changedFiles: [file],
      baseValid: true,
      eventName: 'pull_request',
    });
    assert.equal(own.cloud_agent_own, 'true', file);
    if (
      file === 'services/cloud-agent-next/src/index.ts' ||
      file === '.github/workflows/ci.yml' ||
      file === 'scripts/ci/cloud-agent-plan.mjs' ||
      file === 'scripts/ci/run-cloud-agent-parts.sh'
    ) {
      assert.equal(own.cloud_agent_next, 'true', file);
    }
  }

  const dependency = evaluateFilters({
    changedFiles: ['packages/db/src/schema.ts'],
    baseValid: true,
    eventName: 'merge_group',
  });
  assert.equal(dependency.cloud_agent_own, 'false');
  assert.equal(dependency.cloud_agent_next, 'false');
});

test('test-only cloud-agent-next PR and merge_group edits target only matching suites while push fails closed', () => {
  for (const eventName of ['pull_request', 'merge_group']) {
    const workers = evaluateFilters({
      changedFiles: ['services/cloud-agent-next/test/integration/sandbox-control-v2.test.ts'],
      baseValid: true,
      eventName,
    });
    assert.equal(workers.cloud_agent_next_targeted_parts, '["workers-targeted"]', eventName);
    assert.deepEqual(JSON.parse(workers.cloud_agent_next_targeted_files), [
      'services/cloud-agent-next/test/integration/sandbox-control-v2.test.ts',
    ]);

    const wrapper = evaluateFilters({
      changedFiles: ['services/cloud-agent-next/wrapper/src/control-plane/connection.test.ts'],
      baseValid: true,
      eventName,
    });
    assert.equal(wrapper.cloud_agent_next_targeted_parts, '["wrapper-targeted"]', eventName);

    const mixedTests = evaluateFilters({
      changedFiles: [
        'services/cloud-agent-next/src/foo.test.ts',
        'services/cloud-agent-next/test/postgres/admission.test.ts',
      ],
      baseValid: true,
      eventName,
    });
    assert.equal(
      mixedTests.cloud_agent_next_targeted_parts,
      '["unit-targeted","other-pg-1","other-pg-2","other-pg-3"]'
    );

    const withSource = evaluateFilters({
      changedFiles: [
        'services/cloud-agent-next/test/integration/sandbox-control-v2.test.ts',
        'services/cloud-agent-next/src/index.ts',
      ],
      baseValid: true,
      eventName,
    });
    assert.equal(withSource.cloud_agent_next_targeted_parts, '[]', eventName);

    const withHelper = evaluateFilters({
      changedFiles: ['services/cloud-agent-next/test/integration/helpers/fake-runtime-env.ts'],
      baseValid: true,
      eventName,
    });
    assert.equal(withHelper.cloud_agent_next_targeted_parts, '[]', eventName);

    const withWorkflow = evaluateFilters({
      changedFiles: [
        'services/cloud-agent-next/src/uts-local-credentials.test.ts',
        '.github/workflows/ci.yml',
      ],
      baseValid: true,
      eventName,
    });
    assert.equal(withWorkflow.cloud_agent_next_targeted_parts, '[]', eventName);

    const withDeployWorkflow = evaluateFilters({
      changedFiles: [
        'services/cloud-agent-next/src/uts-local-credentials.test.ts',
        '.github/workflows/deploy-workers.yml',
      ],
      baseValid: true,
      eventName,
    });
    assert.equal(withDeployWorkflow.cloud_agent_next_targeted_parts, '[]', eventName);
  }

  const push = evaluateFilters({
    changedFiles: ['services/cloud-agent-next/test/integration/sandbox-control-v2.test.ts'],
    baseValid: true,
    eventName: 'push',
  });
  assert.equal(push.cloud_agent_next_targeted_parts, '[]');
});

test('the --full command line selects every filter without a diff', () => {
  const out = execFileSync(process.execPath, ['scripts/ci/match-path-filters.mjs', '--full'], {
    encoding: 'utf8',
    env: { ...process.env, BASE_SHA: '', SKIP_HEAVY: 'true', MAIN_REUSED: 'true' },
  });
  const outputs = Object.fromEntries(
    out
      .trim()
      .split('\n')
      .map(line => {
        const index = line.indexOf('=');
        return [line.slice(0, index), line.slice(index + 1)];
      })
  );
  assert.equal(outputs.web_test_mode, 'full');
  assert.equal(outputs.web_test_shard_count, '96');
  assert.equal(outputs.web_test_files, '[]');
  assert.equal(outputs.test_scripts, 'true');
  assert.equal(outputs.test_scripts_db, 'true');
  assert.deepEqual(JSON.parse(outputs.uts_postgres_suites), [
    'identity-store-1',
    'identity-store-2',
    'identity-store-3',
    'identity-store-4',
    'migration-gate',
    'issuance-receipts',
  ]);
});

test('WEB_SOURCE_GUARD_TESTS covers every readdirSync-based Jest test under web, web-shared, and ai-gateway', () => {
  const out = execFileSync(
    'git',
    [
      'grep',
      '-l',
      'readdirSync(',
      '--',
      ':(glob)apps/ai-gateway/src/**/*.test.ts*',
      ':(glob)apps/web/src/**/*.test.ts*',
      ':(glob)packages/web-shared/src/**/*.test.ts*',
    ],
    { encoding: 'utf8' }
  );
  const excluded = new Set([
    'apps/web/src/scripts/d2026-03-18_expire-free-credits-revert.test.ts',
    'packages/web-shared/src/lib/email.test.ts',
  ]);
  const found = out
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !excluded.has(line));
  const missing = found.filter(file => !WEB_SOURCE_GUARD_TESTS.includes(file));
  assert.deepEqual(
    missing,
    [],
    'Every readdirSync-based source-guard test must be listed in WEB_SOURCE_GUARD_TESTS'
  );
  const nonexistent = WEB_SOURCE_GUARD_TESTS.filter(file => !existsSync(file));
  assert.deepEqual(nonexistent, [], 'Every WEB_SOURCE_GUARD_TESTS path must exist on disk');
});

test('PR touching both web source and another workspace falls back to full 96-shard web-test', () => {
  const mixed = evaluateFilters({
    changedFiles: [
      'apps/web/src/routers/user-router.ts',
      'services/cloud-agent-next/src/shared/preview-port.ts',
    ],
    baseValid: true,
    eventName: 'pull_request',
  });
  assert.equal(mixed.kilocode_backend, 'true');
  assert.equal(mixed.web_test_mode, 'full');
  assert.equal(
    mixed.web_test_shards,
    '[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,52,53,54,55,56,57,58,59,60,61,62,63,64,65,66,67,68,69,70,71,72,73,74,75,76,77,78,79,80,81,82,83,84,85,86,87,88,89,90,91,92,93,94,95,96]'
  );

  const withDocs = evaluateFilters({
    changedFiles: ['apps/web/src/routers/user-router.ts', 'docs/notes.md'],
    baseValid: true,
    eventName: 'pull_request',
  });
  assert.equal(withDocs.web_test_mode, 'related-sharded');
});

test('multi-PR merge_group batch with disjoint workspace edits preserves scoped web-test and cloud-agent-next modes', () => {
  const manyMobileFiles = Array.from(
    { length: 35 },
    (_, index) => `apps/mobile/src/lib/file-${index}.ts`
  );
  const webPlusMobile = evaluateFilters({
    changedFiles: ['apps/web/src/routers/user-router.ts', ...manyMobileFiles],
    baseValid: true,
    eventName: 'merge_group',
  });
  assert.equal(webPlusMobile.web_test_mode, 'related-sharded');
  assert.equal(
    webPlusMobile.web_test_shards,
    '[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36]'
  );

  const canTestPlusMobile = evaluateFilters({
    changedFiles: [
      'services/cloud-agent-next/src/uts-local-credentials.test.ts',
      ...manyMobileFiles,
      'services/sts/src/index.ts',
    ],
    baseValid: true,
    eventName: 'merge_group',
  });
  assert.equal(canTestPlusMobile.cloud_agent_next_targeted_parts, '["unit-targeted"]');

  // Services proven disjoint from cloud-agent-next keep targeted test mode
  // even beside their source edits.
  const canTestPlusAiAttribution = evaluateFilters({
    changedFiles: [
      'services/cloud-agent-next/src/uts-local-credentials.test.ts',
      'services/ai-attribution/src/ai-attribution.worker.ts',
    ],
    baseValid: true,
    eventName: 'merge_group',
  });
  assert.equal(canTestPlusAiAttribution.cloud_agent_next_targeted_parts, '["unit-targeted"]');

  // git-token-service is imported by cloud-agent-next integration tests, so it fails closed.
  const canTestPlusGitToken = evaluateFilters({
    changedFiles: [
      'services/cloud-agent-next/src/uts-local-credentials.test.ts',
      'services/git-token-service/src/index.ts',
    ],
    baseValid: true,
    eventName: 'merge_group',
  });
  assert.equal(canTestPlusGitToken.cloud_agent_next_targeted_parts, '[]');

  // Dependency manifests inside disjoint workspaces still fail closed.
  const webPlusMobileManifest = evaluateFilters({
    changedFiles: ['apps/web/src/routers/user-router.ts', 'apps/mobile/package.json'],
    baseValid: true,
    eventName: 'merge_group',
  });
  assert.equal(webPlusMobileManifest.web_test_mode, 'full');

  const canTestPlusMobileManifest = evaluateFilters({
    changedFiles: [
      'services/cloud-agent-next/src/uts-local-credentials.test.ts',
      'apps/mobile/package.json',
    ],
    baseValid: true,
    eventName: 'merge_group',
  });
  assert.equal(canTestPlusMobileManifest.cloud_agent_next_targeted_parts, '[]');

  // Service wrangler configs are scanned by cloud-agent-next/scripts/e2e-worker-fence.test.ts.
  const canTestPlusWrangler = evaluateFilters({
    changedFiles: [
      'services/cloud-agent-next/src/uts-local-credentials.test.ts',
      'services/kiloclaw/wrangler.jsonc',
    ],
    baseValid: true,
    eventName: 'merge_group',
  });
  assert.equal(canTestPlusWrangler.cloud_agent_next_targeted_parts, '[]');

  // Non-disjoint workspaces and runtime data files (e.g. services/kilo-mcp/catalog.json) fail closed.
  const webPlusGitToken = evaluateFilters({
    changedFiles: [
      'apps/web/src/routers/user-router.ts',
      'services/git-token-service/src/index.ts',
    ],
    baseValid: true,
    eventName: 'merge_group',
  });
  assert.equal(webPlusGitToken.web_test_mode, 'full');

  const webPlusCatalogJson = evaluateFilters({
    changedFiles: ['apps/web/src/routers/user-router.ts', 'services/kilo-mcp/catalog.json'],
    baseValid: true,
    eventName: 'merge_group',
  });
  assert.equal(webPlusCatalogJson.web_test_mode, 'full');

  const canTestPlusWeb = evaluateFilters({
    changedFiles: [
      'services/cloud-agent-next/src/uts-local-credentials.test.ts',
      'apps/web/src/routers/user-router.ts',
    ],
    baseValid: true,
    eventName: 'merge_group',
  });
  assert.equal(canTestPlusWeb.cloud_agent_next_targeted_parts, '[]');
});

const buildRelatedWebRepo = (root, files = {}) => {
  const write = (rel, body) => {
    const target = join(root, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
  };
  write(
    'apps/web/tsconfig.json',
    JSON.stringify({
      compilerOptions: {
        paths: {
          '@/*': ['./src/*'],
          '@kilocode/web-shared/*': ['../../packages/web-shared/src/*'],
        },
      },
    })
  );
  write(
    'packages/web-shared/tsconfig.json',
    JSON.stringify({
      compilerOptions: { paths: { '@kilocode/web-shared/*': ['./src/*'] } },
    })
  );
  write(
    'apps/ai-gateway/tsconfig.json',
    JSON.stringify({
      compilerOptions: {
        paths: {
          '@/*': ['./src/*'],
          '@kilocode/web-shared/*': ['../../packages/web-shared/src/*'],
        },
      },
    })
  );
  write('apps/web/src/main.ts', 'export const main = 1;\n');
  write('packages/web-shared/src/index.ts', 'export const shared = 1;\n');
  write('apps/ai-gateway/src/index.ts', 'export const gateway = 1;\n');
  for (const [rel, body] of Object.entries(files)) write(rel, body);
  return write;
};

test('static reverse-import graph sizes related web shards from the exact reachable test count', () => {
  const root = mkdtempSync(join(tmpdir(), 'related-web-graph-'));
  try {
    const files = { 'apps/web/src/lib/leaf.ts': 'export const leaf = 1;\n' };
    files['apps/web/src/lib/consumer.ts'] =
      "import { leaf } from './leaf';\nexport const consumer = leaf;\n";
    files['apps/web/src/lib/leaf.test.ts'] =
      "import { leaf } from './leaf';\nconst fixture = \"import x from './missing';\";\nexport const test = leaf ?? fixture;\n";
    files['apps/web/src/lib/consumer.test.ts'] =
      "import { consumer } from '@/lib/consumer';\nexport const test = consumer;\n";
    const addTests = (name, count, indirect = false) => {
      files[`apps/web/src/lib/${name}.ts`] = `export const ${name} = 1;\n`;
      if (indirect) {
        files[`apps/web/src/lib/${name}-consumer.ts`] =
          `import { ${name} } from './${name}';\nexport const ${name}Consumer = ${name};\n`;
      }
      for (let index = 0; index < count; index++) {
        const importPath = indirect ? `./${name}-consumer` : `./${name}`;
        const imported = indirect ? `${name}Consumer` : name;
        files[`apps/web/src/lib/${name}-${index}.test.ts`] =
          `import { ${imported} } from '${importPath}';\nexport const test = ${imported};\n`;
      }
    };
    addTests('medium', 10, true);
    addTests('large', 40);
    addTests('huge', 100);
    addTests('max', 180);
    buildRelatedWebRepo(root, files);
    const select = changedFiles =>
      evaluateFilters({ changedFiles, baseValid: true, eventName: 'pull_request', repoDir: root });

    // leaf reaches two tests + 21 source guards = 23 -> 4 shards.
    const leaf = select(['apps/web/src/lib/leaf.ts']);
    assert.equal(leaf.web_test_mode, 'related-sharded');
    assert.equal(leaf.web_test_shard_count, '4');
    assert.deepEqual(JSON.parse(leaf.web_test_files), [
      'apps/web/src/lib/leaf.ts',
      ...WEB_SOURCE_GUARD_TESTS,
    ]);

    // 21 guards + 10, 40, 100, and 180 reachable tests cross the 30/60/120/200 thresholds.
    assert.equal(select(['apps/web/src/lib/medium.ts']).web_test_shard_count, '6');
    assert.equal(select(['apps/web/src/lib/large.ts']).web_test_shard_count, '12');
    assert.equal(select(['apps/web/src/lib/huge.ts']).web_test_shard_count, '20');
    assert.equal(select(['apps/web/src/lib/max.ts']).web_test_shard_count, '36');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('related web shard buckets match every reachable test count boundary', () => {
  const root = mkdtempSync(join(tmpdir(), 'related-web-graph-buckets-'));
  const savedGuards = [...WEB_SOURCE_GUARD_TESTS];
  try {
    buildRelatedWebRepo(root, {
      'apps/web/src/lib/bucket-leaf.ts': 'export const bucketLeaf = 1;\n',
      'apps/web/src/lib/bucket-leaf.test.ts':
        "import { bucketLeaf } from './bucket-leaf';\nexport const test = bucketLeaf;\n",
    });
    const boundaries = [
      [22, '4'],
      [30, '4'],
      [31, '6'],
      [60, '6'],
      [61, '12'],
      [120, '12'],
      [121, '20'],
      [200, '20'],
      [201, '36'],
    ];
    for (const [effectiveCount, expectedShards] of boundaries) {
      WEB_SOURCE_GUARD_TESTS.splice(
        0,
        WEB_SOURCE_GUARD_TESTS.length,
        ...Array.from(
          { length: effectiveCount - 1 },
          (_, index) => `apps/web/src/bucket-guard-${index}.test.ts`
        )
      );
      const out = evaluateFilters({
        changedFiles: ['apps/web/src/lib/bucket-leaf.ts'],
        baseValid: true,
        eventName: 'pull_request',
        repoDir: root,
      });
      assert.equal(out.web_test_shard_count, expectedShards, `count ${effectiveCount}`);
      assert.equal(JSON.parse(out.web_test_shards).length, Number(expectedShards));
    }
  } finally {
    WEB_SOURCE_GUARD_TESTS.splice(0, WEB_SOURCE_GUARD_TESTS.length, ...savedGuards);
    rmSync(root, { recursive: true, force: true });
  }
});

test('string literals containing comment markers do not hide later imports or requires', () => {
  const root = mkdtempSync(join(tmpdir(), 'related-web-graph-strings-'));
  const savedGuards = [...WEB_SOURCE_GUARD_TESTS];
  try {
    WEB_SOURCE_GUARD_TESTS.splice(
      0,
      WEB_SOURCE_GUARD_TESTS.length,
      ...Array.from({ length: 29 }, (_, index) => `apps/web/src/guard-${index}.test.ts`)
    );
    buildRelatedWebRepo(root, {
      'apps/web/src/lib/string-leaf.ts': 'export const stringLeaf = 1;\n',
      // The `/*` in the first literal and `*/` in the last would swallow the import
      // if comments were stripped without skipping string literals.
      'apps/web/src/lib/block-string.test.ts':
        'const glob = "foo/*";\nimport { stringLeaf } from \'./string-leaf\';\nconst tail = "*/";\nexport const test = stringLeaf ?? glob ?? tail;\n',
      // The `//` in the URL would swallow the require on the same line.
      'apps/web/src/lib/line-string.test.ts':
        'const url = "https://example.com"; const leafModule = require(\'./string-leaf\'); export const test = leafModule.stringLeaf ?? url;\n',
    });
    const out = evaluateFilters({
      changedFiles: ['apps/web/src/lib/string-leaf.ts'],
      baseValid: true,
      eventName: 'pull_request',
      repoDir: root,
    });
    // 29 guards + both literal-bearing tests = 31 -> 6; losing either drops to 30 -> 4.
    assert.equal(out.web_test_shard_count, '6');
  } finally {
    WEB_SOURCE_GUARD_TESTS.splice(0, WEB_SOURCE_GUARD_TESTS.length, ...savedGuards);
    rmSync(root, { recursive: true, force: true });
  }
});

test('scanner handles regex literals and JSX text apostrophes before imports and requires', () => {
  const root = mkdtempSync(join(tmpdir(), 'related-web-graph-literals-'));
  const savedGuards = [...WEB_SOURCE_GUARD_TESTS];
  try {
    WEB_SOURCE_GUARD_TESTS.splice(
      0,
      WEB_SOURCE_GUARD_TESTS.length,
      ...Array.from({ length: 28 }, (_, index) => `apps/web/src/guard-${index}.test.ts`)
    );
    buildRelatedWebRepo(root, {
      'apps/web/src/lib/scanner-leaf.ts': 'export const scannerLeaf = 1;\n',
      // An apostrophe in JSX text must terminate at the newline; otherwise a
      // later `it's` closes the phantom string and the following `/*` is stripped.
      'apps/web/src/lib/jsx-apostrophe.test.tsx':
        "const view = <p>Don't</p>;\nconst marker = \"it's /*\";\nimport { scannerLeaf } from './scanner-leaf';\nexport const test = view ?? marker ?? scannerLeaf;\n",
      // Same-line quote in a regex literal must not open a string that exposes `/*` across lines.
      'apps/web/src/lib/regex-quote.test.ts':
        'const pattern = /foo"bar/; const marker = "/*";\nimport { scannerLeaf } from \'./scanner-leaf\';\nexport const test = pattern ?? marker ?? scannerLeaf;\n',
      // Unescaped `/*` inside a regex literal must not open a block comment before a require.
      'apps/web/src/lib/regex-comment-token.test.ts':
        "const pattern = /[/*]/; const loaded = require('./scanner-leaf');\nexport const test = pattern ?? loaded;\n",
    });
    const out = evaluateFilters({
      changedFiles: ['apps/web/src/lib/scanner-leaf.ts'],
      baseValid: true,
      eventName: 'pull_request',
      repoDir: root,
    });
    // 28 guards + all three literal-bearing tests = 31 -> 6.
    assert.equal(out.web_test_shard_count, '6');
  } finally {
    WEB_SOURCE_GUARD_TESTS.splice(0, WEB_SOURCE_GUARD_TESTS.length, ...savedGuards);
    rmSync(root, { recursive: true, force: true });
  }
});

test('reverse-import graph follows export stars, dynamic imports, requires, index barrels, Jest mappings, and cross-root edges', () => {
  const root = mkdtempSync(join(tmpdir(), 'related-web-graph-forms-'));
  const savedGuards = [...WEB_SOURCE_GUARD_TESTS];
  try {
    WEB_SOURCE_GUARD_TESTS.splice(
      0,
      WEB_SOURCE_GUARD_TESTS.length,
      ...Array.from({ length: 30 }, (_, index) => `apps/web/src/guard-${index}.test.ts`)
    );
    buildRelatedWebRepo(root, {
      'apps/web/src/lib/reexport-leaf.ts': 'export const reexportLeaf = 1;\n',
      'apps/web/src/lib/reexport-barrel.ts': "export * from './reexport-leaf';\n",
      'apps/web/src/lib/export-star.test.ts':
        "import { reexportLeaf } from './reexport-barrel';\nexport const test = reexportLeaf;\n",
      'apps/web/src/lib/dynamic-leaf.ts': 'export const dynamicLeaf = 1;\n',
      'apps/web/src/lib/dynamic.test.ts': "export const load = () => import('./dynamic-leaf');\n",
      'apps/web/src/lib/require-leaf.ts': 'export const requireLeaf = 1;\n',
      'apps/web/src/lib/require.test.ts':
        "const loaded = require('./require-leaf');\nexport const test = loaded;\n",
      'apps/web/src/lib/actual-leaf.ts': 'export const actualLeaf = 1;\n',
      'apps/web/src/lib/actual.test.ts':
        "const loaded = jest.requireActual('./actual-leaf');\nexport const test = loaded;\n",
      'apps/web/src/lib/dir/dir-leaf.ts': 'export const dirLeaf = 1;\n',
      'apps/web/src/lib/dir/index.ts': "export { dirLeaf } from './dir-leaf';\n",
      'apps/web/src/lib/index-barrel.test.ts':
        "import { dirLeaf } from './dir';\nexport const test = dirLeaf;\n",
      'apps/web/src/lib/posthog-react.tsx': 'export const usePostHog = () => null;\n',
      'apps/web/src/lib/posthog-mapping.test.ts':
        "import { usePostHog } from 'posthog-js/react';\nexport const test = usePostHog;\n",
      'apps/web/src/lib/adapter-leaf.ts': 'export const adapterLeaf = 1;\n',
      'apps/web/src/tests/setup/__mocks__/lib/integrations/platforms/github/adapter.ts':
        "import { adapterLeaf } from '@/lib/adapter-leaf';\nexport const adapter = adapterLeaf;\n",
      'apps/web/src/lib/adapter-mapping.test.ts':
        "import { adapter } from '@/lib/integrations/platforms/github/adapter';\nexport const test = adapter;\n",
      'apps/web/src/lib/server-only-leaf.ts': 'export const serverOnlyLeaf = 1;\n',
      'apps/web/src/tests/setup/__mocks__/server-only.js':
        "import { serverOnlyLeaf } from '@/lib/server-only-leaf';\nexport default serverOnlyLeaf;\n",
      'apps/web/src/lib/server-only-mapping.test.ts':
        "import serverOnly from 'server-only';\nexport const test = serverOnly;\n",
      'apps/web/src/lib/node-test-leaf.ts': 'export const nodeTestLeaf = 1;\n',
      'apps/web/src/tests/setup/__mocks__/node-test.ts':
        "import { nodeTestLeaf } from '@/lib/node-test-leaf';\nexport const it = () => nodeTestLeaf;\n",
      'apps/web/src/lib/node-test-mapping.test.ts':
        "import { it } from 'node:test';\nexport const test = it;\n",
      'packages/web-shared/src/lib/shared-to-web.ts': 'export const sharedToWeb = 1;\n',
      'apps/web/src/lib/shared-web.test.ts':
        "import { sharedToWeb } from '@kilocode/web-shared/lib/shared-to-web';\nexport const test = sharedToWeb;\n",
      'packages/web-shared/src/lib/shared-to-gateway.ts': 'export const sharedToGateway = 1;\n',
      'apps/ai-gateway/src/shared-gateway.test.ts':
        "import { sharedToGateway } from '@kilocode/web-shared/lib/shared-to-gateway';\nexport const test = sharedToGateway;\n",
    });
    const select = changedFiles =>
      evaluateFilters({ changedFiles, baseValid: true, eventName: 'pull_request', repoDir: root });
    for (const changedFile of [
      'apps/web/src/lib/reexport-leaf.ts',
      'apps/web/src/lib/dynamic-leaf.ts',
      'apps/web/src/lib/require-leaf.ts',
      'apps/web/src/lib/actual-leaf.ts',
      'apps/web/src/lib/dir/dir-leaf.ts',
      'apps/web/src/lib/posthog-react.tsx',
      'apps/web/src/lib/adapter-leaf.ts',
      'apps/web/src/lib/server-only-leaf.ts',
      'apps/web/src/lib/node-test-leaf.ts',
      'packages/web-shared/src/lib/shared-to-web.ts',
      'packages/web-shared/src/lib/shared-to-gateway.ts',
    ]) {
      // 30 guards + exactly one reachable test = 31 -> 6 shards.
      assert.equal(select([changedFile]).web_test_shard_count, '6', changedFile);
    }
  } finally {
    WEB_SOURCE_GUARD_TESTS.splice(0, WEB_SOURCE_GUARD_TESTS.length, ...savedGuards);
    rmSync(root, { recursive: true, force: true });
  }
});

test('reverse-import graph weights reachable heavy tests above light unit tests', () => {
  const root = mkdtempSync(join(tmpdir(), 'related-web-graph-heavy-'));
  try {
    const files = {
      'apps/web/src/lib/light-source.ts': 'export const light = 1;\n',
      'apps/web/src/lib/heavy-source.ts': 'export const heavy = 1;\n',
    };
    for (let index = 0; index < 15; index++) {
      files[`apps/web/src/lib/light-${index}.test.ts`] =
        "import { light } from './light-source';\nexport const test = light;\n";
      files[`apps/web/src/routers/heavy-${index}.test.ts`] =
        "import { heavy } from '@/lib/heavy-source';\nexport const test = heavy;\n";
    }
    buildRelatedWebRepo(root, files);
    const select = changedFiles =>
      evaluateFilters({ changedFiles, baseValid: true, eventName: 'pull_request', repoDir: root });
    const light = select(['apps/web/src/lib/light-source.ts']);
    const heavy = select(['apps/web/src/lib/heavy-source.ts']);
    // 21 guards + 15 light tests = 36 -> 6 shards.
    assert.equal(light.web_test_shard_count, '6');
    // 21 guards + 15 heavy tests weighted 3x = 66 -> 12 shards.
    assert.equal(heavy.web_test_shard_count, '12');
    assert.ok(
      Number(heavy.web_test_shard_count) > Number(light.web_test_shard_count),
      'heavy reachable tests receive more shards than the same count of light tests'
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('web test-only detection accepts every Jest-enabled script test from jest.config.ts', () => {
  const allowedScriptTests = [
    'apps/web/src/scripts/mcp-catalog/catalog.test.ts',
    'apps/web/src/scripts/openrouter/test-inference.test.ts',
    'apps/web/src/scripts/ai-attribution/test-admin-attributions.test.ts',
    'apps/web/src/scripts/lib/dry-run.test.ts',
    'apps/web/src/scripts/lib/script-outcome.test.ts',
    'apps/web/src/scripts/lib/script-entry-guard.test.ts',
    'apps/web/src/scripts/lib/expire-credits-script-utils.test.ts',
    'apps/web/src/scripts/d2026-03-18_expire-free-credits-revert.test.ts',
    'apps/web/src/scripts/managed-indexing/smoke.test.ts',
    'apps/web/src/scripts/managed-indexing/garbage-collect.test.ts',
    'apps/web/src/scripts/d2025-07-15_fix-failed-top-ups.test.ts',
    'apps/web/src/scripts/d2026-12-02_backfill-organization-stripe-trust-metadata.test.ts',
    'apps/web/src/scripts/d2026-11-21_remove-unreadable-slack-integration.test.ts',
    'apps/web/src/scripts/orgs/link-workos.test.ts',
    'apps/web/src/scripts/email/test-transactional.test.ts',
  ];
  for (const file of allowedScriptTests) {
    assert.equal(
      webTestFromTestOnly({ test_only_packages: ['web'], test_only_files: [file] }),
      'true',
      file
    );
  }
  assert.equal(
    webTestFromTestOnly({
      test_only_packages: ['web'],
      test_only_files: ['apps/web/src/scripts/unlisted-script.test.ts'],
    }),
    'false'
  );
});

test('related web shard sizing falls back to the high-fanout heuristic when the graph is incomplete or uncertain', () => {
  const root = mkdtempSync(join(tmpdir(), 'related-web-graph-fallback-'));
  try {
    const write = buildRelatedWebRepo(root, {
      'apps/web/src/lib/leaf.ts': 'export const leaf = 1;\n',
      'apps/web/src/lib/leaf.test.ts':
        "import { leaf } from './leaf';\nexport const test = leaf;\n",
    });
    const select = changedFiles =>
      evaluateFilters({ changedFiles, baseValid: true, eventName: 'pull_request', repoDir: root });
    assert.equal(select(['apps/web/src/lib/leaf.ts']).web_test_shard_count, '4');
    // A changed file missing from the scanned checkout fails closed.
    assert.equal(select(['apps/web/src/lib/deleted.ts']).web_test_shard_count, '36');
    // A tsconfig path mapping that no longer matches the expected web roots fails closed.
    write(
      'apps/web/tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          paths: {
            '@/*': ['./other/*'],
            '@kilocode/web-shared/*': ['../../packages/web-shared/src/*'],
          },
        },
      })
    );
    assert.equal(select(['apps/web/src/lib/leaf.ts']).web_test_shard_count, '36');
    write(
      'apps/web/tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          paths: {
            '@/*': ['./src/*'],
            '@kilocode/web-shared/*': ['../../packages/web-shared/src/*'],
          },
        },
      })
    );
    assert.equal(select(['apps/web/src/lib/leaf.ts']).web_test_shard_count, '4');
    // A malformed tsconfig fails closed.
    write('apps/web/tsconfig.json', '{ "compilerOptions": { "paths": { "@/*": [');
    assert.equal(select(['apps/web/src/lib/leaf.ts']).web_test_shard_count, '36');
    write(
      'apps/web/tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          paths: {
            '@/*': ['./src/*'],
            '@kilocode/web-shared/*': ['../../packages/web-shared/src/*'],
          },
        },
      })
    );
    assert.equal(select(['apps/web/src/lib/leaf.ts']).web_test_shard_count, '4');
    // An unresolved tsconfig alias fails closed even when the changed file exists.
    write(
      'apps/web/src/lib/broken.ts',
      "import { missing } from '@/lib/does-not-exist';\nexport const broken = missing;\n"
    );
    assert.equal(select(['apps/web/src/lib/leaf.ts']).web_test_shard_count, '36');
    rmSync(join(root, 'apps/web/src/lib/broken.ts'), { force: true });
    assert.equal(select(['apps/web/src/lib/leaf.ts']).web_test_shard_count, '4');
    // Without the ai-gateway root (sparse policy checkout) the graph is unavailable.
    rmSync(join(root, 'apps/ai-gateway'), { recursive: true, force: true });
    assert.equal(select(['apps/web/src/lib/leaf.ts']).web_test_shard_count, '36');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('bounded related web mode keeps 35 low-fanout leaf files related instead of 96 full shards', () => {
  const root = mkdtempSync(join(tmpdir(), 'related-web-graph-bounded-leaves-'));
  try {
    const files = {};
    const changedFiles = [];
    for (let index = 0; index < 35; index++) {
      const directory = index % 2 === 0 ? 'components' : 'lib';
      const extension = index % 2 === 0 ? 'tsx' : 'ts';
      const name = `leaf-${index}`;
      const source = `apps/web/src/${directory}/${name}.${extension}`;
      const testFile = `apps/web/src/${directory}/${name}.test.${extension}`;
      changedFiles.push(source);
      files[source] = `export const leaf${index} = ${index};\n`;
      files[testFile] =
        `import { leaf${index} } from './${name}';\n` + `export const test = leaf${index};\n`;
    }
    buildRelatedWebRepo(root, files);
    const out = evaluateFilters({
      changedFiles,
      baseValid: true,
      eventName: 'pull_request',
      repoDir: root,
    });
    // 21 guards + 35 reachable light leaf tests = 56 -> 6 shards, not 96 full.
    assert.equal(out.web_test_mode, 'related-sharded');
    assert.equal(out.web_test_shard_count, '6');
    assert.equal(JSON.parse(out.web_test_shards).length, 6);
    assert.deepEqual(JSON.parse(out.web_test_files), [...changedFiles, ...WEB_SOURCE_GUARD_TESTS]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('bounded related web mode escalates high-fanout hubs above the weighted test ceiling to full shards', () => {
  const root = mkdtempSync(join(tmpdir(), 'related-web-graph-bounded-hubs-'));
  try {
    const files = {};
    const changedFiles = [];
    for (let index = 0; index < 31; index++) {
      const source = `apps/web/src/routers/hub-${index}.ts`;
      changedFiles.push(source);
      files[source] = `export const hub${index} = ${index};\n`;
      for (let testIndex = 0; testIndex < 3; testIndex++) {
        files[`apps/web/src/routers/hub-${index}-${testIndex}.test.ts`] =
          `import { hub${index} } from './hub-${index}';\n` + `export const test = hub${index};\n`;
      }
    }
    buildRelatedWebRepo(root, files);
    const out = evaluateFilters({
      changedFiles,
      baseValid: true,
      eventName: 'pull_request',
      repoDir: root,
    });
    // 21 guards + 93 router tests weighted 3x = 300 > 240 -> full 96 shards.
    assert.equal(out.web_test_mode, 'full');
    assert.equal(out.web_test_shard_count, '96');
    assert.deepEqual(JSON.parse(out.web_test_files), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('bounded related web mode keeps the 30-file fallback cutoff when the graph is unavailable or fails closed', () => {
  const changedFiles = Array.from(
    { length: 31 },
    (_, index) => `apps/web/src/components/fallback-${index}.tsx`
  );
  const files = Object.fromEntries(
    changedFiles.map((file, index) => [file, `export const fallback${index} = ${index};\n`])
  );
  const noRepoDir = evaluateFilters({
    changedFiles,
    baseValid: true,
    eventName: 'pull_request',
  });
  assert.equal(noRepoDir.web_test_mode, 'full');
  assert.equal(noRepoDir.web_test_shard_count, '96');
  assert.deepEqual(JSON.parse(noRepoDir.web_test_files), []);

  const root = mkdtempSync(join(tmpdir(), 'related-web-graph-bounded-fallback-'));
  try {
    const write = buildRelatedWebRepo(root, files);
    const select = () =>
      evaluateFilters({
        changedFiles,
        baseValid: true,
        eventName: 'pull_request',
        repoDir: root,
      });
    // With the working graph, 31 low-fanout files stay related: 21 guards -> 4 shards.
    const related = select();
    assert.equal(related.web_test_mode, 'related-sharded');
    assert.equal(related.web_test_shard_count, '4');
    // A malformed tsconfig makes the graph fail closed -> 30-file cutoff -> full.
    write('apps/web/tsconfig.json', '{ "compilerOptions": { "paths": { "@/*": [');
    const broken = select();
    assert.equal(broken.web_test_mode, 'full');
    assert.equal(broken.web_test_shard_count, '96');
    assert.deepEqual(JSON.parse(broken.web_test_files), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('bounded related web mode escalates above 120 changed web files to full shards', () => {
  const root = mkdtempSync(join(tmpdir(), 'related-web-graph-bounded-ceiling-'));
  try {
    const changedFiles = Array.from(
      { length: 121 },
      (_, index) => `apps/web/src/components/many-${index}.tsx`
    );
    const files = Object.fromEntries(
      changedFiles.map((file, index) => [file, `export const many${index} = ${index};\n`])
    );
    buildRelatedWebRepo(root, files);
    const atCeiling = evaluateFilters({
      changedFiles: changedFiles.slice(0, 120),
      baseValid: true,
      eventName: 'pull_request',
      repoDir: root,
    });
    assert.equal(atCeiling.web_test_mode, 'related-sharded');
    assert.equal(atCeiling.web_test_shard_count, '4');
    assert.equal(JSON.parse(atCeiling.web_test_files).length, MAX_RELATED_WEB_FILES);
    const overCeiling = evaluateFilters({
      changedFiles,
      baseValid: true,
      eventName: 'pull_request',
      repoDir: root,
    });
    assert.equal(overCeiling.web_test_mode, 'full');
    assert.equal(overCeiling.web_test_shard_count, '96');
    assert.deepEqual(JSON.parse(overCeiling.web_test_files), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('WEB_JEST_TEST_RE src/scripts allowlist matches apps/web/jest.config.ts testPathIgnorePatterns', () => {
  const text = readFileSync(new URL('../../apps/web/jest.config.ts', import.meta.url), 'utf8');
  const body = jestConfigArrayBody(text, 'testPathIgnorePatterns: [');
  let jestScriptPattern = null;
  for (const rawLine of body.split('\n')) {
    const line = rawLine.trim();
    const match = /^'<rootDir>\/src\/scripts\/(\(\?!.+\))',?$/.exec(line);
    if (!match) continue;
    assert.equal(jestScriptPattern, null, 'expected one src/scripts ignore pattern');
    jestScriptPattern = match[1];
  }
  assert.ok(
    jestScriptPattern,
    'apps/web/jest.config.ts testPathIgnorePatterns must ignore src/scripts with an allowlist'
  );
  assert.ok(jestScriptPattern.startsWith('(?!') && jestScriptPattern.endsWith(')'));
  const splitTopLevelAlternatives = pattern => {
    const parts = [];
    let depth = 0;
    let start = 0;
    for (let index = 0; index < pattern.length; index++) {
      const char = pattern[index];
      if (char === '\\') {
        index++;
        continue;
      }
      if (char === '(') depth++;
      else if (char === ')') depth--;
      else if (char === '|' && depth === 0) {
        parts.push(pattern.slice(start, index));
        start = index + 1;
      }
    }
    parts.push(pattern.slice(start));
    return parts;
  };
  const expandInlineGroups = alternative => {
    const match = /\(\?:([^()]+)\)/.exec(alternative);
    if (!match) return [alternative];
    const [whole, inner] = match;
    return inner
      .split('|')
      .flatMap(option =>
        expandInlineGroups(
          alternative.slice(0, match.index) + option + alternative.slice(match.index + whole.length)
        )
      );
  };
  const normalize = pattern =>
    splitTopLevelAlternatives(pattern)
      .flatMap(expandInlineGroups)
      .map(entry => entry.replace(/\\\\/g, '\\').replace(/\\\//g, '/'))
      .sort();
  const jestAllowlist = normalize(jestScriptPattern.slice(3, -1));
  const marker = 'scripts\\/(?!';
  const webSource = WEB_JEST_TEST_RE.source;
  const start = webSource.indexOf(marker);
  assert.ok(start >= 0, 'WEB_JEST_TEST_RE must carry the src/scripts allowlist');
  let depth = 1;
  let innerEnd = start + marker.length;
  while (innerEnd < webSource.length) {
    const char = webSource[innerEnd];
    if (char === '\\') {
      innerEnd += 2;
      continue;
    }
    if (char === '(') depth++;
    else if (char === ')') {
      depth--;
      if (depth === 0) break;
    }
    innerEnd++;
  }
  assert.ok(depth === 0, 'WEB_JEST_TEST_RE src/scripts allowlist must close');
  const webAllowlist = normalize(webSource.slice(start + marker.length, innerEnd));
  assert.deepEqual(webAllowlist, jestAllowlist);
});

test('small hub batch (<=30 files) exceeding 240 weighted tests stays related-sharded at 36 shards instead of escalating to full', () => {
  const root = mkdtempSync(join(tmpdir(), 'related-web-i007-small-hub-'));
  try {
    const files = {
      'apps/web/src/routers/hub.ts': 'export const hub = 1;\n',
    };
    for (let i = 0; i < 90; i++) {
      files[`apps/web/src/routers/hub-consumer-${i}.test.ts`] =
        "import { hub } from './hub';\nexport const x = hub;\n";
    }
    buildRelatedWebRepo(root, files);
    const out = evaluateFilters({
      changedFiles: ['apps/web/src/routers/hub.ts'],
      baseValid: true,
      eventName: 'pull_request',
      repoDir: root,
    });
    assert.equal(out.web_test_mode, 'related-sharded');
    assert.equal(out.web_test_shard_count, '36');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('WEB_DISJOINT_PREFIXES and CAN_DISJOINT_PREFIXES have zero workspace or relativeReferences edges from their target suites', () => {
  const dirs = workspaceDirs();
  const refs = relativeReferences(dirs);
  const webJestReaders = ['apps/web/src/', 'packages/web-shared/src/', 'apps/ai-gateway/src/'];

  const webRefViolations = [];
  const canRefViolations = [];
  for (const [file, target] of refs) {
    if (
      webJestReaders.some(reader => file.startsWith(reader)) &&
      WEB_DISJOINT_PREFIXES.some(
        prefix => target === prefix.slice(0, -1) || target.startsWith(prefix)
      )
    ) {
      webRefViolations.push(`${file} -> ${target}`);
    }
    if (
      file.startsWith('services/cloud-agent-next/') &&
      CAN_DISJOINT_PREFIXES.some(
        prefix => target === prefix.slice(0, -1) || target.startsWith(prefix)
      )
    ) {
      canRefViolations.push(`${file} -> ${target}`);
    }
  }
  assert.deepEqual(
    webRefViolations,
    [],
    'WEB_DISJOINT_PREFIXES must not be read by web Jest suites'
  );
  assert.deepEqual(
    canRefViolations,
    [],
    'CAN_DISJOINT_PREFIXES must not be read by cloud-agent-next'
  );

  // Also verify package.json workspace:* dependencies do not point into disjoint prefixes.
  const dirByPkg = new Map();
  for (const dir of dirs) {
    const manifest = JSON.parse(readFileSync(`${dir}/package.json`, 'utf8'));
    if (manifest.name) dirByPkg.set(manifest.name, `${dir}/`);
  }
  const depFields = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
  const checkManifestDeps = (ownerDirs, disjointPrefixes, label) => {
    const violations = [];
    for (const dir of ownerDirs) {
      const manifest = JSON.parse(readFileSync(`${dir}/package.json`, 'utf8'));
      for (const field of depFields) {
        for (const [dep, ver] of Object.entries(manifest[field] ?? {})) {
          if (!String(ver).startsWith('workspace:')) continue;
          const targetDir = dirByPkg.get(dep);
          if (
            targetDir &&
            disjointPrefixes.some(
              prefix => targetDir.startsWith(prefix) || prefix.startsWith(targetDir)
            )
          ) {
            violations.push(`${dir} (${field}) -> ${dep} (${targetDir})`);
          }
        }
      }
    }
    assert.deepEqual(
      violations,
      [],
      `${label} workspace:* dependencies must not point to disjoint prefixes`
    );
  };
  checkManifestDeps(
    ['apps/web', 'packages/web-shared', 'apps/ai-gateway'],
    WEB_DISJOINT_PREFIXES,
    'web'
  );
  checkManifestDeps(
    ['services/cloud-agent-next', 'services/cloud-agent-next/wrapper'],
    CAN_DISJOINT_PREFIXES,
    'cloud-agent-next'
  );
});
