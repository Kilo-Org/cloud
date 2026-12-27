import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { load } from 'js-yaml';

import {
  CLOUD_AGENT_FULL_PARTS,
  CLOUD_AGENT_UNIT_PARTS,
  isValidCloudAgentParts,
  planCloudAgentParts,
  selectCloudAgentBase,
} from './cloud-agent-plan.mjs';
import { evaluateFilters } from './match-path-filters.mjs';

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

function selectionFor({ changedFiles, eventName, affected, baseValid = true }) {
  const filters = evaluateFilters({ changedFiles, baseValid, eventName });
  return planCloudAgentParts({
    eventName,
    baseValid,
    own: filters.cloud_agent_own === 'true',
    changed: filters.cloud_agent_next === 'true',
    targetedParts: JSON.parse(filters.cloud_agent_next_targeted_parts),
    targetedFiles: JSON.parse(filters.cloud_agent_next_targeted_files),
    affected,
  });
}

test('dependency-only queue selects no Agent tests', () => {
  for (const eventName of ['pull_request', 'merge_group']) {
    for (const changedFiles of [
      ['.github/workflows/ci.yml'],
      ['services/git-token-service/src/index.ts'],
      ['packages/db/src/schema.ts'],
    ]) {
      const filters = evaluateFilters({ changedFiles, baseValid: true, eventName });
      assert.equal(filters.cloud_agent_own, 'false', `${eventName} ${changedFiles[0]}`);
      const plan = selectionFor({
        changedFiles,
        eventName,
        affected: dependencyAll,
      });
      assert.deepEqual(plan.parts, [], `${eventName} ${changedFiles[0]}`);
      assert.deepEqual(plan.targetedFiles, [], `${eventName} ${changedFiles[0]}`);
      assert.equal(plan.targetedFromTestOnly, false, `${eventName} ${changedFiles[0]}`);
    }
  }
});

test('reused main still covers pending Agent dependencies', () => {
  const plan = planCloudAgentParts({
    eventName: 'push',
    mainReused: true,
    watermarkFound: true,
    own: false,
    changed: false,
    affected: dependencyAll,
  });
  assert.deepEqual(plan.parts, [...CLOUD_AGENT_FULL_PARTS]);

  const unitPlan = planCloudAgentParts({
    eventName: 'push',
    mainReused: true,
    watermarkFound: true,
    own: false,
    changed: false,
    affected: dependencyUnitShards,
  });
  assert.deepEqual(unitPlan.parts, [...CLOUD_AGENT_UNIT_PARTS]);
});

test('failed dependency followed by unrelated push remains selected', () => {
  const watermark = '1'.repeat(40);
  const previousPush = '2'.repeat(40);
  const head = '3'.repeat(40);
  const base = selectCloudAgentBase({
    watermarkFound: true,
    watermarkSha: watermark,
    previousPushSha: previousPush,
    headSha: head,
  });
  assert.equal(base, watermark);
  assert.notEqual(base, previousPush);

  // The range from the watermark still carries the failed dependency change
  // even though the latest push itself is unrelated.
  const plan = selectionFor({
    changedFiles: ['docs/notes.md'],
    eventName: 'push',
    affected: dependencyFull,
  });
  assert.deepEqual(plan.parts, [...CLOUD_AGENT_FULL_PARTS]);
  assert.ok(plan.parts.includes('other'));
  assert.ok(plan.parts.includes('other-pg-3'));
});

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
    for (const eventName of ['pull_request', 'merge_group']) {
      const plan = selectionFor({ changedFiles: ownChange, eventName, affected: {} });
      assert.deepEqual(plan.parts, [...CLOUD_AGENT_FULL_PARTS], `${eventName} ${ownChange[0]}`);
      assert.deepEqual(plan.targetedFiles, []);
    }
  }
});

test('own leaf test keeps targeted mode', () => {
  for (const eventName of ['pull_request', 'merge_group']) {
    const workersFile = 'services/cloud-agent-next/test/integration/sandbox-control-v2.test.ts';
    const workers = selectionFor({
      changedFiles: [workersFile],
      eventName,
      affected: {},
    });
    assert.deepEqual(workers.parts, ['workers-targeted'], eventName);
    assert.deepEqual(workers.targetedFiles, [workersFile], eventName);
    assert.equal(workers.targetedFromTestOnly, false, eventName);

    const wrapperFile = 'services/cloud-agent-next/wrapper/src/control-plane/connection.test.ts';
    const wrapper = selectionFor({
      changedFiles: [wrapperFile],
      eventName,
      affected: {},
    });
    assert.deepEqual(wrapper.parts, ['wrapper-targeted'], eventName);
    assert.deepEqual(wrapper.targetedFiles, [wrapperFile], eventName);

    const mixed = selectionFor({
      changedFiles: [
        'services/cloud-agent-next/src/foo.test.ts',
        'services/cloud-agent-next/test/postgres/admission.test.ts',
      ],
      eventName,
      affected: {},
    });
    assert.deepEqual(
      mixed.parts,
      ['unit-targeted', 'other-pg-1', 'other-pg-2', 'other-pg-3'],
      eventName
    );

    const withWorkflow = selectionFor({
      changedFiles: [
        'services/cloud-agent-next/src/uts-local-credentials.test.ts',
        '.github/workflows/ci.yml',
      ],
      eventName,
      affected: {},
    });
    assert.deepEqual(withWorkflow.parts, [...CLOUD_AGENT_FULL_PARTS], eventName);
  }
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
    const filtered = selectionFor({
      changedFiles: [],
      eventName,
      baseValid: false,
      affected: {},
    });
    assert.deepEqual(filtered.parts, [...CLOUD_AGENT_FULL_PARTS], eventName);
  }
});

test('full expansion is unchanged', () => {
  const expectedFullParts = [
    'unit-1',
    'unit-2',
    'unit-3',
    'unit-4',
    'unit-5',
    'unit-6',
    'unit-7',
    'unit-8',
    'workers-1',
    'workers-2',
    'workers-3',
    'workers-4',
    'workers-5',
    'workers-6',
    'workers-7',
    'workers-8',
    'workers-9',
    'workers-10',
    'workers-11',
    'workers-12',
    'workers-13',
    'workers-14',
    'workers-15',
    'workers-16',
    'workers-17',
    'workers-18',
    'workers-19',
    'workers-20',
    'workers-21',
    'workers-22',
    'workers-23',
    'workers-24',
    'workers-25',
    'workers-26',
    'workers-27',
    'workers-28',
    'workers-29',
    'workers-30',
    'workers-31',
    'workers-32',
    'workers-33',
    'workers-34',
    'workers-35',
    'workers-36',
    'workers-37',
    'workers-38',
    'workers-39',
    'workers-40',
    'workers-41',
    'workers-42',
    'workers-43',
    'workers-44',
    'workers-45',
    'workers-46',
    'workers-47',
    'workers-48',
    'wrapper-process',
    'wrapper-other-1',
    'wrapper-other-2',
    'wrapper-other-3',
    'wrapper-other-4',
    'wrapper-other-5',
    'wrapper-other-6',
    'wrapper-other-7',
    'wrapper-other-8',
    'other',
    'other-pg-1',
    'other-pg-2',
    'other-pg-3',
  ];
  assert.deepEqual([...CLOUD_AGENT_FULL_PARTS], expectedFullParts);
  assert.equal(CLOUD_AGENT_FULL_PARTS.length, 69);
  assert.equal(isValidCloudAgentParts(CLOUD_AGENT_FULL_PARTS), true);
  assert.equal(isValidCloudAgentParts(['unit-1', 'unit-1']), false);
  assert.equal(isValidCloudAgentParts(['unit-1', 'not-a-part']), false);

  const workflow = load(
    readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8')
  );
  const job = workflow.jobs['cloud-agent-next'];
  assert.equal(job.if, "needs.changes.outputs.cloud_agent_next_parts != '[]'");
  assert.equal(
    job.strategy.matrix.part,
    '${{ fromJSON(needs.changes.outputs.cloud_agent_next_parts) }}'
  );

  const steps = Object.fromEntries(job.steps.map(step => [step.name, step]));
  const expectedCommands = [
    [
      'Typecheck the fake-LLM harness',
      "matrix.part == 'other'",
      'pnpm --filter cloud-agent-next typecheck:fake-llm',
    ],
    [
      'Run cloud-agent-next unit tests',
      "startsWith(matrix.part, 'unit-')",
      'pnpm --filter cloud-agent-next test --shard="$SHARD/8"',
    ],
    [
      'Run cloud-agent-next Workers tests',
      "startsWith(matrix.part, 'workers-')",
      'pnpm --filter cloud-agent-next run test:integration --shard="$SHARD/48"',
    ],
    [
      'Test AWS runtime bundle and launch document',
      "matrix.part == 'other'",
      'pnpm --filter cloud-agent-next test:aws-runtime-bundle',
    ],
    [
      'Test AWS templates',
      "matrix.part == 'other'",
      'pnpm --filter cloud-agent-next test:aws-templates',
    ],
    [
      'Test cloud-agent-next checkers',
      "matrix.part == 'other'",
      'pnpm --filter cloud-agent-next test:checkers',
    ],
    [
      'Check cloud-agent-next duplication',
      "matrix.part == 'other'",
      'pnpm --filter cloud-agent-next check:duplication',
    ],
    [
      'Run the wrapper process tests',
      "matrix.part == 'wrapper-process'",
      'bun test ./src/control-plane/process.test.ts',
    ],
    [
      'Run the other wrapper tests',
      "startsWith(matrix.part, 'wrapper-other-')",
      'bun test "${files[@]}"',
    ],
    [
      'Run Cloud Agent Postgres aggregate tests',
      "startsWith(matrix.part, 'other-pg-')",
      'NODE_ENV=development pnpm drizzle migrate && pnpm --filter cloud-agent-next test:postgres --shard="$SHARD/3"',
    ],
  ];
  for (const [name, condition, command] of expectedCommands) {
    const step = steps[name];
    assert.ok(step, `${name} exists`);
    assert.equal(step.if, condition, `${name} condition`);
    assert.ok(String(step.run).includes(command), `${name} runs ${command}`);
  }
  const bundleBuild = steps['Build wrapper bundles with isolated production dependencies'];
  assert.ok(bundleBuild, 'isolated bundle build exists');
  assert.equal(bundleBuild.if, "matrix.part == 'other'");
  assert.ok(String(bundleBuild.run).includes('bun install --production'));
  assert.ok(String(bundleBuild.run).includes('bun run build.ts --install-dir "$build_dir/bin"'));
  const otherWrapper = steps['Run the other wrapper tests'];
  assert.ok(
    String(otherWrapper.run).includes("find src -name '*.test.ts' ! -name 'process.test.ts'")
  );
  assert.ok(String(otherWrapper.run).includes('awk -v shard="$SHARD"'));
});

test('watermark lookup failure selects the dependency parts', () => {
  const plan = planCloudAgentParts({
    eventName: 'push',
    watermarkFound: false,
    own: false,
    changed: false,
    affected: dependencyUnitShards,
  });
  assert.deepEqual(plan.parts, [...CLOUD_AGENT_FULL_PARTS]);
  assert.ok(plan.parts.includes('unit-1'));
  assert.ok(plan.parts.includes('workers-48'));

  const base = selectCloudAgentBase({
    watermarkFound: false,
    watermarkSha: '',
    previousPushSha: '2'.repeat(40),
    headSha: '3'.repeat(40),
  });
  assert.equal(base, '');
});

test('main push dependency selection preserves unit shards and targeted unit files', () => {
  const unitShards = planCloudAgentParts({
    eventName: 'push',
    affected: dependencyUnitShards,
  });
  assert.deepEqual(unitShards.parts, [...CLOUD_AGENT_UNIT_PARTS]);
  assert.deepEqual(unitShards.targetedFiles, []);
  assert.equal(unitShards.targetedFromTestOnly, false);

  const unitTargeted = planCloudAgentParts({
    eventName: 'push',
    affected: dependencyUnitTargeted,
  });
  assert.deepEqual(unitTargeted.parts, ['unit-targeted']);
  assert.deepEqual(unitTargeted.targetedFiles, [envTest]);
  assert.equal(unitTargeted.targetedFromTestOnly, true);

  const dependency = planCloudAgentParts({
    eventName: 'push',
    affected: dependencyFull,
  });
  assert.deepEqual(dependency.parts, [...CLOUD_AGENT_FULL_PARTS]);
});
