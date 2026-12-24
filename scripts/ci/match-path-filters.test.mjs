import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import test from 'node:test';

import { DEPENDENCY_INPUTS } from '../affected-workspaces.mjs';

import {
  WEB_SOURCE_GUARD_TESTS,
  evaluateFilters,
  loadFilters,
  matchesFilterPattern,
} from './match-path-filters.mjs';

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
  assert.equal(
    out.web_test_shards,
    '[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24]'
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

test('scoped PR and merge_group web source changes select related web test mode while push selects full 24 shards', () => {
  for (const eventName of ['pull_request', 'merge_group']) {
    const out = evaluateFilters({
      changedFiles: ['apps/web/src/routers/user-router.ts'],
      baseValid: true,
      eventName,
    });
    assert.equal(out.kilocode_backend, 'true', eventName);
    assert.equal(out.test_scripts, 'false', eventName);
    assert.equal(out.web_test_mode, 'related', eventName);
    assert.equal(out.web_test_shards, '[1]', eventName);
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
    '[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24]'
  );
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
      '[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24]',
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
    '[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24]'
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
      assert.equal(out.web_test_shards, '[1,2,3,4]', `${label} (${eventName})`);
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
  assert.equal(neutralPlusWeb.web_test_mode, 'related');
  assert.equal(neutralPlusWeb.web_test_shards, '[1]');
  assert.deepEqual(JSON.parse(neutralPlusWeb.web_test_files), [
    'apps/web/src/routers/user-router.ts',
    ...WEB_SOURCE_GUARD_TESTS,
  ]);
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
    assert.equal(mixedTests.cloud_agent_next_targeted_parts, '["unit-targeted","other-pg"]');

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

test('PR touching both web source and another workspace falls back to full 24-shard web-test', () => {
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
    '[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24]'
  );

  const withDocs = evaluateFilters({
    changedFiles: ['apps/web/src/routers/user-router.ts', 'docs/notes.md'],
    baseValid: true,
    eventName: 'pull_request',
  });
  assert.equal(withDocs.web_test_mode, 'related');
});
