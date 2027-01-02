import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { load } from 'js-yaml';

import {
  CLOUD_AGENT_DEFAULT_PART_SECONDS,
  CLOUD_AGENT_FULL_PARTS,
  CLOUD_AGENT_FULL_ROWS,
  CLOUD_AGENT_PACK_TARGET_SECONDS,
  CLOUD_AGENT_PART_SECONDS,
  CLOUD_AGENT_ROW_CAP_SECONDS,
  CLOUD_AGENT_UNIT_PARTS,
  CLOUD_AGENT_WRAPPER_PACK_TARGET_SECONDS,
  cloudAgentPartSeconds,
  cloudAgentRowSeconds,
  isValidCloudAgentParts,
  isValidCloudAgentRows,
  packCloudAgentParts,
  planCloudAgentParts,
} from './cloud-agent-plan.mjs';
import { evaluateFilters } from './match-path-filters.mjs';

const fullRows = [
  ...Array.from({ length: 8 }, (_, index) => `unit-${index + 1}`),
  ...Array.from({ length: 96 }, (_, index) => `workers-${index + 1}`),
  'wrapper-process',
  'wrapper-other-1+wrapper-other-6',
  'wrapper-other-2',
  'wrapper-other-3',
  'wrapper-other-4',
  'wrapper-other-5',
  'wrapper-other-7',
  'wrapper-other-8',
  'other',
  'other-pg-1',
  'other-pg-2',
  'other-pg-3',
];
const logicalPartsFromRows = rows => rows.flatMap(row => row.split(/[+|]/));

function expectedRows(parts) {
  if (parts.length === CLOUD_AGENT_FULL_PARTS.length) return fullRows;
  if (
    parts.length === CLOUD_AGENT_UNIT_PARTS.length &&
    parts.every(part => part.startsWith('unit-'))
  ) {
    return CLOUD_AGENT_UNIT_PARTS.filter(part => parts.includes(part));
  }
  return [...parts];
}

const envTest = 'services/cloud-agent-next/src/shared/environment-build-status.test.ts';
const reportTest = 'services/cloud-agent-next/src/telemetry/report-consumer.glanceable.test.ts';

const dependencyFull = {
  full: false,
  deploy_dirs: ['apps/web', 'services/git-token-service'],
  packages: ['cloud-agent-next', 'cloudflare-git-token-service'],
  config_test_dirs: [],
  test_only_files: [
    'services/cloud-agent-next/test/integration/github-task-outbound.test.ts',
    'services/cloud-agent-next/test/integration/scm-broker-parity.test.ts',
  ],
};

const dependencyAll = {
  full: false,
  deploy_dirs: ['services/cloud-agent-next'],
  packages: ['cloud-agent-next'],
  config_test_dirs: [],
  test_only_files: [],
};

const dependencyUnitShards = {
  full: false,
  deploy_dirs: ['apps/web', 'packages/web-shared'],
  packages: ['cloud-agent-next', 'web'],
  config_test_dirs: ['services/cloud-agent-next'],
  test_only_files: [envTest, reportTest],
};

const dependencyUnitTargeted = {
  full: false,
  deploy_dirs: ['apps/web'],
  packages: ['web'],
  config_test_dirs: [],
  test_only_files: [envTest],
};

function selectionFor({ changedFiles, eventName, affected, baseValid = true, labels = [] }) {
  const filters = evaluateFilters({ changedFiles, baseValid, eventName });
  return planCloudAgentParts({
    eventName,
    baseValid,
    own: filters.cloud_agent_own === 'true',
    changed: filters.cloud_agent_next === 'true',
    targetedParts: JSON.parse(filters.cloud_agent_next_targeted_parts),
    targetedFiles: JSON.parse(filters.cloud_agent_next_targeted_files),
    affected,
    labels,
  });
}

test('own source widens beyond targeted leaves', () => {
  for (const ownChange of [
    ['services/cloud-agent-next/src/index.ts'],
    [
      'services/cloud-agent-next/src/index.ts',
      'services/cloud-agent-next/src/uts-local-credentials.test.ts',
    ],
    ['services/cloud-agent-next/test/integration/helpers/fake-runtime-env.ts'],
    ['services/cloud-agent-next/package.json'],
  ]) {
    const plan = selectionFor({
      changedFiles: ownChange,
      eventName: 'pull_request',
      affected: {},
    });
    assert.deepEqual(plan.parts, [...CLOUD_AGENT_FULL_PARTS], ownChange[0]);
    assert.deepEqual(plan.rows, fullRows, ownChange[0]);
    assert.deepEqual(plan.targetedFiles, [], ownChange[0]);
    assert.equal(plan.targetedFromTestOnly, false, ownChange[0]);
  }
});

test('own leaf test keeps targeted mode', () => {
  const workersFile = 'services/cloud-agent-next/test/integration/sandbox-control-v2.test.ts';
  const workers = selectionFor({
    changedFiles: [workersFile],
    eventName: 'pull_request',
    affected: {},
  });
  assert.deepEqual(workers.parts, ['workers-targeted']);
  assert.deepEqual(workers.rows, ['workers-targeted']);
  assert.deepEqual(workers.targetedFiles, [workersFile]);
  assert.equal(workers.targetedFromTestOnly, false);

  const wrapperFile = 'services/cloud-agent-next/wrapper/src/control-plane/connection.test.ts';
  const wrapper = selectionFor({
    changedFiles: [wrapperFile],
    eventName: 'pull_request',
    affected: {},
  });
  assert.deepEqual(wrapper.parts, ['wrapper-targeted']);
  assert.deepEqual(wrapper.rows, ['wrapper-targeted']);
  assert.deepEqual(wrapper.targetedFiles, [wrapperFile]);

  const mixed = selectionFor({
    changedFiles: [
      'services/cloud-agent-next/src/foo.test.ts',
      'services/cloud-agent-next/test/postgres/admission.test.ts',
    ],
    eventName: 'pull_request',
    affected: {},
  });
  assert.deepEqual(mixed.parts, ['unit-targeted', 'other-pg-1', 'other-pg-2', 'other-pg-3']);
  assert.deepEqual(mixed.rows, ['other-pg-1', 'other-pg-2', 'other-pg-3', 'unit-targeted']);

  const withWorkflow = selectionFor({
    changedFiles: [
      'services/cloud-agent-next/src/uts-local-credentials.test.ts',
      '.github/workflows/ci.yml',
    ],
    eventName: 'pull_request',
    affected: {},
  });
  assert.deepEqual(withWorkflow.parts, [...CLOUD_AGENT_FULL_PARTS]);
  assert.deepEqual(withWorkflow.rows, fullRows);
});

test('invalid base selects every part', () => {
  for (const eventName of ['pull_request', 'merge_group', 'push']) {
    const plan = planCloudAgentParts({
      eventName,
      baseValid: false,
      own: false,
      targetedParts: ['unit-targeted'],
      affected: {},
    });
    assert.deepEqual(plan.parts, [...CLOUD_AGENT_FULL_PARTS], eventName);
    assert.deepEqual(plan.rows, fullRows, eventName);
    const filtered = selectionFor({
      changedFiles: [],
      eventName,
      baseValid: false,
      affected: {},
    });
    assert.deepEqual(filtered.parts, [...CLOUD_AGENT_FULL_PARTS], eventName);
    assert.deepEqual(filtered.rows, fullRows, eventName);
  }
});

test('dependency-only pull request selects no Agent tests', () => {
  for (const changedFiles of [
    ['services/git-token-service/src/index.ts'],
    ['packages/db/src/schema.ts'],
  ]) {
    const filters = evaluateFilters({
      changedFiles,
      baseValid: true,
      eventName: 'pull_request',
    });
    assert.equal(filters.cloud_agent_own, 'false', changedFiles[0]);
    const plan = selectionFor({
      changedFiles,
      eventName: 'pull_request',
      affected: dependencyAll,
    });
    assert.deepEqual(plan.parts, [], changedFiles[0]);
    assert.deepEqual(plan.rows, [], changedFiles[0]);
    assert.deepEqual(plan.targetedFiles, [], changedFiles[0]);
    assert.equal(plan.targetedFromTestOnly, false, changedFiles[0]);
  }

  for (const file of [
    '.github/workflows/ci.yml',
    'scripts/ci/cloud-agent-plan.mjs',
    'scripts/ci/run-cloud-agent-parts.sh',
    'scripts/ci/ci-path-filters.json',
    'scripts/ci/match-path-filters.mjs',
    '.github/actions/pnpm-store/action.yml',
  ]) {
    const plan = selectionFor({
      changedFiles: [file],
      eventName: 'pull_request',
      affected: {},
    });
    assert.deepEqual(plan.parts, [...CLOUD_AGENT_FULL_PARTS], file);
    assert.deepEqual(plan.rows, fullRows, file);
    assert.deepEqual(plan.targetedFiles, [], file);
  }
});

test('merge group selection is unchanged for a dependency-only change', () => {
  const cases = [
    {
      changedFiles: ['.github/workflows/ci.yml'],
      affected: {},
      expected: [...CLOUD_AGENT_FULL_PARTS],
    },
    {
      changedFiles: ['scripts/ci/cloud-agent-plan.mjs'],
      affected: {},
      expected: [...CLOUD_AGENT_FULL_PARTS],
    },
    {
      changedFiles: ['scripts/ci/run-cloud-agent-parts.sh'],
      affected: {},
      expected: [...CLOUD_AGENT_FULL_PARTS],
    },
    {
      changedFiles: ['services/git-token-service/src/index.ts'],
      affected: dependencyFull,
      expected: [...CLOUD_AGENT_FULL_PARTS],
    },
    {
      changedFiles: ['packages/db/src/schema.ts'],
      affected: dependencyAll,
      expected: [...CLOUD_AGENT_FULL_PARTS],
    },
    {
      changedFiles: ['packages/web-shared/src/lib/example.ts'],
      affected: dependencyUnitShards,
      expected: [...CLOUD_AGENT_UNIT_PARTS],
    },
    {
      changedFiles: ['apps/web/src/lib/example.ts'],
      affected: dependencyUnitTargeted,
      expected: ['unit-targeted'],
      targetedFiles: [envTest],
      targetedFromTestOnly: true,
    },
  ];
  for (const { changedFiles, affected, expected, targetedFiles, targetedFromTestOnly } of cases) {
    const plan = selectionFor({
      changedFiles,
      eventName: 'merge_group',
      affected,
    });
    assert.deepEqual(plan.parts, expected, changedFiles[0]);
    assert.deepEqual(plan.rows, expectedRows(expected), changedFiles[0]);
    if (targetedFiles) {
      assert.deepEqual(plan.targetedFiles, targetedFiles, changedFiles[0]);
      assert.equal(plan.targetedFromTestOnly, targetedFromTestOnly, changedFiles[0]);
    }
  }

  const ownLeaf = selectionFor({
    changedFiles: ['services/cloud-agent-next/test/integration/sandbox-control-v2.test.ts'],
    eventName: 'merge_group',
    affected: {},
  });
  assert.deepEqual(ownLeaf.parts, ['workers-targeted']);
  assert.deepEqual(ownLeaf.rows, ['workers-targeted']);
});

test('reused main push upstream outputs select no rows while merge groups keep full work', () => {
  const reusedFilters = evaluateFilters({
    changedFiles: ['.github/workflows/ci.yml'],
    baseValid: true,
    mainReused: true,
    eventName: 'push',
  });
  assert.equal(reusedFilters.cloud_agent_own, 'false');
  assert.equal(reusedFilters.cloud_agent_next, 'false');
  assert.equal(reusedFilters.cloud_agent_next_targeted_parts, '[]');
  const reused = planCloudAgentParts({
    eventName: 'push',
    own: reusedFilters.cloud_agent_own === 'true',
    changed: reusedFilters.cloud_agent_next === 'true',
    targetedParts: JSON.parse(reusedFilters.cloud_agent_next_targeted_parts),
    affected: {},
  });
  assert.deepEqual(reused.parts, []);
  assert.deepEqual(reused.rows, []);

  const unreusedFilters = evaluateFilters({
    changedFiles: ['.github/workflows/ci.yml'],
    baseValid: true,
    mainReused: false,
    eventName: 'push',
  });
  assert.equal(unreusedFilters.cloud_agent_next, 'true');
  const unreused = planCloudAgentParts({
    eventName: 'push',
    own: unreusedFilters.cloud_agent_own === 'true',
    changed: unreusedFilters.cloud_agent_next === 'true',
    targetedParts: JSON.parse(unreusedFilters.cloud_agent_next_targeted_parts),
    affected: {},
  });
  assert.deepEqual(unreused.parts, [...CLOUD_AGENT_FULL_PARTS]);
  assert.deepEqual(unreused.rows, fullRows);

  const mergeFilters = evaluateFilters({
    changedFiles: ['.github/workflows/ci.yml'],
    baseValid: true,
    eventName: 'merge_group',
  });
  const merge = planCloudAgentParts({
    eventName: 'merge_group',
    own: mergeFilters.cloud_agent_own === 'true',
    changed: mergeFilters.cloud_agent_next === 'true',
    targetedParts: JSON.parse(mergeFilters.cloud_agent_next_targeted_parts),
    affected: {},
  });
  assert.deepEqual(merge.parts, [...CLOUD_AGENT_FULL_PARTS]);
  assert.deepEqual(merge.rows, fullRows);
});

test('main push selection is unchanged', () => {
  const cases = [
    {
      changedFiles: ['.github/workflows/ci.yml'],
      affected: {},
      expected: [...CLOUD_AGENT_FULL_PARTS],
    },
    {
      changedFiles: ['scripts/ci/cloud-agent-plan.mjs'],
      affected: {},
      expected: [...CLOUD_AGENT_FULL_PARTS],
    },
    {
      changedFiles: ['scripts/ci/run-cloud-agent-parts.sh'],
      affected: {},
      expected: [...CLOUD_AGENT_FULL_PARTS],
    },
    {
      changedFiles: ['services/git-token-service/src/index.ts'],
      affected: dependencyFull,
      expected: [...CLOUD_AGENT_FULL_PARTS],
    },
    {
      changedFiles: ['packages/db/src/schema.ts'],
      affected: dependencyAll,
      expected: [...CLOUD_AGENT_FULL_PARTS],
    },
    {
      changedFiles: ['packages/web-shared/src/lib/example.ts'],
      affected: dependencyUnitShards,
      expected: [...CLOUD_AGENT_UNIT_PARTS],
    },
    {
      changedFiles: ['apps/web/src/lib/example.ts'],
      affected: dependencyUnitTargeted,
      expected: ['unit-targeted'],
      targetedFiles: [envTest],
      targetedFromTestOnly: true,
    },
    {
      changedFiles: ['services/cloud-agent-next/test/integration/sandbox-control-v2.test.ts'],
      affected: {},
      expected: [...CLOUD_AGENT_FULL_PARTS],
    },
  ];
  for (const { changedFiles, affected, expected, targetedFiles, targetedFromTestOnly } of cases) {
    const plan = selectionFor({
      changedFiles,
      eventName: 'push',
      affected,
    });
    assert.deepEqual(plan.parts, expected, changedFiles[0]);
    assert.deepEqual(plan.rows, expectedRows(expected), changedFiles[0]);
    if (targetedFiles) {
      assert.deepEqual(plan.targetedFiles, targetedFiles, changedFiles[0]);
      assert.equal(plan.targetedFromTestOnly, targetedFromTestOnly, changedFiles[0]);
    }
  }
});

const plannerScript = fileURLToPath(new URL('./cloud-agent-plan.mjs', import.meta.url));

test('a change only to the Cloud Agent runner script selects all 116 rows for every event', () => {
  const root = mkdtempSync(join(tmpdir(), 'cloud-agent-runner-filter-'));
  const scriptFile = 'scripts/ci/run-cloud-agent-parts.sh';
  try {
    mkdirSync(join(root, 'scripts', 'ci'), { recursive: true });
    mkdirSync(join(root, 'services', 'cloud-agent-next'), { recursive: true });
    writeFileSync(join(root, 'package.json'), '{"name":"fixture-root","private":true}\n');
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "services/*"\n');
    writeFileSync(
      join(root, 'services', 'cloud-agent-next', 'package.json'),
      '{"name":"cloud-agent-next","private":true}\n'
    );
    const runnerPath = join(root, scriptFile);
    writeFileSync(runnerPath, '#!/usr/bin/env bash\necho one\n');
    const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    const must = (...args) => {
      const result = git(...args);
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    must('init', '-q');
    must('config', 'user.name', 'test');
    must('config', 'user.email', 'test@example.invalid');
    must('add', '-A');
    must('commit', '-qm', 'initial');
    const base = must('rev-parse', 'HEAD');
    writeFileSync(runnerPath, '#!/usr/bin/env bash\necho two\n');
    must('add', '-A');
    must('commit', '-qm', 'runner change');

    const detector = fileURLToPath(new URL('../affected-workspaces.mjs', import.meta.url));
    const detected = spawnSync(process.execPath, [detector, base], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.equal(detected.status, 0, detected.stderr);
    const affected = JSON.parse(detected.stdout);
    assert.equal(affected.base_valid, true);
    assert.equal(affected.full, false);

    for (const eventName of ['pull_request', 'merge_group', 'push']) {
      const filters = evaluateFilters({
        changedFiles: [scriptFile],
        baseValid: true,
        eventName,
      });
      assert.equal(filters.cloud_agent_own, 'true', eventName);
      assert.equal(filters.cloud_agent_next, 'true', eventName);
      assert.equal(filters.cloud_agent_next_targeted_parts, '[]', eventName);
      const plan = planCloudAgentParts({
        eventName,
        baseValid: true,
        own: filters.cloud_agent_own === 'true',
        changed: filters.cloud_agent_next === 'true',
        targetedParts: JSON.parse(filters.cloud_agent_next_targeted_parts),
        targetedFiles: JSON.parse(filters.cloud_agent_next_targeted_files),
        affected,
        labels: [],
      });
      assert.deepEqual(plan.parts, [...CLOUD_AGENT_FULL_PARTS], eventName);
      assert.deepEqual(plan.rows, fullRows, eventName);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function cliEnv(overrides = {}) {
  const env = {
    ...process.env,
    GITHUB_EVENT_NAME: 'pull_request',
    CLOUD_AGENT_OWN: 'false',
    CLOUD_AGENT_NEXT_CHANGED: 'false',
    CLOUD_AGENT_TARGETED_PARTS: '[]',
    CLOUD_AGENT_TARGETED_FILES: '[]',
    CLOUD_AGENT_LABELS: '[]',
    ...overrides,
  };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete env[key];
  }
  return env;
}

test('Cloud Agent planner command line rejects unknown event and missing next-changed flag', () => {
  for (const eventName of [undefined, '', 'schedule', 'PULL_REQUEST']) {
    const result = spawnSync(process.execPath, [plannerScript], {
      input: '{}',
      encoding: 'utf8',
      env: cliEnv({ GITHUB_EVENT_NAME: eventName }),
    });
    assert.notEqual(result.status, 0, `event ${String(eventName)}`);
    assert.match(result.stderr, /GITHUB_EVENT_NAME/, `event ${String(eventName)}`);
  }
  for (const eventName of ['pull_request', 'merge_group', 'push']) {
    const result = spawnSync(process.execPath, [plannerScript], {
      input: '{}',
      encoding: 'utf8',
      env: cliEnv({ GITHUB_EVENT_NAME: eventName }),
    });
    assert.equal(result.status, 0, eventName);
  }
  for (const value of [undefined, '', 'yes', 'TRUE']) {
    const result = spawnSync(process.execPath, [plannerScript], {
      input: '{}',
      encoding: 'utf8',
      env: cliEnv({ CLOUD_AGENT_NEXT_CHANGED: value }),
    });
    assert.notEqual(result.status, 0, `next changed ${String(value)}`);
    assert.match(result.stderr, /CLOUD_AGENT_NEXT_CHANGED/, `next changed ${String(value)}`);
  }
  for (const value of ['true', 'false']) {
    const result = spawnSync(process.execPath, [plannerScript], {
      input: '{}',
      encoding: 'utf8',
      env: cliEnv({ CLOUD_AGENT_NEXT_CHANGED: value }),
    });
    assert.equal(result.status, 0, `next changed ${value}`);
  }
});

test('Cloud Agent planner command line returns the full plan for --full and still rejects schedule', () => {
  const result = spawnSync(process.execPath, [plannerScript, '--full'], {
    input: '{}',
    encoding: 'utf8',
    env: cliEnv({
      GITHUB_EVENT_NAME: 'push',
      CLOUD_AGENT_OWN: 'false',
      CLOUD_AGENT_NEXT_CHANGED: 'false',
      CLOUD_AGENT_TARGETED_PARTS: '["unit-targeted"]',
      CLOUD_AGENT_TARGETED_FILES: '["services/cloud-agent-next/test/unit/example.test.ts"]',
    }),
  });
  assert.equal(result.status, 0, result.stderr);
  const outputs = Object.fromEntries(
    result.stdout
      .trim()
      .split('\n')
      .map(line => {
        const index = line.indexOf('=');
        return [line.slice(0, index), line.slice(index + 1)];
      })
  );
  assert.deepEqual(JSON.parse(outputs.parts), [...CLOUD_AGENT_FULL_PARTS]);
  assert.deepEqual(JSON.parse(outputs.rows), fullRows);
  assert.deepEqual(JSON.parse(outputs.targeted_files), []);
  const unsupported = spawnSync(process.execPath, [plannerScript, '--full'], {
    input: '{}',
    encoding: 'utf8',
    env: cliEnv({ GITHUB_EVENT_NAME: 'schedule' }),
  });
  assert.notEqual(unsupported.status, 0);
  assert.match(unsupported.stderr, /GITHUB_EVENT_NAME/);
});

test('Cloud Agent planner command line fails closed on invalid own flag and affected JSON', () => {
  for (const value of [undefined, '', 'TRUE', 'yes', '1', ' true ']) {
    const result = spawnSync(process.execPath, [plannerScript], {
      input: '{}',
      encoding: 'utf8',
      env: cliEnv({ CLOUD_AGENT_OWN: value }),
    });
    assert.notEqual(result.status, 0, `CLOUD_AGENT_OWN=${String(value)}`);
    assert.match(result.stderr, /CLOUD_AGENT_OWN/, `CLOUD_AGENT_OWN=${String(value)}`);
  }
  for (const value of ['true', 'false']) {
    const result = spawnSync(process.execPath, [plannerScript], {
      input: '{}',
      encoding: 'utf8',
      env: cliEnv({ CLOUD_AGENT_OWN: value }),
    });
    assert.equal(result.status, 0, value);
    assert.match(result.stdout, /^parts=\[/m, value);
  }
  for (const input of ['', '   ', '[]', '"text"', 'null', '42', '{bad']) {
    const result = spawnSync(process.execPath, [plannerScript], {
      input,
      encoding: 'utf8',
      env: cliEnv(),
    });
    assert.notEqual(result.status, 0, JSON.stringify(input));
    assert.match(result.stderr, /affected JSON/i, JSON.stringify(input));
  }
  const valid = spawnSync(process.execPath, [plannerScript], {
    input: '{}',
    encoding: 'utf8',
    env: cliEnv({ CLOUD_AGENT_OWN: 'true' }),
  });
  assert.equal(valid.status, 0);
  assert.match(valid.stdout, /^parts=\[/m);
});

test('Cloud Agent planner step env and stdin select parts end to end', () => {
  const workflow = load(
    readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8')
  );
  const plannerStep = workflow.jobs.changes.steps.find(step => step.id === 'cloud_agent');
  assert.ok(plannerStep, 'planner step exists');
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  const resolveExpression = (expression, { filters, affected, labels }) => {
    const filterMatch = /^\$\{\{\s*steps\.filters\.outputs\.([a-z0-9_]+)\s*\}\}$/.exec(expression);
    if (filterMatch) {
      assert.ok(Object.hasOwn(filters, filterMatch[1]), `filter output ${filterMatch[1]} exists`);
      return filters[filterMatch[1]];
    }
    if (/^\$\{\{\s*steps\.affected\.outputs\.affected\s*\}\}$/.test(expression)) {
      return JSON.stringify(affected);
    }
    if (/^\$\{\{\s*steps\.pr_labels\.outputs\.labels\s*\}\}$/.test(expression)) {
      return JSON.stringify(labels);
    }
    throw new Error(`unsupported planner env expression: ${expression}`);
  };

  const cases = [
    {
      eventName: 'pull_request',
      changedFiles: ['services/cloud-agent-next/src/index.ts'],
      affected: {},
      expectedParts: [...CLOUD_AGENT_FULL_PARTS],
    },
    {
      eventName: 'pull_request',
      changedFiles: ['scripts/ci/match-path-filters.mjs'],
      affected: {},
      expectedParts: [...CLOUD_AGENT_FULL_PARTS],
    },
    {
      eventName: 'pull_request',
      changedFiles: ['packages/db/src/schema.ts'],
      affected: dependencyAll,
      expectedParts: [],
    },
    {
      eventName: 'pull_request',
      changedFiles: ['packages/db/src/schema.ts'],
      affected: dependencyAll,
      labels: ['ci:full'],
      expectedParts: [...CLOUD_AGENT_FULL_PARTS],
    },
    {
      eventName: 'pull_request',
      changedFiles: ['services/cloud-agent-next/test/integration/sandbox-control-v2.test.ts'],
      affected: {},
      expectedParts: ['workers-targeted'],
      expectedFiles: ['services/cloud-agent-next/test/integration/sandbox-control-v2.test.ts'],
    },
    {
      eventName: 'merge_group',
      changedFiles: ['services/git-token-service/src/index.ts'],
      affected: dependencyFull,
      expectedParts: [...CLOUD_AGENT_FULL_PARTS],
    },
    {
      eventName: 'merge_group',
      changedFiles: ['scripts/ci/cloud-agent-plan.mjs'],
      affected: {},
      expectedParts: [...CLOUD_AGENT_FULL_PARTS],
    },
    {
      eventName: 'push',
      changedFiles: ['packages/web-shared/src/lib/example.ts'],
      affected: dependencyUnitShards,
      expectedParts: [...CLOUD_AGENT_UNIT_PARTS],
    },
    {
      eventName: 'push',
      changedFiles: ['apps/web/src/lib/example.ts'],
      affected: dependencyUnitTargeted,
      expectedParts: ['unit-targeted'],
      expectedFiles: [envTest],
      expectedFromTestOnly: true,
    },
  ];
  const root = mkdtempSync(join(tmpdir(), 'cloud-agent-planner-'));
  try {
    let run = 0;
    for (const {
      eventName,
      changedFiles,
      affected,
      labels = [],
      expectedParts,
      expectedFiles,
      expectedFromTestOnly = false,
    } of cases) {
      const filters = evaluateFilters({ changedFiles, baseValid: true, eventName });
      const env = { ...process.env };
      for (const key of [
        'CLOUD_AGENT_OWN',
        'CLOUD_AGENT_NEXT_CHANGED',
        'CLOUD_AGENT_TARGETED_PARTS',
        'CLOUD_AGENT_TARGETED_FILES',
        'CLOUD_AGENT_LABELS',
        'CLOUD_AGENT_LANES',
        'AFFECTED',
      ]) {
        delete env[key];
      }
      for (const [key, expression] of Object.entries(plannerStep.env)) {
        env[key] = resolveExpression(expression, { filters, affected, labels });
      }
      env.GITHUB_EVENT_NAME = eventName;
      run += 1;
      const outputFile = join(root, `output-${run}`);
      writeFileSync(outputFile, '');
      env.GITHUB_OUTPUT = outputFile;
      const result = spawnSync('bash', ['-c', plannerStep.run], {
        cwd: repoRoot,
        input: '',
        encoding: 'utf8',
        env,
      });
      const label = `${eventName} ${changedFiles[0]}`;
      assert.equal(result.status, 0, `${label}: ${result.stderr}`);
      const outputs = Object.fromEntries(
        readFileSync(outputFile, 'utf8')
          .trim()
          .split('\n')
          .map(line => {
            const index = line.indexOf('=');
            return [line.slice(0, index), line.slice(index + 1)];
          })
      );
      assert.deepEqual(JSON.parse(outputs.parts), expectedParts, label);
      assert.deepEqual(JSON.parse(outputs.rows), expectedRows(expectedParts), label);
      assert.deepEqual(JSON.parse(outputs.targeted_files), expectedFiles ?? [], label);
      assert.equal(outputs.targeted_from_test_only, String(expectedFromTestOnly), label);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Cloud Agent planner step fails when the planner writes no parts or rows line', () => {
  const workflow = load(
    readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8')
  );
  const plannerStep = workflow.jobs.changes.steps.find(step => step.id === 'cloud_agent');
  assert.ok(plannerStep, 'planner step exists');
  const root = mkdtempSync(join(tmpdir(), 'cloud-agent-planner-silent-'));
  try {
    mkdirSync(join(root, 'scripts', 'ci'), { recursive: true });
    const outputFile = join(root, 'output');
    for (const [name, body, pattern] of [
      ['prints nothing', '', /wrote no parts line/],
      [
        'prints other outputs only',
        "process.stdout.write('targeted_files=[]\\n');\n",
        /wrote no parts line/,
      ],
      [
        'prints parts without rows',
        "process.stdout.write('parts=[]\\ntargeted_files=[]\\ntargeted_from_test_only=false\\n');\n",
        /wrote no rows line/,
      ],
    ]) {
      writeFileSync(join(root, 'scripts', 'ci', 'cloud-agent-plan.mjs'), body);
      writeFileSync(outputFile, '');
      const result = spawnSync('bash', ['-c', plannerStep.run], {
        cwd: root,
        input: '',
        encoding: 'utf8',
        env: { ...process.env, AFFECTED: '{}', GITHUB_OUTPUT: outputFile },
      });
      assert.notEqual(result.status, 0, name);
      assert.match(result.stderr, pattern, name);
      assert.equal(readFileSync(outputFile, 'utf8'), '', name);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ci:full pull request label selects every Agent part', () => {
  const dependencyOnly = selectionFor({
    changedFiles: ['packages/db/src/schema.ts'],
    eventName: 'pull_request',
    affected: dependencyAll,
    labels: [],
  });
  assert.deepEqual(dependencyOnly.parts, []);
  assert.deepEqual(dependencyOnly.rows, []);

  const labeled = selectionFor({
    changedFiles: ['packages/db/src/schema.ts'],
    eventName: 'pull_request',
    affected: dependencyAll,
    labels: ['ci:full'],
  });
  assert.deepEqual(labeled.parts, [...CLOUD_AGENT_FULL_PARTS]);
  assert.deepEqual(labeled.rows, fullRows);
  assert.deepEqual(labeled.targetedFiles, []);

  const labeledLeaf = selectionFor({
    changedFiles: ['services/cloud-agent-next/test/integration/sandbox-control-v2.test.ts'],
    eventName: 'pull_request',
    affected: {},
    labels: ['ci:full'],
  });
  assert.deepEqual(labeledLeaf.parts, [...CLOUD_AGENT_FULL_PARTS]);
  assert.deepEqual(labeledLeaf.rows, fullRows);

  const mergeGroup = selectionFor({
    changedFiles: ['packages/web-shared/src/lib/example.ts'],
    eventName: 'merge_group',
    affected: dependencyUnitShards,
    labels: ['ci:full'],
  });
  assert.deepEqual(mergeGroup.parts, [...CLOUD_AGENT_UNIT_PARTS]);
  assert.deepEqual(mergeGroup.rows, [...CLOUD_AGENT_UNIT_PARTS]);

  const push = selectionFor({
    changedFiles: ['apps/web/src/lib/example.ts'],
    eventName: 'push',
    affected: dependencyUnitTargeted,
    labels: ['ci:full'],
  });
  assert.deepEqual(push.parts, ['unit-targeted']);
  assert.deepEqual(push.rows, ['unit-targeted']);
  assert.deepEqual(push.targetedFiles, [envTest]);
  assert.equal(push.targetedFromTestOnly, true);
});

test('ci:full label falls back to event labels when the lookup fails', () => {
  const workflow = load(
    readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8')
  );
  const step = workflow.jobs.changes.steps.find(candidate => candidate.id === 'pr_labels');
  assert.ok(step, 'pull request label step exists');
  assert.equal(step.if, "github.event_name == 'pull_request'");
  assert.ok(!String(workflow.on.pull_request?.types ?? '').includes('labeled'));

  const root = mkdtempSync(join(tmpdir(), 'cloud-agent-labels-'));
  try {
    const bin = join(root, 'bin');
    const calls = join(root, 'calls.log');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'curl'),
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(calls)}
out=""
want=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2;;
    -w) want="$2"; shift 2;;
    *) shift;;
  esac
done
if [ -n "$out" ]; then printf '%s' "$FAKE_CURL_BODY" > "$out"; fi
if [ -n "$want" ]; then printf '%s' "\${FAKE_CURL_HTTP_STATUS:-000}"; fi
exit "\${FAKE_CURL_EXIT:-0}"
`
    );
    chmodSync(join(bin, 'curl'), 0o755);
    let run = 0;
    const runStep = ({ body = '[]', httpStatus = 200, exitCode = 0, eventLabels = [] }) => {
      run += 1;
      writeFileSync(calls, '');
      const outputFile = join(root, `output-${run}`);
      writeFileSync(outputFile, '');
      const result = spawnSync('bash', ['-c', step.run], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GH_TOKEN: 'test-token',
          REPO: 'Kilo-Org/cloud',
          PR_NUMBER: '42',
          EVENT_LABELS: JSON.stringify(eventLabels),
          GITHUB_OUTPUT: outputFile,
          FAKE_CURL_BODY: body,
          FAKE_CURL_HTTP_STATUS: String(httpStatus),
          FAKE_CURL_EXIT: String(exitCode),
        },
      });
      const output = readFileSync(outputFile, 'utf8');
      const match = /^labels=(.*)$/m.exec(output);
      const callLines = readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean);
      return {
        status: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
        labels: match ? JSON.parse(match[1]) : null,
        calls: callLines,
      };
    };

    const assertOneSourceLine = (result, expected) => {
      const lines = result.stdout.trim().split('\n');
      assert.equal(lines.length, 1, result.stdout);
      assert.equal(lines[0], expected);
      assert.ok(!result.stdout.includes('test-token'));
      assert.ok(!result.stderr.includes('test-token'));
    };

    const live = runStep({
      body: JSON.stringify([{ name: 'ci:full' }, { name: 'bug' }]),
      httpStatus: 200,
      eventLabels: [{ name: 'other' }],
    });
    assert.equal(live.status, 0);
    assert.deepEqual(live.labels, ['ci:full', 'bug']);
    assert.equal(live.calls.length, 1);
    assert.match(live.calls[0], /\/repos\/Kilo-Org\/cloud\/issues\/42\/labels/);
    assertOneSourceLine(live, 'labels: api');
    assert.ok(!live.stdout.includes('bug'));

    const failed = runStep({
      httpStatus: 403,
      eventLabels: [{ name: 'ci:full' }],
    });
    assert.equal(failed.status, 0);
    assert.deepEqual(failed.labels, ['ci:full']);
    assertOneSourceLine(failed, 'labels: event payload (api status 403)');

    const malformed = runStep({
      body: 'not-json',
      httpStatus: 200,
      eventLabels: [{ name: 'other' }],
    });
    assert.equal(malformed.status, 0);
    assert.deepEqual(malformed.labels, ['other']);
    assertOneSourceLine(malformed, 'labels: event payload (api status 200 invalid response)');

    const wrongShape = runStep({
      body: JSON.stringify({ message: 'forbidden' }),
      httpStatus: 200,
      eventLabels: [{ name: 'ci:full' }],
    });
    assert.equal(wrongShape.status, 0);
    assert.deepEqual(wrongShape.labels, ['ci:full']);
    assertOneSourceLine(wrongShape, 'labels: event payload (api status 200 invalid response)');
    assert.ok(!wrongShape.stdout.includes('forbidden'));

    const empty = runStep({ httpStatus: '000', exitCode: 7, eventLabels: [] });
    assert.equal(empty.status, 0);
    assert.deepEqual(empty.labels, []);
    assertOneSourceLine(empty, 'labels: event payload (api status 000)');

    const authoritativeEmpty = runStep({
      body: '[]',
      httpStatus: 200,
      eventLabels: [{ name: 'ci:full' }],
    });
    assert.equal(authoritativeEmpty.status, 0);
    assert.deepEqual(authoritativeEmpty.labels, []);
    assertOneSourceLine(authoritativeEmpty, 'labels: api');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('full expansion is unchanged', () => {
  const expectedFullParts = [
    ...Array.from({ length: 8 }, (_, index) => `unit-${index + 1}`),
    ...Array.from({ length: 96 }, (_, index) => `workers-${index + 1}`),
    'wrapper-process',
    ...Array.from({ length: 8 }, (_, index) => `wrapper-other-${index + 1}`),
    'other',
    ...Array.from({ length: 3 }, (_, index) => `other-pg-${index + 1}`),
  ];
  assert.deepEqual([...CLOUD_AGENT_FULL_PARTS], expectedFullParts);
  assert.equal(CLOUD_AGENT_FULL_PARTS.length, 117);
  assert.equal(isValidCloudAgentParts(CLOUD_AGENT_FULL_PARTS), true);
  assert.equal(isValidCloudAgentParts(['unit-1', 'unit-1']), false);
  assert.equal(isValidCloudAgentParts(['unit-1', 'not-a-part']), false);

  const workflow = load(
    readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8')
  );
  const job = workflow.jobs['cloud-agent-next'];
  assert.equal(
    job.if,
    "(vars.CI_LEGACY_GHA_SHARDS == 'true' || needs.changes.outputs.force_full == 'true') && needs.changes.outputs.cloud_agent_next_rows != '[]'"
  );
  assert.equal(
    job.strategy.matrix.part,
    '${{ fromJSON(needs.changes.outputs.cloud_agent_next_rows) }}'
  );
  assert.equal(job.name, 'cloud-agent-next (${{ matrix.part }})');
  assert.equal(fullRows.length, 116);
  assert.equal(new Set(logicalPartsFromRows(fullRows)).size, 117);
  assert.deepEqual(
    [...new Set(logicalPartsFromRows(fullRows))].sort(),
    [...CLOUD_AGENT_FULL_PARTS].sort()
  );

  const runner = job.steps.find(step => step.name === 'Run Cloud Agent parts');
  assert.ok(runner, 'one shared row runner step exists');
  assert.equal(runner.run, 'exec bash scripts/ci/run-cloud-agent-parts.sh');
  assert.equal(runner.env.ROW, '${{ matrix.part }}');
  const plannerStep = workflow.jobs.changes.steps.find(step => step.id === 'cloud_agent');
  assert.ok(plannerStep, 'planner step exists');
  assert.equal(plannerStep.env.CLOUD_AGENT_LANES, undefined);
  assert.equal(
    runner.env.TARGETED_FILES,
    '${{ needs.changes.outputs.cloud_agent_next_targeted_files }}'
  );
  assert.equal(
    runner.env.TARGETED_FROM_TEST_ONLY,
    '${{ needs.changes.outputs.cloud_agent_next_targeted_from_test_only }}'
  );
  assert.ok(
    !job.steps.some(step =>
      [
        'Run cloud-agent-next unit tests',
        'Run cloud-agent-next Workers tests',
        'Run the other wrapper tests',
        'Run Cloud Agent Postgres aggregate tests',
      ].includes(step.name)
    ),
    'family loops are not duplicated as workflow steps'
  );
  const runnerScript = readFileSync(new URL('./run-cloud-agent-parts.sh', import.meta.url), 'utf8');
  for (const command of [
    'pnpm --filter cloud-agent-next typecheck:fake-llm',
    'pnpm --filter cloud-agent-next test --shard="$SHARD/8"',
    'pnpm --filter cloud-agent-next run test:integration --shard="$SHARD/${CLOUD_AGENT_WORKERS_SHARD_COUNT:-64}"',
    'pnpm --filter cloud-agent-next test:aws-runtime-bundle',
    'pnpm --filter cloud-agent-next test:aws-templates',
    'pnpm --filter cloud-agent-next test:checkers',
    'pnpm --filter cloud-agent-next check:duplication',
    'bun test ./src/control-plane/process.test.ts',
    'NODE_ENV=development pnpm drizzle migrate',
    'pnpm --filter cloud-agent-next test:postgres --shard="$SHARD/3"',
    'bun install --production',
    'bun run build.ts --install-dir "$build_dir/bin"',
    "find src -name '*.test.ts' ! -name 'process.test.ts'",
    'awk -v shard="$SHARD" \'(NR - 1) % 8 == shard - 1\'',
    'TMPDIR="$file_tmp" bun test "$file"',
    '"$repo_root/scripts/ci/cloud-agent-plan.mjs" --validate-row "$row"',
  ]) {
    assert.ok(runnerScript.includes(command), `shared runner contains ${command}`);
  }
});

test('planner row validator rejects non-arrays, malformed rows, and duplicate logical parts', () => {
  assert.equal(isValidCloudAgentRows([]), true);
  assert.equal(isValidCloudAgentRows(['workers-81+workers-82', 'unit-1']), true);
  assert.equal(
    isValidCloudAgentRows(['workers-47|workers-42', 'workers-81+workers-82|workers-21']),
    true
  );
  assert.equal(isValidCloudAgentRows(['unit-2+unit-3+unit-8', 'other-pg-3', 'other']), true);
  for (const input of [
    '',
    { length: 0 },
    null,
    undefined,
    0,
    42,
    'workers-1',
    { 0: 'workers-1', length: 1 },
    ['workers-1', null],
    [['workers-1']],
    [{}],
    [{ members: ['workers-1'] }],
    ['workers-1+workers-1'],
    ['workers-44+workers-2'],
    ['unit-1+workers-2'],
    ['workers-1+workers-2+workers-3'],
    ['workers-97'],
    ['other+unit-1'],
    ['workers-1', 'workers-1'],
    ['workers-81+workers-82', 'workers-81'],
    ['workers-81+workers-82', 'workers-82'],
    ['workers-81+workers-82', 'workers-82+workers-84'],
    ['workers-47|workers-42', 'workers-47'],
    ['workers-47|workers-42', 'workers-42'],
    ['workers-47|workers-42', 'workers-42|workers-21'],
    ['workers-81+workers-82|workers-83', 'workers-82'],
    ['workers-81+workers-82|workers-83', 'workers-83'],
  ]) {
    assert.equal(
      isValidCloudAgentRows(input),
      false,
      typeof input === 'string' ? JSON.stringify(input) : JSON.stringify(input ?? String(input))
    );
  }
  for (const [row, valid] of [
    ['workers-81+workers-82', true],
    ['unit-2+unit-3+unit-8', true],
    ['unit-targeted', true],
    ['other', true],
    ['workers-81+workers-83', true],
    ['unit-targeted+unit-1', false],
    ['unit-1+unit-targeted', false],
    ['workers-82+workers-84', true],
    ['unit-1+workers-2', false],
    ['', false],
  ]) {
    const result = spawnSync(process.execPath, [plannerScript, '--validate-row', row], {
      encoding: 'utf8',
    });
    assert.equal(result.status === 0, valid, `${JSON.stringify(row)}: ${result.stderr}`);
  }
});

test('cloud-agent-next full plan exposes 116 physical rows for 117 logical obligations', () => {
  const plan = planCloudAgentParts({
    eventName: 'merge_group',
    baseValid: true,
    own: false,
    changed: true,
    affected: {},
  });
  assert.deepEqual(plan.rows, fullRows);
  assert.equal(plan.rows.length, 116);
  assert.deepEqual(new Set(plan.rows).size, 116);
  assert.deepEqual(logicalPartsFromRows(plan.rows).sort(), [...CLOUD_AGENT_FULL_PARTS].sort());
  assert.equal(new Set(logicalPartsFromRows(plan.rows)).size, 117);
});

test('partial cloud-agent-next selections never widen a pair partner', () => {
  for (const [targetedParts, targetedRows] of [
    [['workers-2'], ['workers-2']],
    [
      ['workers-2', 'workers-1'],
      ['workers-1', 'workers-2'],
    ],
    [
      ['workers-4', 'workers-1', 'workers-3'],
      ['workers-1', 'workers-3', 'workers-4'],
    ],
    [
      ['unit-1', 'unit-2', 'unit-5'],
      ['unit-1', 'unit-2', 'unit-5'],
    ],
    [
      ['unit-targeted', 'wrapper-targeted'],
      ['unit-targeted', 'wrapper-targeted'],
    ],
    [
      ['other-pg-1', 'other-pg-2', 'other-pg-3'],
      ['other-pg-1', 'other-pg-2', 'other-pg-3'],
    ],
    [
      ['wrapper-other-8', 'wrapper-other-7'],
      ['wrapper-other-7', 'wrapper-other-8'],
    ],
    [
      ['workers-47', 'workers-48', 'wrapper-process', 'other'],
      ['workers-47', 'workers-48', 'wrapper-process', 'other'],
    ],
  ]) {
    const result = spawnSync(process.execPath, [plannerScript], {
      input: '{}',
      encoding: 'utf8',
      env: cliEnv({
        GITHUB_EVENT_NAME: 'push',
        CLOUD_AGENT_TARGETED_PARTS: JSON.stringify(targetedParts),
      }),
    });
    assert.equal(result.status, 0, result.stderr);
    const rowsLine = /^rows=(.*)$/m.exec(result.stdout);
    assert.ok(rowsLine, `rows output for ${targetedParts.join(',')}`);
    assert.deepEqual(JSON.parse(rowsLine[1]), targetedRows, targetedParts.join(','));
    const partsLine = /^parts=(.*)$/m.exec(result.stdout);
    assert.deepEqual(JSON.parse(partsLine[1]), targetedParts, targetedParts.join(','));
  }
});

test('Cloud Agent planner command line validates CLOUD_AGENT_LANES and selects laned rows only for pull_request and merge_group', () => {
  const parseOutputs = stdout =>
    Object.fromEntries(
      stdout
        .trim()
        .split('\n')
        .map(line => {
          const index = line.indexOf('=');
          return [line.slice(0, index), line.slice(index + 1)];
        })
    );
  const run = (args, overrides = {}) =>
    spawnSync(process.execPath, [plannerScript, ...args], {
      input: '{}',
      encoding: 'utf8',
      env: cliEnv(overrides),
    });

  const absent = run([], {
    CLOUD_AGENT_LANES: undefined,
    CLOUD_AGENT_OWN: 'true',
  });
  assert.equal(absent.status, 0, absent.stderr);
  const absentRows = JSON.parse(parseOutputs(absent.stdout).rows);
  assert.deepEqual(absentRows, fullRows);
  assert.ok(absentRows.every(row => !row.includes('|')));

  for (const args of [[], ['--full']]) {
    for (const value of ['', 'TRUE', 'FALSE', 'yes', 'on', '1', '0', ' true ', 'false ']) {
      const result = run(args, {
        CLOUD_AGENT_LANES: value,
        CLOUD_AGENT_OWN: 'true',
      });
      const label = JSON.stringify({ args, value });
      assert.notEqual(result.status, 0, label);
      assert.match(result.stderr, /CLOUD_AGENT_LANES/, label);
    }
  }

  const falseResult = run([], {
    CLOUD_AGENT_LANES: 'false',
    CLOUD_AGENT_OWN: 'true',
  });
  assert.equal(falseResult.status, 0, falseResult.stderr);
  const falseRows = JSON.parse(parseOutputs(falseResult.stdout).rows);
  assert.deepEqual(falseRows, fullRows);
  assert.ok(falseRows.every(row => !row.includes('|')));

  for (const scenario of [
    {
      label: 'pull_request',
      overrides: {
        GITHUB_EVENT_NAME: 'pull_request',
        CLOUD_AGENT_OWN: 'true',
        CLOUD_AGENT_LANES: 'true',
      },
    },
    {
      label: 'merge_group',
      overrides: {
        GITHUB_EVENT_NAME: 'merge_group',
        CLOUD_AGENT_NEXT_CHANGED: 'true',
        CLOUD_AGENT_LANES: 'true',
      },
    },
  ]) {
    const result = run([], scenario.overrides);
    assert.equal(result.status, 0, `${scenario.label}: ${result.stderr}`);
    const outputs = parseOutputs(result.stdout);
    const parts = JSON.parse(outputs.parts);
    const rows = JSON.parse(outputs.rows);
    assert.deepEqual(parts, [...CLOUD_AGENT_FULL_PARTS], scenario.label);
    assert.equal(isValidCloudAgentRows(rows), true, scenario.label);
    assert.deepEqual(
      rows,
      packCloudAgentParts(CLOUD_AGENT_FULL_PARTS, { lanes: true }),
      scenario.label
    );
    assert.ok(
      rows.some(row => row.includes('|')),
      scenario.label
    );
    assert.ok(rows.length < fullRows.length, scenario.label);
    assert.deepEqual(
      [...logicalPartsFromRows(rows)].sort(),
      [...CLOUD_AGENT_FULL_PARTS].sort(),
      scenario.label
    );
  }

  for (const scenario of [
    {
      label: 'push',
      args: [],
      overrides: {
        GITHUB_EVENT_NAME: 'push',
        CLOUD_AGENT_NEXT_CHANGED: 'true',
        CLOUD_AGENT_LANES: 'true',
      },
    },
    {
      label: 'full',
      args: ['--full'],
      overrides: {
        GITHUB_EVENT_NAME: 'pull_request',
        CLOUD_AGENT_OWN: 'true',
        CLOUD_AGENT_LANES: 'true',
      },
    },
  ]) {
    const result = run(scenario.args, scenario.overrides);
    assert.equal(result.status, 0, `${scenario.label}: ${result.stderr}`);
    const rows = JSON.parse(parseOutputs(result.stdout).rows);
    assert.deepEqual(rows, fullRows, scenario.label);
    assert.ok(
      rows.every(row => !row.includes('|')),
      scenario.label
    );
  }
});

test('full planner CLI emits 116 physical rows covering 117 logical obligations', () => {
  const result = spawnSync(process.execPath, [plannerScript], {
    input: '{}',
    encoding: 'utf8',
    env: cliEnv({
      GITHUB_EVENT_NAME: 'merge_group',
      CLOUD_AGENT_NEXT_CHANGED: 'true',
    }),
  });
  assert.equal(result.status, 0, result.stderr);
  const outputs = Object.fromEntries(
    result.stdout
      .trim()
      .split('\n')
      .map(line => {
        const index = line.indexOf('=');
        return [line.slice(0, index), line.slice(index + 1)];
      })
  );
  const parts = JSON.parse(outputs.parts);
  const rows = JSON.parse(outputs.rows);
  assert.equal(parts.length, 117);
  assert.equal(rows.length, 116);
  assert.deepEqual(rows, fullRows);
  assert.equal(new Set(rows).size, 116);
  const logical = logicalPartsFromRows(rows);
  assert.equal(logical.length, 117);
  assert.equal(new Set(logical).size, 117);
  assert.deepEqual([...logical].sort(), [...CLOUD_AGENT_FULL_PARTS].sort());
});

test('duration packing covers each part once within the cap and its family', () => {
  for (const part of CLOUD_AGENT_FULL_PARTS) {
    assert.equal(typeof CLOUD_AGENT_PART_SECONDS[part], 'number', `${part} has a measured weight`);
    assert.ok(CLOUD_AGENT_PART_SECONDS[part] > 0, `${part} weight is positive`);
  }
  assert.equal(cloudAgentPartSeconds('workers-47'), CLOUD_AGENT_PART_SECONDS['workers-47']);
  assert.equal(cloudAgentPartSeconds('unit-targeted'), CLOUD_AGENT_DEFAULT_PART_SECONDS);
  assert.equal(cloudAgentPartSeconds('not-a-part'), CLOUD_AGENT_DEFAULT_PART_SECONDS);

  const selections = [
    [...CLOUD_AGENT_FULL_PARTS],
    [...CLOUD_AGENT_UNIT_PARTS],
    ['workers-47', 'workers-2', 'workers-44', 'workers-42', 'other-pg-2'],
    ['unit-6', 'unit-1', 'wrapper-other-6', 'wrapper-other-7', 'wrapper-other-8', 'other'],
  ];
  for (const parts of selections) {
    const rows = packCloudAgentParts(parts);
    assert.deepEqual(packCloudAgentParts(parts), rows, 'packing is deterministic');
    assert.deepEqual(
      packCloudAgentParts([...parts].reverse()),
      rows,
      'packing does not depend on input order'
    );
    assert.deepEqual(
      [...logicalPartsFromRows(rows)].sort(),
      [...parts].sort(),
      'each selected part appears exactly once'
    );
    assert.ok(rows.length <= parts.length, 'packing never exceeds single rows');
    assert.equal(isValidCloudAgentRows(rows), true);
    for (const row of rows) {
      const members = row.split(/[+|]/);
      if (members.length > 1) {
        const families = new Set(
          members.map(part => /^(unit|workers|wrapper-other)-\d+$/.exec(part)?.[1])
        );
        assert.equal(families.size, 1, `${row} stays inside one family`);
        assert.ok(!families.has(undefined), `${row} members are numeric shards`);
        const target = families.has('wrapper-other')
          ? CLOUD_AGENT_WRAPPER_PACK_TARGET_SECONDS
          : CLOUD_AGENT_PACK_TARGET_SECONDS;
        assert.ok(
          cloudAgentRowSeconds(row) <= target,
          `${row} stays within its family pairing target`
        );
      }
    }
  }

  assert.deepEqual([...CLOUD_AGENT_FULL_ROWS], fullRows);
  // Every worker shard includes Vitest startup and runs solo; the heaviest
  // worker shard (47s) sets the full-plan ceiling above wrapper-other-2 (42s).
  assert.equal(Math.max(...fullRows.map(row => cloudAgentRowSeconds(row))), 47);
  assert.ok(
    fullRows.every(row => {
      const members = row.split('+');
      if (members.length === 1) return true;
      const target = row.startsWith('wrapper-other-')
        ? CLOUD_AGENT_WRAPPER_PACK_TARGET_SECONDS
        : CLOUD_AGENT_PACK_TARGET_SECONDS;
      return cloudAgentRowSeconds(row) <= target;
    }),
    'every multi-part row stays within its family pairing target'
  );
  assert.ok(
    fullRows.every(row => !row.startsWith('other-pg-') || !row.includes('+')),
    'the Postgres parts keep their own service rows'
  );
  assert.equal(cloudAgentRowSeconds('workers-1+workers-2+workers-3'), Number.POSITIVE_INFINITY);
});

test('wrapper-other packs into seven rows under its 35s target', () => {
  assert.equal(CLOUD_AGENT_WRAPPER_PACK_TARGET_SECONDS, 35);
  assert.equal(CLOUD_AGENT_PACK_TARGET_SECONDS, 22);
  const wrapperParts = CLOUD_AGENT_FULL_PARTS.filter(part => part.startsWith('wrapper-other-'));
  const rows = packCloudAgentParts(wrapperParts);
  assert.equal(rows.length, 7);
  assert.ok(rows.includes('wrapper-other-2'), 'wrapper-other-2 runs solo');
  assert.ok(rows.includes('wrapper-other-7'), 'wrapper-other-7 runs solo');
  assert.ok(rows.includes('wrapper-other-8'), 'wrapper-other-8 runs solo');
  assert.ok(!rows.includes('wrapper-other-7+wrapper-other-8'), '7 and 8 never share a row');
  for (const row of rows) {
    if (!row.includes('+')) continue;
    assert.ok(
      cloudAgentRowSeconds(row) <= CLOUD_AGENT_WRAPPER_PACK_TARGET_SECONDS,
      `${row} stays at or under the wrapper-other target`
    );
  }
  assert.deepEqual([...logicalPartsFromRows(rows)].sort(), [...wrapperParts].sort());
});

test('laned packing partitions worker shards into two capped lanes', () => {
  const rows = packCloudAgentParts(CLOUD_AGENT_FULL_PARTS, { lanes: true });
  assert.equal(isValidCloudAgentRows(rows), true);
  assert.deepEqual(
    [...logicalPartsFromRows(rows)].sort(),
    [...CLOUD_AGENT_FULL_PARTS].sort(),
    'every logical part appears exactly once'
  );
  const laned = rows.filter(row => row.includes('|'));
  assert.ok(laned.length > 0, 'worker rows carry lanes');
  assert.ok(
    rows.length < fullRows.length,
    `laned rows ${rows.length} < sequential ${fullRows.length}`
  );
  for (const row of rows) {
    const lanes = row.split('|');
    const capped = lanes.filter(lane => lane.split('+').length > 1);
    const target = row.startsWith('wrapper-other-')
      ? CLOUD_AGENT_WRAPPER_PACK_TARGET_SECONDS
      : CLOUD_AGENT_PACK_TARGET_SECONDS;
    assert.ok(
      capped.length === 0 || cloudAgentRowSeconds(row) <= target,
      `${row} longest multi-part lane within its family pairing target`
    );
    if (row.includes('|'))
      assert.ok(
        row.split(/[+|]/).every(part => part.startsWith('workers-')),
        `${row} lanes only worker shards`
      );
  }
  for (const row of [
    'workers-1|workers-2|workers-3',
    'unit-1|unit-2',
    'workers-1|unit-1',
    'workers-1+workers-2+workers-3|workers-4',
    'workers-2|workers-2',
    'workers-1|',
  ])
    assert.equal(isValidCloudAgentRows([row]), false, row);
  assert.equal(
    cloudAgentRowSeconds('workers-47|workers-42'),
    Math.max(CLOUD_AGENT_PART_SECONDS['workers-47'], CLOUD_AGENT_PART_SECONDS['workers-42'])
  );
});

// A pid file can exist before its content lands; only a positive integer
// counts as "the stub is running", and only positive pids may be signalled.
async function waitForStubPid(dir, shard) {
  const deadline = Date.now() + 15000;
  for (;;) {
    try {
      const pid = Number(readFileSync(join(dir, `pid-${shard}`), 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) return pid;
    } catch {
      /* not started yet */
    }
    assert.ok(Date.now() < deadline, `lane ${shard} stub never started`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}
function pidAlive(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = stat.lastIndexOf(')');
    if (closeParen !== -1 && stat[closeParen + 2] === 'Z') return false;
  } catch {
    /* /proc is unavailable or the process is gone */
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidGone(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (pidAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return true;
}

const OTHER_CHECK_KEYS = [
  'typecheck:fake-llm',
  'build-wrapper-bundles',
  'test:aws-runtime-bundle',
  'test:aws-templates',
  'test:checkers',
  'check:duplication',
];

function otherRunnerFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-agent-other-checks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  const runnerTemp = join(dir, 'runner-temp');
  mkdirSync(bin, { recursive: true });
  mkdirSync(runnerTemp, { recursive: true });
  const waitForPeers = [
    'touch "$STUB_DIR/started-$key"',
    'n=0',
    'while [ "$n" -lt 1000 ]; do',
    '  count=0',
    '  for marker in "$STUB_DIR"/started-*; do',
    '    [ -e "$marker" ] && count=$((count + 1))',
    '  done',
    '  [ "$count" -ge 6 ] && break',
    '  sleep 0.01',
    '  n=$((n + 1))',
    'done',
  ];
  const runCheck = [
    'case "${STUB_SLEEP:-}" in',
    '  "") ;;',
    '  *)',
    '    sleep 30 &',
    '    child=$!',
    '    echo "$child" > "$STUB_DIR/grandchild-$key"',
    '    echo $$ > "$STUB_DIR/pid-$key"',
    '    wait "$child"',
    '    exit 0',
    '    ;;',
    'esac',
    ...waitForPeers,
  ];
  writeFileSync(
    join(bin, 'pnpm'),
    [
      '#!/usr/bin/env bash',
      'set -u',
      'key=""',
      'case "$*" in',
      '  *typecheck:fake-llm*) key="typecheck:fake-llm" ;;',
      '  *test:aws-runtime-bundle*) key="test:aws-runtime-bundle" ;;',
      '  *test:aws-templates*) key="test:aws-templates" ;;',
      '  *test:checkers*) key="test:checkers" ;;',
      '  *check:duplication*) key="check:duplication" ;;',
      'esac',
      'if [ -z "$key" ]; then echo "unexpected pnpm args: $*" >&2; exit 64; fi',
      'echo "start $(date +%s%N)" >> "$STUB_DIR/log-$key"',
      'echo "stdout-$key"',
      'echo "stderr-$key" >&2',
      ...runCheck,
      'echo "end $(date +%s%N)" >> "$STUB_DIR/log-$key"',
      'if [ "${STUB_FAIL_CHECK:-}" = "$key" ]; then exit "${STUB_FAIL_CODE:-7}"; fi',
      'exit 0',
      '',
    ].join('\n')
  );
  chmodSync(join(bin, 'pnpm'), 0o755);
  writeFileSync(
    join(bin, 'bun'),
    [
      '#!/usr/bin/env bash',
      'set -u',
      'key="build-wrapper-bundles"',
      'case "${1:-}:${2:-}" in',
      '  install:--production)',
      '    echo "start $(date +%s%N)" >> "$STUB_DIR/log-$key"',
      '    echo "stdout-$key"',
      '    echo "stderr-$key" >&2',
      '    mkdir -p node_modules/@sentry',
      '    printf "%s\\n" "$PWD" > "$STUB_DIR/build-workdir"',
      ...runCheck,
      '    ;;',
      '  run:build.ts)',
      '    case "$*" in *" --install-dir "*) ;; *) echo "missing install dir" >&2; exit 65 ;; esac',
      '    echo "end $(date +%s%N)" >> "$STUB_DIR/log-$key"',
      '    ;;',
      '  *) echo "unexpected bun args: $*" >&2; exit 66 ;;',
      'esac',
      'exit 0',
      '',
    ].join('\n')
  );
  chmodSync(join(bin, 'bun'), 0o755);
  const summary = join(dir, 'summary.md');
  const script = fileURLToPath(new URL('./run-cloud-agent-parts.sh', import.meta.url));
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  const env = extra => {
    const value = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      TMPDIR: dir,
      RUNNER_TEMP: runnerTemp,
      GITHUB_WORKSPACE: repoRoot,
      GITHUB_STEP_SUMMARY: summary,
      STUB_DIR: dir,
      ...extra,
    };
    delete value.CLOUD_AGENT_LANES_ACTIVE;
    delete value.CLOUD_AGENT_VITE_CACHE_SUFFIX;
    delete value.CLOUD_AGENT_ROW_DISPLAY;
    return value;
  };
  const log = key => readFileSync(join(dir, `log-${key}`), 'utf8');
  const buildWorkdir = () => readFileSync(join(dir, 'build-workdir'), 'utf8').trim();
  return { dir, summary, script, repoRoot, env, log, buildWorkdir };
}

test('other runner runs all six checks in parallel with deterministic attributed output', async t => {
  const f = otherRunnerFixture(t);
  const result = spawnSync('bash', [f.script], {
    cwd: f.repoRoot,
    encoding: 'utf8',
    env: f.env({ ROW: 'other' }),
    timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr);
  const intervals = OTHER_CHECK_KEYS.map(key => {
    const log = f.log(key);
    const start = BigInt(/^start (\d+)/m.exec(log)[1]);
    const end = BigInt(/^end (\d+)/m.exec(log)[1]);
    assert.ok(start < end, key);
    return { start, end };
  });
  const latestStart = intervals.reduce(
    (latest, { start }) => (start > latest ? start : latest),
    intervals[0].start
  );
  const earliestEnd = intervals.reduce(
    (earliest, { end }) => (end < earliest ? end : earliest),
    intervals[0].end
  );
  assert.ok(latestStart < earliestEnd, 'all six checks overlapped in time');
  let previous = -1;
  for (const key of OTHER_CHECK_KEYS) {
    const header = `Cloud Agent other check ${key}: passed in `;
    const headerIndex = result.stdout.indexOf(header);
    assert.ok(headerIndex > previous, `${key} header appears in declared order`);
    previous = headerIndex;
    const blockStart = result.stdout.indexOf(`----- begin ${key} output -----`);
    const blockEnd = result.stdout.indexOf(`----- end ${key} output -----`);
    assert.ok(blockStart > headerIndex && blockEnd > blockStart, `${key} output block present`);
    const block = result.stdout.slice(blockStart, blockEnd);
    assert.ok(block.includes(`stdout-${key}`), `${key} stdout attributed`);
    assert.ok(block.includes(`stderr-${key}`), `${key} stderr attributed`);
    for (const other of OTHER_CHECK_KEYS) {
      if (other === key) continue;
      assert.ok(!block.includes(`stdout-${other}`), `${other} output stays out of ${key}`);
      assert.ok(!block.includes(`stderr-${other}`), `${other} error stays out of ${key}`);
    }
  }
  assert.match(
    readFileSync(f.summary, 'utf8'),
    /\| cloud-agent-next \(other\) \| `other` \| passed \|/
  );
  const buildDir = dirname(f.buildWorkdir());
  assert.ok(
    buildDir.startsWith(join(f.dir, 'runner-temp', 'wrapper-build.')),
    `wrapper build uses RUNNER_TEMP: ${buildDir}`
  );
  assert.equal(existsSync(buildDir), false, 'wrapper build temp directory is removed');
  assert.deepEqual(
    readdirSync(join(f.dir, 'runner-temp')),
    [],
    'runner temp keeps no wrapper build directory'
  );
  assert.deepEqual(
    readdirSync(f.dir).filter(name => name.startsWith('cloud-agent-other-')),
    [],
    'scoped temp directory is removed'
  );
});

test('other runner waits for every check and preserves the failing exit status', async t => {
  const f = otherRunnerFixture(t);
  const result = spawnSync('bash', [f.script], {
    cwd: f.repoRoot,
    encoding: 'utf8',
    env: f.env({ ROW: 'other', STUB_FAIL_CHECK: 'test:checkers', STUB_FAIL_CODE: '7' }),
    timeout: 30000,
  });
  assert.equal(result.status, 1, result.stderr);
  for (const key of OTHER_CHECK_KEYS) {
    assert.ok(result.stdout.includes(`----- begin ${key} output -----`), `${key} ran`);
    assert.ok(result.stdout.includes(`stdout-${key}`), `${key} output printed`);
    if (key === 'test:checkers') {
      assert.ok(
        result.stdout.includes('Cloud Agent other check test:checkers: failed (exit 7) in ')
      );
    } else {
      assert.ok(result.stdout.includes(`Cloud Agent other check ${key}: passed in `), key);
    }
  }
  assert.match(result.stderr, /::error::Cloud Agent other check test:checkers failed \(exit 7\)/);
  assert.match(
    readFileSync(f.summary, 'utf8'),
    /\| cloud-agent-next \(other\) \| `other` \| failed \(exit 7\) \|/
  );
});

test('other runner terminates every parallel check and removes temp dirs on signals', async t => {
  for (const [signal, expectedCode] of [
    ['SIGTERM', 143],
    ['SIGINT', 130],
    ['SIGHUP', 129],
  ]) {
    const f = otherRunnerFixture(t);
    const child = spawn('bash', [f.script], {
      cwd: f.repoRoot,
      env: f.env({ ROW: 'other', STUB_SLEEP: '1' }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      stderr += chunk;
    });
    const exited = new Promise(resolve => child.on('close', code => resolve(code)));
    const pids = [];
    try {
      for (const key of OTHER_CHECK_KEYS) {
        pids.push(await waitForStubPid(f.dir, key));
        pids.push(Number(readFileSync(join(f.dir, `grandchild-${key}`), 'utf8').trim()));
      }
      child.kill(signal);
      let timer;
      const code = await Promise.race([
        exited,
        new Promise(resolve => {
          timer = setTimeout(() => resolve('timeout'), 15000);
        }),
      ]);
      clearTimeout(timer);
      assert.equal(code, expectedCode, `${signal}: ${stderr}`);
      for (const pid of pids) {
        assert.equal(await waitForPidGone(pid), true, `${signal}: pid ${pid} is gone`);
      }
      assert.ok(
        stdout.includes(`Cloud Agent logical part other: cancelled (${signal})`),
        `${signal}: ${stdout}`
      );
      assert.match(
        readFileSync(f.summary, 'utf8'),
        new RegExp(
          `\\| cloud-agent-next \\(other\\) \\| \`other\` \\| cancelled \\(${signal}\\) \\|`
        )
      );
      const signalBuildDir = dirname(f.buildWorkdir());
      assert.ok(
        signalBuildDir.startsWith(join(f.dir, 'runner-temp', 'wrapper-build.')),
        `${signal}: wrapper build uses RUNNER_TEMP`
      );
      assert.equal(
        existsSync(signalBuildDir),
        false,
        `${signal}: wrapper build temp directory is removed`
      );
      assert.deepEqual(
        readdirSync(f.dir).filter(name => name.startsWith('cloud-agent-other-')),
        [],
        `${signal}: scoped temp directory is removed`
      );
      assert.deepEqual(
        readdirSync(join(f.dir, 'runner-temp')),
        [],
        `${signal}: runner temp keeps no wrapper build directory`
      );
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }
      for (const pid of pids) {
        if (!Number.isInteger(pid) || pid <= 0) continue;
        for (const target of [-pid, pid]) {
          try {
            process.kill(target, 'SIGKILL');
          } catch {
            /* already gone */
          }
        }
      }
    }
  }
});

test('other runner prints captured check output and running checks before cancellation cleanup', async t => {
  const f = otherRunnerFixture(t);
  const child = spawn('bash', [f.script], {
    cwd: f.repoRoot,
    env: f.env({ ROW: 'other', STUB_SLEEP: '1' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    stderr += chunk;
  });
  const exited = new Promise(resolve => child.on('close', code => resolve(code)));
  const pids = [];
  try {
    for (const key of OTHER_CHECK_KEYS) {
      pids.push(await waitForStubPid(f.dir, key));
      pids.push(Number(readFileSync(join(f.dir, `grandchild-${key}`), 'utf8').trim()));
    }
    child.kill('SIGTERM');
    let timer;
    const code = await Promise.race([
      exited,
      new Promise(resolve => {
        timer = setTimeout(() => resolve('timeout'), 15000);
      }),
    ]);
    clearTimeout(timer);
    assert.equal(code, 143, stderr);
    assert.equal(
      stdout.split('Cloud Agent other checks captured output:').length - 1,
      1,
      'captured output header prints once'
    );
    const runningIndex = stdout.indexOf('Cloud Agent other checks still running:');
    assert.ok(runningIndex > 0, stdout);
    for (const key of OTHER_CHECK_KEYS) {
      assert.ok(stdout.includes(`stdout-${key}`), `${key} captured stdout printed`);
      assert.ok(stdout.includes(`stderr-${key}`), `${key} captured stderr printed`);
      assert.ok(
        stdout.slice(runningIndex).includes(`- ${key}\n`),
        `${key} listed as still running`
      );
    }
    assert.ok(
      stdout.indexOf(`stdout-${OTHER_CHECK_KEYS[OTHER_CHECK_KEYS.length - 1]}`) < runningIndex,
      'captured logs print before the still-running list'
    );
    const buildDir = dirname(f.buildWorkdir());
    assert.equal(existsSync(buildDir), false, 'wrapper build temp dir removed after cancellation');
    assert.deepEqual(
      readdirSync(f.dir).filter(name => name.startsWith('cloud-agent-other-')),
      [],
      'scoped temp directory removed after cancellation'
    );
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }
    for (const pid of pids) {
      if (!Number.isInteger(pid) || pid <= 0) continue;
      for (const target of [-pid, pid]) {
        try {
          process.kill(target, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }
    }
  }
});

function runWrapperBuild(t, { repoHasSentry, workspaceHasSentry, githubWorkspace }) {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-agent-wrapper-build-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, 'services/cloud-agent-next/wrapper/src/shared'), { recursive: true });
  mkdirSync(join(repo, 'services/cloud-agent-next/scripts'), { recursive: true });
  writeFileSync(join(repo, 'services/cloud-agent-next/scripts/sentry-source-maps.ts'), '');
  mkdirSync(join(repo, 'packages/sandbox-sdk/src'), { recursive: true });
  writeFileSync(join(repo, 'packages/sandbox-sdk/src/terminal-protocol.ts'), '');
  const repoSentry = join(repo, 'services/cloud-agent-next/node_modules/@sentry/cli');
  if (repoHasSentry) mkdirSync(repoSentry, { recursive: true });

  const workspace = join(dir, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const workspaceSentry = join(workspace, 'services/cloud-agent-next/node_modules/@sentry/cli');
  if (workspaceHasSentry) mkdirSync(workspaceSentry, { recursive: true });

  const bin = join(dir, 'bin');
  const out = join(dir, 'out');
  mkdirSync(bin, { recursive: true });
  mkdirSync(out, { recursive: true });
  writeFileSync(
    join(bin, 'bun'),
    [
      '#!/usr/bin/env bash',
      'set -eu',
      'case "${1:-}:${2:-}" in',
      '  install:--production) mkdir -p node_modules/@sentry ;;',
      '  run:build.ts)',
      '    readlink node_modules/@sentry/cli > "$STUB_OUT/link"',
      '    printf "%s\\n" "${GITHUB_WORKSPACE-__unset__}" > "$STUB_OUT/workspace"',
      '    ;;',
      '  *) echo "unexpected bun args: $*" >&2; exit 66 ;;',
      'esac',
      '',
    ].join('\n')
  );
  chmodSync(join(bin, 'bun'), 0o755);

  const scriptText = readFileSync(new URL('./run-cloud-agent-parts.sh', import.meta.url), 'utf8');
  const start = scriptText.indexOf('build_wrapper_bundles() {');
  const end = scriptText.indexOf('\nnow_ms() {', start);
  assert.ok(start >= 0 && end > start, 'build_wrapper_bundles is defined');
  const driver = join(dir, 'driver.sh');
  writeFileSync(
    driver,
    [
      '#!/usr/bin/env bash',
      'set -uo pipefail',
      'repo_root="$FAKE_REPO_ROOT"',
      scriptText.slice(start, end),
      'build_wrapper_bundles',
      '',
    ].join('\n')
  );
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    RUNNER_TEMP: join(dir, 'runner-temp'),
    FAKE_REPO_ROOT: repo,
    STUB_OUT: out,
  };
  if (githubWorkspace === 'unset') {
    delete env.GITHUB_WORKSPACE;
  } else if (githubWorkspace === 'empty') {
    env.GITHUB_WORKSPACE = '';
  } else {
    env.GITHUB_WORKSPACE = workspace;
  }
  mkdirSync(env.RUNNER_TEMP, { recursive: true });
  const result = spawnSync('bash', [driver], {
    cwd: repo,
    encoding: 'utf8',
    env,
    timeout: 30000,
  });
  return {
    result,
    repoSentry,
    workspaceSentry,
    workspace,
    link: existsSync(join(out, 'link'))
      ? readFileSync(join(out, 'link'), 'utf8').trim()
      : undefined,
    workspaceSeen: existsSync(join(out, 'workspace'))
      ? readFileSync(join(out, 'workspace'), 'utf8').replace(/\n$/, '')
      : undefined,
  };
}

test('wrapper build resolves @sentry/cli from the script repository without mutating GITHUB_WORKSPACE', t => {
  for (const workspaceState of ['set', 'unset', 'empty']) {
    const run = runWrapperBuild(t, {
      repoHasSentry: true,
      workspaceHasSentry: true,
      githubWorkspace: workspaceState,
    });
    assert.equal(run.result.status, 0, `${workspaceState}: ${run.result.stderr}`);
    assert.equal(run.link, run.repoSentry, `${workspaceState}: links repository dependency`);
    assert.equal(
      run.workspaceSeen,
      workspaceState === 'set' ? run.workspace : workspaceState === 'empty' ? '' : '__unset__',
      `${workspaceState}: child sees unmodified GITHUB_WORKSPACE`
    );
  }
});

test('wrapper build falls back to GITHUB_WORKSPACE @sentry/cli only when present and fails clearly when absent', t => {
  const fallback = runWrapperBuild(t, {
    repoHasSentry: false,
    workspaceHasSentry: true,
    githubWorkspace: 'set',
  });
  assert.equal(fallback.result.status, 0, fallback.result.stderr);
  assert.equal(fallback.link, fallback.workspaceSentry);

  for (const workspaceState of ['set', 'unset', 'empty']) {
    const missing = runWrapperBuild(t, {
      repoHasSentry: false,
      workspaceHasSentry: false,
      githubWorkspace: workspaceState,
    });
    assert.notEqual(missing.result.status, 0, workspaceState);
    assert.match(missing.result.stderr, /@sentry\/cli/);
    assert.equal(missing.link, undefined, `${workspaceState}: no dangling symlink created`);
  }
});

function lanedRunnerFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-agent-laned-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 'pnpm'),
    [
      '#!/bin/sh',
      'shard=$(printf %s "$*" | sed -n \'s/.*--shard=\\([0-9]*\\)\\/[0-9]*.*/\\1/p\')',
      'if [ "${STUB_IGNORE_TERM:-}" = "1" ]; then trap \'echo tick >> "$STUB_DIR/term-seen-$shard"\' TERM; fi',
      'echo $$ > "$STUB_DIR/pid-$shard"',
      'echo "start $(date +%s%N) suffix=$CLOUD_AGENT_VITE_CACHE_SUFFIX tmpdir=$TMPDIR" >> "$STUB_DIR/log-$shard"',
      'if [ -n "$shard" ] && [ "${STUB_NO_PEER_WAIT:-}" != "1" ]; then other=$((3 - shard)); n=0; while [ ! -f "$STUB_DIR/pid-$other" ] && [ "$n" -lt 200 ]; do sleep 0.05; n=$((n + 1)); done; fi',
      'if [ "${STUB_IGNORE_TERM:-}" = "1" ]; then while :; do sleep 5; done; else sleep "${STUB_SLEEP:-1}"; fi',
      'if [ "$shard" = "${STUB_VANISH_SHARD:-}" ]; then rm -f "$GITHUB_STEP_SUMMARY"; mkdir "$GITHUB_STEP_SUMMARY"; fi',
      'echo "end $(date +%s%N)" >> "$STUB_DIR/log-$shard"',
      '[ "$shard" = "${STUB_FAIL_SHARD:-}" ] && exit 3',
      'exit 0',
      '',
    ].join('\n')
  );
  chmodSync(join(bin, 'pnpm'), 0o755);
  writeFileSync(
    join(bin, 'mkdir'),
    [
      '#!/bin/sh',
      'count=0; if [ -f "$STUB_DIR/mkdir-count" ]; then count=$(cat "$STUB_DIR/mkdir-count"); fi; count=$((count + 1)); printf %s "$count" > "$STUB_DIR/mkdir-count"',
      'if [ "${STUB_MKDIR_GATE:-}" = "1" ] && [ "$count" -ge 2 ]; then n=0; while [ ! -f "$STUB_DIR/mkdir-release" ] && [ "$n" -lt 600 ]; do sleep 0.05; n=$((n + 1)); done; fi',
      'sleep "${STUB_MKDIR_SLEEP:-0}"',
      'if [ -x /bin/mkdir ]; then exec /bin/mkdir "$@"; else exec /usr/bin/mkdir "$@"; fi',
      '',
    ].join('\n')
  );
  chmodSync(join(bin, 'mkdir'), 0o755);
  const summary = join(dir, 'summary.md');
  const env = extra => ({
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    ROW: 'workers-1|workers-2',
    CLOUD_AGENT_LANES_ACTIVE: 'true',
    RUNNER_TEMP: dir,
    GITHUB_STEP_SUMMARY: summary,
    STUB_DIR: dir,
    ...extra,
  });
  const script = fileURLToPath(new URL('./run-cloud-agent-parts.sh', import.meta.url));
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  return { dir, summary, env, script, repoRoot };
}

test('the workers vitest config honors the per-lane cache suffix', () => {
  const config = readFileSync(
    new URL('../../services/cloud-agent-next/vitest.workers.config.ts', import.meta.url),
    'utf8'
  );
  assert.match(config, /CLOUD_AGENT_VITE_CACHE_SUFFIX/);
  assert.match(config, /vite-cloud-agent-next\$\{process\.env\.CLOUD_AGENT_VITE_CACHE_SUFFIX/);
  assert.match(config, /join\(tmpdir\(\), `vite-cloud-agent-next\$\{viteCacheSuffix\}`\)/);
  assert.match(config, /cacheDir: lanedCacheDir/);
});

test('the workers vitest config routes native KWF transforms to the mounted cache', () => {
  const config = readFileSync(
    new URL('../../services/cloud-agent-next/vitest.workers.config.ts', import.meta.url),
    'utf8'
  );
  assert.match(
    config,
    /import \{ resolveNativeTransformCacheDir \} from '\.\.\/\.\.\/scripts\/ci\/native-transform-cache\.mjs';/
  );
  assert.match(config, /const nativeCacheDir = resolveNativeTransformCacheDir\(/);
  assert.match(config, /'vite-cloud-agent-next'/);
  assert.match(config, /suffix: process\.env\.CLOUD_AGENT_VITE_CACHE_SUFFIX \?\? ''/);
  assert.match(config, /if \(nativeCacheDir\) return nativeCacheDir/);
});

test('the web jest config routes native KWF transforms to the mounted cache', () => {
  const config = readFileSync(new URL('../../apps/web/jest.config.ts', import.meta.url), 'utf8');
  assert.match(
    config,
    /import \{ resolveNativeTransformCacheDir \} from '\.\.\/\.\.\/scripts\/ci\/native-transform-cache\.mjs';/
  );
  assert.match(config, /const kwfTransformCacheDir = resolveNativeTransformCacheDir\('jest'\)/);
  assert.match(config, /cacheDirectory: kwfTransformCacheDir/);
});

test('the mobile vitest config routes native KWF transforms to the mounted cache', () => {
  const config = readFileSync(
    new URL('../../apps/mobile/vitest.config.ts', import.meta.url),
    'utf8'
  );
  assert.match(
    config,
    /import \{ resolveNativeTransformCacheDir \} from '\.\.\/\.\.\/scripts\/ci\/native-transform-cache\.mjs';/
  );
  assert.match(config, /const kwfTransformCacheDir = resolveNativeTransformCacheDir\('mobile'\)/);
  assert.match(config, /fsModuleCachePath: kwfTransformCacheDir/);
});

test('the shared native transform cache resolver guards activation, symlinks, writability and free space', () => {
  const resolver = readFileSync(
    new URL('../../scripts/ci/native-transform-cache.mjs', import.meta.url),
    'utf8'
  );
  assert.match(resolver, /process\.env\.KWF_NATIVE !== '1'/);
  assert.match(resolver, /const KWF_TRANSFORM_CACHE_ROOT = '\/cache\/kwf-transforms'/);
  assert.match(resolver, /process\.env\.KWF_TRANSFORM_CACHE_DIR \?\? KWF_TRANSFORM_CACHE_ROOT/);
  assert.match(resolver, /const familyDir = join\(root, familyName\)/);
  assert.match(resolver, /rootStats\.isSymbolicLink\(\)/);
  assert.match(resolver, /accessSync\(root, constants\.W_OK \| constants\.X_OK\)/);
  assert.match(resolver, /statfsSync\(root\)/);
  assert.match(resolver, /fsStats\.bavail \/ fsStats\.blocks <= 0\.2/);
  assert.match(resolver, /isWritableDirectoryIfPresent\(familyDir\)/);
});

test('laned runner runs both lanes at once with separate caches and scratch dirs', async t => {
  const f = lanedRunnerFixture(t);
  const result = spawnSync('bash', [f.script], {
    cwd: f.repoRoot,
    encoding: 'utf8',
    env: f.env({}),
    timeout: 60000,
  });
  assert.equal(result.status, 0, result.stderr);
  const logs = [1, 2].map(shard => readFileSync(join(f.dir, `log-${shard}`), 'utf8'));
  const span = logs.map(log => {
    const start = Number(/start (\d+)/.exec(log)[1]);
    const end = Number(/end (\d+)/.exec(log)[1]);
    return { start, end, log };
  });
  assert.ok(
    span[0].start < span[1].end && span[1].start < span[0].end,
    'the two workers overlapped in time'
  );
  assert.notEqual(
    /suffix=(\S*)/.exec(logs[0])[1],
    /suffix=(\S*)/.exec(logs[1])[1],
    'separate vite caches'
  );
  assert.notEqual(
    /tmpdir=(\S*)/.exec(logs[0])[1],
    /tmpdir=(\S*)/.exec(logs[1])[1],
    'separate scratch dirs'
  );
  const summary = readFileSync(f.summary, 'utf8');
  assert.match(summary, /`workers-1` \| passed/);
  assert.match(summary, /`workers-2` \| passed/);
  assert.match(summary, /\(workers-1\\\|workers-2\)/, 'row name pipe is escaped for the table');
});

test('runner falls back to sequential parts when worker lanes are inactive', async t => {
  const f = lanedRunnerFixture(t);
  const result = spawnSync('bash', [f.script], {
    cwd: f.repoRoot,
    encoding: 'utf8',
    env: f.env({ CLOUD_AGENT_LANES_ACTIVE: 'false', STUB_NO_PEER_WAIT: '1' }),
    timeout: 15000,
  });
  assert.equal(result.status, 0, result.stderr);
  const logs = [1, 2].map(shard => readFileSync(join(f.dir, `log-${shard}`), 'utf8'));
  const span = logs.map(log => {
    const start = Number(/start (\d+)/.exec(log)[1]);
    const end = Number(/end (\d+)/.exec(log)[1]);
    return { start, end, log };
  });
  assert.ok(span[0].end <= span[1].start, 'shard 1 finished before shard 2 started');
  for (const log of logs) assert.equal(/suffix=(\S*)/.exec(log)[1], '', 'no per-lane cache suffix');
  assert.deepEqual(
    readdirSync(f.dir).filter(name => name.startsWith('cloud-agent-lane-')),
    [],
    'no lane scratch files or directories'
  );
  const summary = readFileSync(f.summary, 'utf8');
  assert.match(summary, /`workers-1` \| passed/);
  assert.match(summary, /`workers-2` \| passed/);
  assert.match(summary, /\(workers-1\\\|workers-2\)/, 'row name pipe is escaped for the table');
});

test('sequential fallback runs later parts and records both results on failure', async t => {
  const f = lanedRunnerFixture(t);
  const result = spawnSync('bash', [f.script], {
    cwd: f.repoRoot,
    encoding: 'utf8',
    env: f.env({
      CLOUD_AGENT_LANES_ACTIVE: 'false',
      STUB_NO_PEER_WAIT: '1',
      STUB_FAIL_SHARD: '1',
      STUB_SLEEP: '0.2',
    }),
    timeout: 15000,
  });
  assert.notEqual(result.status, 0);
  assert.ok(existsSync(join(f.dir, 'log-2')), 'workers-2 still ran');
  const summary = readFileSync(f.summary, 'utf8');
  assert.match(summary, /`workers-1` \| failed \(exit 3\)/);
  assert.match(summary, /`workers-2` \| passed/);
  assert.match(summary, /\(workers-1\\\|workers-2\)/, 'row name pipe is escaped for the table');
});

test('laned runner fails the job when one lane member fails', async t => {
  const f = lanedRunnerFixture(t);
  const result = spawnSync('bash', [f.script], {
    cwd: f.repoRoot,
    encoding: 'utf8',
    env: f.env({ STUB_FAIL_SHARD: '2', STUB_SLEEP: '0.2' }),
    timeout: 60000,
  });
  assert.notEqual(result.status, 0);
  const summary = readFileSync(f.summary, 'utf8');
  assert.match(summary, /`workers-1` \| passed/);
  assert.match(summary, /`workers-2` \| failed \(exit 3\)/);
});

test('a lane that exits 0 without a result line fails the job', async t => {
  const f = lanedRunnerFixture(t);
  const result = spawnSync('bash', [f.script], {
    cwd: f.repoRoot,
    encoding: 'utf8',
    env: f.env({ STUB_VANISH_SHARD: '2' }),
    timeout: 60000,
  });
  assert.notEqual(result.status, 0, result.stderr);
  assert.match(result.stderr, /missing terminal results/);
});

function multiPartLanedRunnerFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-agent-multipart-laned-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 'pnpm'),
    [
      '#!/bin/sh',
      'shard=$(printf %s "$*" | sed -n \'s/.*--shard=\\([0-9]*\\)\\/[0-9]*.*/\\1/p\')',
      'echo $$ > "$STUB_DIR/pid-$shard"',
      'echo "start $(date +%s%N) suffix=$CLOUD_AGENT_VITE_CACHE_SUFFIX tmpdir=$TMPDIR" >> "$STUB_DIR/log-$shard"',
      'case "$shard" in 2) other=12 ;; 12) other=2 ;; *) other="" ;; esac',
      'if [ -n "$other" ]; then n=0; while [ ! -f "$STUB_DIR/pid-$other" ] && [ "$n" -lt 100 ]; do sleep 0.05; n=$((n + 1)); done; fi',
      'sleep "${STUB_SLEEP:-0.2}"',
      'echo "end $(date +%s%N)" >> "$STUB_DIR/log-$shard"',
      '[ "$shard" = "${STUB_FAIL_SHARD:-}" ] && exit 3',
      'exit 0',
      '',
    ].join('\n')
  );
  chmodSync(join(bin, 'pnpm'), 0o755);
  const summary = join(dir, 'summary.md');
  const row = 'workers-2+workers-81|workers-12+workers-82';
  const env = extra => ({
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    ROW: row,
    CLOUD_AGENT_LANES_ACTIVE: 'true',
    RUNNER_TEMP: dir,
    GITHUB_STEP_SUMMARY: summary,
    STUB_DIR: dir,
    ...extra,
  });
  const script = fileURLToPath(new URL('./run-cloud-agent-parts.sh', import.meta.url));
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  const log = shard => {
    const lines = readFileSync(join(dir, `log-${shard}`), 'utf8')
      .trim()
      .split('\n');
    const start = lines.find(line => line.startsWith('start '));
    const end = lines.find(line => line.startsWith('end '));
    assert.ok(start && end, `shard ${shard} must log start and end`);
    return {
      start: Number(/^start (\d+)/.exec(start)[1]),
      end: Number(/^end (\d+)/.exec(end)[1]),
      suffix: /suffix=(\S*)/.exec(start)[1],
      tmpdir: /tmpdir=(\S*)/.exec(start)[1],
    };
  };
  const summaryResultLines = () =>
    readFileSync(summary, 'utf8')
      .split('\n')
      .filter(line => line.startsWith('| cloud-agent-next '));
  return { dir, summary, row, env, script, repoRoot, log, summaryResultLines };
}

test('laned runner runs multi-part lanes concurrently and sequentially', async t => {
  const f = multiPartLanedRunnerFixture(t);
  assert.equal(isValidCloudAgentRows([f.row]), true);
  assert.equal(
    cloudAgentRowSeconds(f.row),
    Math.max(
      CLOUD_AGENT_PART_SECONDS['workers-2'] + CLOUD_AGENT_PART_SECONDS['workers-81'],
      CLOUD_AGENT_PART_SECONDS['workers-12'] + CLOUD_AGENT_PART_SECONDS['workers-82']
    )
  );
  assert.ok(cloudAgentRowSeconds(f.row) <= CLOUD_AGENT_ROW_CAP_SECONDS);
  const result = spawnSync('bash', [f.script], {
    cwd: f.repoRoot,
    encoding: 'utf8',
    env: f.env({}),
    timeout: 15000,
  });
  assert.equal(result.status, 0, result.stderr);
  const shard2 = f.log(2);
  const shard81 = f.log(81);
  const shard12 = f.log(12);
  const shard82 = f.log(82);
  assert.ok(
    shard2.start < shard12.end && shard12.start < shard2.end,
    'the two lanes overlapped in time'
  );
  assert.ok(shard2.end <= shard81.start, 'lane 0 parts ran sequentially');
  assert.ok(shard12.end <= shard82.start, 'lane 1 parts ran sequentially');
  assert.equal(shard2.suffix, shard81.suffix, 'lane 0 shares one vite cache suffix');
  assert.equal(shard12.suffix, shard82.suffix, 'lane 1 shares one vite cache suffix');
  assert.notEqual(shard2.suffix, shard12.suffix, 'the two lanes have distinct vite cache suffixes');
  assert.equal(shard2.tmpdir, shard81.tmpdir, 'lane 0 shares one scratch dir');
  assert.equal(shard12.tmpdir, shard82.tmpdir, 'lane 1 shares one scratch dir');
  assert.notEqual(shard2.tmpdir, shard12.tmpdir, 'the two lanes have distinct scratch dirs');
  const resultLines = f.summaryResultLines();
  assert.equal(resultLines.length, 4);
  const escapedRow = f.row.replace('|', '\\|');
  for (const part of ['workers-2', 'workers-81', 'workers-12', 'workers-82']) {
    const matches = resultLines.filter(line => line.includes(`| \`${part}\` |`));
    assert.equal(matches.length, 1, part);
    assert.ok(matches[0].startsWith(`| cloud-agent-next (${escapedRow}) |`), part);
    assert.ok(matches[0].endsWith(`| \`${part}\` | passed |`), part);
  }
  assert.doesNotMatch(result.stderr, /missing terminal results/);
});

function sequentialRunnerFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-agent-sequential-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 'pnpm'),
    [
      '#!/bin/sh',
      'shard=$(printf %s "$*" | sed -n \'s/.*--shard=\\([0-9]*\\)\\/[0-9]*.*/\\1/p\')',
      'echo "start $(date +%s%N) suffix=${CLOUD_AGENT_VITE_CACHE_SUFFIX}" >> "$STUB_DIR/log-$shard"',
      'sleep "${STUB_SLEEP:-0.1}"',
      'echo "end $(date +%s%N)" >> "$STUB_DIR/log-$shard"',
      'exit 0',
      '',
    ].join('\n')
  );
  chmodSync(join(bin, 'pnpm'), 0o755);
  const script = fileURLToPath(new URL('./run-cloud-agent-parts.sh', import.meta.url));
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  const env = extra => {
    const value = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      RUNNER_TEMP: dir,
    };
    delete value.CLOUD_AGENT_LANES_ACTIVE;
    delete value.CLOUD_AGENT_VITE_CACHE_SUFFIX;
    delete value.CLOUD_AGENT_ROW_DISPLAY;
    return { ...value, ...extra };
  };
  const log = (stubDir, shard) => {
    const lines = readFileSync(join(stubDir, `log-${shard}`), 'utf8')
      .trim()
      .split('\n');
    const start = lines.find(line => line.startsWith('start '));
    const end = lines.find(line => line.startsWith('end '));
    assert.ok(start && end, `shard ${shard} must log start and end`);
    return {
      start: BigInt(/^start (\d+)/.exec(start)[1]),
      end: BigInt(/^end (\d+)/.exec(end)[1]),
      suffix: /suffix=(\S*)/.exec(start)[1],
    };
  };
  return { dir, script, repoRoot, env, log };
}

test('laned rows run sequentially when lanes are inactive', async t => {
  const f = sequentialRunnerFixture(t);
  const cases = [
    {
      row: 'workers-1|workers-2',
      lanes: undefined,
      shards: ['1', '2'],
    },
    {
      row: 'workers-2+workers-81|workers-12+workers-82',
      lanes: 'false',
      shards: ['2', '81', '12', '82'],
    },
  ];
  for (const [index, testCase] of cases.entries()) {
    const stubDir = join(f.dir, `stub-${index}`);
    mkdirSync(stubDir, { recursive: true });
    const summaryPath = join(f.dir, `summary-${index}.md`);
    const env = f.env({
      ROW: testCase.row,
      STUB_DIR: stubDir,
      GITHUB_STEP_SUMMARY: summaryPath,
      ...(testCase.lanes === undefined ? {} : { CLOUD_AGENT_LANES_ACTIVE: testCase.lanes }),
    });
    const result = spawnSync('bash', [f.script], {
      cwd: f.repoRoot,
      encoding: 'utf8',
      env,
      timeout: 15000,
    });
    assert.equal(result.status, 0, result.stderr);
    const logs = testCase.shards.map(shard => f.log(stubDir, shard));
    assert.deepEqual(
      logs
        .map((entry, index) => ({ entry, shard: testCase.shards[index] }))
        .sort((a, b) =>
          a.entry.start < b.entry.start ? -1 : a.entry.start > b.entry.start ? 1 : 0
        )
        .map(({ shard }) => shard),
      testCase.shards,
      `${testCase.row} must run logical parts in declared order`
    );
    for (let i = 0; i + 1 < logs.length; i += 1) {
      assert.ok(
        logs[i].end <= logs[i + 1].start,
        `${testCase.row} parts ${testCase.shards[i]} and ${testCase.shards[i + 1]} overlapped`
      );
    }
    for (const [partIndex, _shard] of testCase.shards.entries()) {
      assert.equal(logs[partIndex].suffix, '', `${testCase.row} must not set a lane cache suffix`);
    }
    assert.deepEqual(
      readdirSync(f.dir).filter(name => /^cloud-agent-lane-.*\.summary$/.test(name)),
      [],
      'sequential execution must not create lane summary files'
    );
    const escapedRow = testCase.row.replaceAll('|', '\\|');
    assert.deepEqual(readFileSync(summaryPath, 'utf8').trimEnd().split('\n'), [
      '| Physical job | Logical part | Result |',
      '| --- | --- | --- |',
      ...testCase.shards.map(
        shard => `| cloud-agent-next (${escapedRow}) | \`workers-${shard}\` | passed |`
      ),
    ]);
  }
});

test('a failing first part in a multi-part lane still runs the remaining parts', async t => {
  const f = multiPartLanedRunnerFixture(t);
  const result = spawnSync('bash', [f.script], {
    cwd: f.repoRoot,
    encoding: 'utf8',
    env: f.env({ STUB_FAIL_SHARD: '2', STUB_SLEEP: '0.1' }),
    timeout: 15000,
  });
  assert.notEqual(result.status, 0);
  const shard2 = f.log(2);
  const shard81 = f.log(81);
  const shard12 = f.log(12);
  const shard82 = f.log(82);
  assert.ok(shard2.end <= shard81.start, 'lane 0 continued to its second part sequentially');
  assert.ok(shard12.end <= shard82.start, 'lane 1 ran its parts sequentially');
  const resultLines = f.summaryResultLines();
  assert.equal(resultLines.length, 4);
  const expected = {
    'workers-2': 'failed (exit 3)',
    'workers-81': 'passed',
    'workers-12': 'passed',
    'workers-82': 'passed',
  };
  for (const [part, status] of Object.entries(expected)) {
    const matches = resultLines.filter(line => line.includes(`| \`${part}\` |`));
    assert.equal(matches.length, 1, part);
    assert.ok(matches[0].endsWith(`| \`${part}\` | ${status} |`), part);
  }
  assert.doesNotMatch(result.stderr, /missing terminal results/);
});

test('laned rows sort by their lowest canonical part', () => {
  const rows = packCloudAgentParts(
    ['workers-47', 'workers-21', 'workers-25', 'workers-32', 'workers-1'],
    {
      lanes: true,
    }
  );
  assert.deepEqual(rows, ['workers-1|workers-21', 'workers-25|workers-32', 'workers-47']);
});

test('a termination signal during lane launch still stops every lane', async t => {
  const f = lanedRunnerFixture(t);
  const child = spawn('bash', [f.script], {
    cwd: f.repoRoot,
    env: f.env({ STUB_MKDIR_GATE: '1', STUB_SLEEP: '20' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    stderr += chunk;
  });
  child.stdout.resume();
  const exited = new Promise(resolve => child.on('close', resolve));
  // Wait until lane 1 is actually running; lane 2 is held in its mkdir by
  // the gate until the test releases it, so the signal deterministically
  // lands mid-launch. It must be deferred until both lanes exist and then
  // stop both: on the unfixed runner the trap fires as soon as the mkdir
  // returns and lane 2 never launches.
  await waitForStubPid(f.dir, 1);
  child.kill('SIGTERM');
  writeFileSync(join(f.dir, 'mkdir-release'), '');
  const code = await exited;
  assert.equal(code, 143, stderr);
  // Lane 2's summary file is created by the launch loop right before the lane
  // spawns; on the unfixed runner the immediate trap exits during lane 2's
  // mkdir, before that file exists.
  const laneSummaries = readdirSync(f.dir).filter(name =>
    /^cloud-agent-lane-\d+-[01]\.summary$/.test(name)
  );
  assert.equal(laneSummaries.length, 2, 'both lanes must have launched');
  for (const shard of ['1', '2']) {
    const pidFile = join(f.dir, `pid-${shard}`);
    if (!existsSync(pidFile)) continue;
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0)
      assert.throws(() => process.kill(pid, 0), /ESRCH/, `lane stub ${pid} must not survive`);
  }
});

test('laned runner terminates both process groups on cancellation', async t => {
  const f = lanedRunnerFixture(t);
  const child = spawn('bash', [f.script], { cwd: f.repoRoot, env: f.env({ STUB_SLEEP: '30' }) });
  const exited = new Promise(resolve => child.on('exit', code => resolve(code)));
  const stubPids = [await waitForStubPid(f.dir, 1), await waitForStubPid(f.dir, 2)];
  process.kill(child.pid, 'SIGTERM');
  let timer;
  const code = await Promise.race([
    exited,
    new Promise(resolve => {
      timer = setTimeout(() => resolve('timeout'), 15000);
    }),
  ]);
  clearTimeout(timer);
  assert.equal(code, 143);
  for (const pid of stubPids)
    assert.throws(() => process.kill(pid, 0), /ESRCH/, `lane stub ${pid} is gone`);
  const summary = readFileSync(f.summary, 'utf8');
  assert.match(summary, /`workers-1` \| cancelled \(SIGTERM\)/);
  assert.match(summary, /`workers-2` \| cancelled \(SIGTERM\)/);
});

test('partial lane completion keeps one result row per logical part on cancellation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-agent-partial-lane-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 'pnpm'),
    [
      '#!/bin/sh',
      'shard=$(printf %s "$*" | sed -n \'s/.*--shard=\\([0-9]*\\)\\/[0-9]*.*/\\1/p\')',
      'echo $$ > "$STUB_DIR/pid-$shard"',
      'echo "start $(date +%s%N)" >> "$STUB_DIR/log-$shard"',
      'if [ "$shard" = "1" ]; then echo "end $(date +%s%N)" >> "$STUB_DIR/log-$shard"; exit 0; fi',
      'sleep 30',
      '',
    ].join('\n')
  );
  chmodSync(join(bin, 'pnpm'), 0o755);
  const handles = { stubPid: undefined, child: undefined };
  t.after(() => {
    if (handles.child && handles.child.exitCode === null && handles.child.signalCode === null) {
      try {
        handles.child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }
    let pid = handles.stubPid;
    if (!Number.isInteger(pid) || pid <= 0) {
      try {
        pid = Number(readFileSync(join(dir, 'pid-2'), 'utf8').trim());
      } catch {
        /* not started */
      }
    }
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const summary = join(dir, 'summary.md');
  const script = fileURLToPath(new URL('./run-cloud-agent-parts.sh', import.meta.url));
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    ROW: 'workers-1|workers-2',
    CLOUD_AGENT_LANES_ACTIVE: 'true',
    RUNNER_TEMP: dir,
    GITHUB_STEP_SUMMARY: summary,
    STUB_DIR: dir,
  };
  delete env.CLOUD_AGENT_ROW_DISPLAY;
  delete env.CLOUD_AGENT_VITE_CACHE_SUFFIX;
  handles.child = spawn('bash', [script], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  handles.child.stderr.setEncoding('utf8');
  handles.child.stderr.on('data', chunk => {
    stderr += chunk;
  });
  handles.child.stdout.resume();
  const exited = new Promise(resolve => handles.child.on('close', resolve));
  await new Promise((resolve, reject) => {
    const watcher = { handle: undefined };
    let done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      watcher.handle?.close();
      if (error) reject(error);
      else resolve(value);
    };
    const check = () => {
      if (done) return;
      try {
        const laneSummaries = readdirSync(dir).filter(name =>
          /^cloud-agent-lane-\d+-0\.summary$/.test(name)
        );
        if (laneSummaries.length !== 1) return;
        if (readFileSync(join(dir, laneSummaries[0]), 'utf8').includes('`workers-1` | passed'))
          finish();
      } catch (error) {
        if (error?.code === 'ENOENT') return;
        finish(error);
      }
    };
    const timer = setTimeout(
      () => finish(new Error('lane 0 never recorded its passed result')),
      15000
    );
    watcher.handle = watch(dir, check);
    exited.then(code =>
      finish(new Error(`runner exited ${code} before lane 0 recorded its result`))
    );
    check();
  });
  handles.stubPid = await waitForStubPid(dir, 2);
  handles.child.kill('SIGTERM');
  let timer;
  const code = await Promise.race([
    exited,
    new Promise(resolve => {
      timer = setTimeout(() => resolve('timeout'), 15000);
    }),
  ]);
  clearTimeout(timer);
  if (code !== 143) {
    try {
      handles.child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
  assert.equal(code, 143, stderr);
  assert.throws(
    () => process.kill(handles.stubPid, 0),
    /ESRCH/,
    `lane 2 stub ${handles.stubPid} is gone`
  );
  const summaryLines = readFileSync(summary, 'utf8').trimEnd().split('\n');
  assert.equal(
    summaryLines.filter(line => line === '| Physical job | Logical part | Result |').length,
    1,
    'summary header must be emitted once'
  );
  const resultLines = summaryLines.filter(line => line.startsWith('| cloud-agent-next '));
  assert.equal(resultLines.length, 2);
  assert.deepEqual(resultLines, [
    '| cloud-agent-next (workers-1\\|workers-2) | `workers-1` | passed |',
    '| cloud-agent-next (workers-1\\|workers-2) | `workers-2` | cancelled (SIGTERM) |',
  ]);
  assert.ok(
    !resultLines.some(line => line.includes('`workers-1` | cancelled')),
    'completed lane must not get a duplicate cancelled row'
  );
});

test('a second signal during cancellation still merges lane summaries', async t => {
  const f = lanedRunnerFixture(t);
  const child = spawn('bash', [f.script], {
    cwd: f.repoRoot,
    env: f.env({ STUB_IGNORE_TERM: '1' }),
  });
  const stubPids = [];
  t.after(() => {
    for (const pid of stubPids) {
      if (!Number.isInteger(pid) || pid <= 0) continue;
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
  });
  const exited = new Promise(resolve => child.on('exit', code => resolve(code)));
  stubPids.push(await waitForStubPid(f.dir, 1), await waitForStubPid(f.dir, 2));
  process.kill(child.pid, 'SIGTERM');
  // The stub's sleep is killed by the group TERM and writes a term-seen
  // marker, which proves the outer cancellation is in flight (its wait for
  // the TERM-ignoring lanes cannot finish). Only then send the second signal.
  const deadline = Date.now() + 15000;
  while (!existsSync(join(f.dir, 'term-seen-1'))) {
    assert.ok(Date.now() < deadline, 'lane 1 never saw the group TERM');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  process.kill(child.pid, 'SIGTERM');
  let timer;
  const code = await Promise.race([
    exited,
    new Promise(resolve => {
      timer = setTimeout(() => resolve('timeout'), 15000);
    }),
  ]);
  clearTimeout(timer);
  assert.equal(code, 143);
  const summary = readFileSync(f.summary, 'utf8');
  assert.match(summary, /`workers-1` \| cancelled \(SIGTERM\)/);
  assert.match(summary, /`workers-2` \| cancelled \(SIGTERM\)/);
});

test('lanes apply only to pull requests and merge groups, never to full mode', () => {
  for (const eventName of ['pull_request', 'merge_group']) {
    const plan = planCloudAgentParts({ eventName, own: true, changed: true, laned: true });
    assert.ok(
      plan.rows.some(row => row.includes('|')),
      eventName
    );
    assert.ok(plan.rows.length < fullRows.length, eventName);
  }
  for (const args of [
    { eventName: 'push', changed: true, laned: true },
    { eventName: 'pull_request', own: true, laned: true, full: true },
    { eventName: 'merge_group', changed: true, laned: false },
  ]) {
    const plan = planCloudAgentParts(args);
    assert.deepEqual(plan.rows, fullRows, JSON.stringify(args));
  }
});

test('targeted selections honor lanes only on pull requests and merge groups', () => {
  const targetedParts = ['workers-21', 'workers-47'];
  const targetedFiles = ['services/cloud-agent-next/src/example.test.ts'];
  for (const eventName of ['pull_request', 'merge_group']) {
    const laned = planCloudAgentParts({
      eventName,
      own: true,
      targetedParts,
      targetedFiles,
      laned: true,
    });
    assert.deepEqual(laned.rows, ['workers-21|workers-47'], eventName);
    assert.deepEqual(laned.parts, targetedParts, eventName);
    assert.deepEqual(laned.targetedFiles, targetedFiles, eventName);
    assert.equal(laned.targetedFromTestOnly, false, eventName);

    const sequential = planCloudAgentParts({
      eventName,
      own: true,
      targetedParts,
      targetedFiles,
      laned: false,
    });
    assert.deepEqual(sequential.rows, ['workers-21', 'workers-47'], eventName);
    assert.deepEqual(sequential.parts, targetedParts, eventName);
    assert.deepEqual(sequential.targetedFiles, targetedFiles, eventName);
    assert.equal(sequential.targetedFromTestOnly, false, eventName);
  }

  const push = planCloudAgentParts({
    eventName: 'push',
    targetedParts,
    targetedFiles,
    laned: true,
  });
  assert.deepEqual(push.rows, ['workers-21', 'workers-47']);
  assert.deepEqual(push.parts, targetedParts);
  assert.deepEqual(push.targetedFiles, targetedFiles);
  assert.equal(push.targetedFromTestOnly, false);

  const lanedFullRows = packCloudAgentParts(CLOUD_AGENT_FULL_PARTS, { lanes: true });
  for (const eventName of ['pull_request', 'merge_group']) {
    const fallback = planCloudAgentParts({
      eventName,
      own: true,
      targetedParts: ['not-a-part'],
      laned: true,
    });
    assert.deepEqual(fallback.rows, lanedFullRows, eventName);
    assert.deepEqual(fallback.parts, [...CLOUD_AGENT_FULL_PARTS], eventName);
    assert.equal(fallback.targetedFromTestOnly, false, eventName);
  }
  const pushFallback = planCloudAgentParts({
    eventName: 'push',
    targetedParts: ['not-a-part'],
    laned: true,
  });
  assert.deepEqual(pushFallback.rows, fullRows);
  assert.deepEqual(pushFallback.parts, [...CLOUD_AGENT_FULL_PARTS]);
  assert.equal(pushFallback.targetedFromTestOnly, false);
});
