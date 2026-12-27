import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { load } from 'js-yaml';

import {
  CLOUD_AGENT_FULL_PARTS,
  CLOUD_AGENT_UNIT_PARTS,
  isValidCloudAgentParts,
  planCloudAgentParts,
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
  assert.deepEqual(workers.targetedFiles, [workersFile]);
  assert.equal(workers.targetedFromTestOnly, false);

  const wrapperFile = 'services/cloud-agent-next/wrapper/src/control-plane/connection.test.ts';
  const wrapper = selectionFor({
    changedFiles: [wrapperFile],
    eventName: 'pull_request',
    affected: {},
  });
  assert.deepEqual(wrapper.parts, ['wrapper-targeted']);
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

  const withWorkflow = selectionFor({
    changedFiles: [
      'services/cloud-agent-next/src/uts-local-credentials.test.ts',
      '.github/workflows/ci.yml',
    ],
    eventName: 'pull_request',
    affected: {},
  });
  assert.deepEqual(withWorkflow.parts, [...CLOUD_AGENT_FULL_PARTS]);
});

test('invalid base selects every part except on merge groups', () => {
  for (const eventName of ['pull_request', 'push']) {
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
  const mergeGroup = planCloudAgentParts({
    eventName: 'merge_group',
    baseValid: false,
    own: false,
    targetedParts: ['unit-targeted'],
    affected: {},
  });
  assert.deepEqual(mergeGroup.parts, []);
  assert.deepEqual(mergeGroup.targetedFiles, []);
  assert.equal(mergeGroup.targetedFromTestOnly, false);
  const filtered = selectionFor({
    changedFiles: [],
    eventName: 'merge_group',
    baseValid: false,
    affected: {},
  });
  assert.deepEqual(filtered.parts, []);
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
    assert.deepEqual(plan.targetedFiles, [], changedFiles[0]);
    assert.equal(plan.targetedFromTestOnly, false, changedFiles[0]);
  }

  for (const file of [
    '.github/workflows/ci.yml',
    'scripts/ci/cloud-agent-plan.mjs',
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
    assert.deepEqual(plan.targetedFiles, [], file);
  }
});

test('merge group selects no Cloud Agent parts while push keeps the dependency selection', () => {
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
    const mergeGroup = selectionFor({
      changedFiles,
      eventName: 'merge_group',
      affected,
    });
    assert.deepEqual(mergeGroup.parts, [], changedFiles[0]);
    assert.deepEqual(mergeGroup.targetedFiles, [], changedFiles[0]);
    assert.equal(mergeGroup.targetedFromTestOnly, false, changedFiles[0]);

    const push = selectionFor({ changedFiles, eventName: 'push', affected });
    assert.deepEqual(push.parts, expected, changedFiles[0]);
    if (targetedFiles) {
      assert.deepEqual(push.targetedFiles, targetedFiles, changedFiles[0]);
      assert.equal(push.targetedFromTestOnly, targetedFromTestOnly, changedFiles[0]);
    }
  }

  const ownSource = ['services/cloud-agent-next/src/index.ts'];
  assert.deepEqual(
    selectionFor({ changedFiles: ownSource, eventName: 'pull_request', affected: {} }).parts,
    [...CLOUD_AGENT_FULL_PARTS]
  );
  assert.deepEqual(
    selectionFor({
      changedFiles: ['packages/db/src/schema.ts'],
      eventName: 'pull_request',
      affected: dependencyAll,
    }).parts,
    []
  );
  assert.deepEqual(
    selectionFor({
      changedFiles: ['apps/web/src/lib/example.ts'],
      eventName: 'pull_request',
      affected: dependencyUnitTargeted,
    }).parts,
    []
  );
  const ownLeaf = ['services/cloud-agent-next/test/integration/sandbox-control-v2.test.ts'];
  const pullRequestLeaf = selectionFor({
    changedFiles: ownLeaf,
    eventName: 'pull_request',
    affected: {},
  });
  assert.deepEqual(pullRequestLeaf.parts, ['workers-targeted']);
  assert.deepEqual(pullRequestLeaf.targetedFiles, ownLeaf);

  for (const targetedParts of [['unit-1'], ['workers-targeted'], ['wrapper-targeted']]) {
    const targeted = planCloudAgentParts({
      eventName: 'merge_group',
      own: false,
      changed: false,
      targetedParts,
      targetedFiles: ownLeaf,
      affected: dependencyFull,
    });
    assert.deepEqual(targeted.parts, [], targetedParts[0]);
    assert.deepEqual(targeted.targetedFiles, [], targetedParts[0]);
    assert.equal(targeted.targetedFromTestOnly, false, targetedParts[0]);
  }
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
    if (targetedFiles) {
      assert.deepEqual(plan.targetedFiles, targetedFiles, changedFiles[0]);
      assert.equal(plan.targetedFromTestOnly, targetedFromTestOnly, changedFiles[0]);
    }
  }
});

const plannerScript = fileURLToPath(new URL('./cloud-agent-plan.mjs', import.meta.url));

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
      expectedParts: [],
    },
    {
      eventName: 'merge_group',
      changedFiles: ['scripts/ci/cloud-agent-plan.mjs'],
      affected: {},
      expectedParts: [],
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
      assert.deepEqual(JSON.parse(outputs.targeted_files), expectedFiles ?? [], label);
      assert.equal(outputs.targeted_from_test_only, String(expectedFromTestOnly), label);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Cloud Agent planner step fails when the planner writes no parts line', () => {
  const workflow = load(
    readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8')
  );
  const plannerStep = workflow.jobs.changes.steps.find(step => step.id === 'cloud_agent');
  assert.ok(plannerStep, 'planner step exists');
  const root = mkdtempSync(join(tmpdir(), 'cloud-agent-planner-silent-'));
  try {
    mkdirSync(join(root, 'scripts', 'ci'), { recursive: true });
    const outputFile = join(root, 'output');
    for (const [name, body] of [
      ['prints nothing', ''],
      ['prints other outputs only', "process.stdout.write('targeted_files=[]\\n');\n"],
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
      assert.match(result.stderr, /wrote no parts line/, name);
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

  const labeled = selectionFor({
    changedFiles: ['packages/db/src/schema.ts'],
    eventName: 'pull_request',
    affected: dependencyAll,
    labels: ['ci:full'],
  });
  assert.deepEqual(labeled.parts, [...CLOUD_AGENT_FULL_PARTS]);
  assert.deepEqual(labeled.targetedFiles, []);

  const labeledLeaf = selectionFor({
    changedFiles: ['services/cloud-agent-next/test/integration/sandbox-control-v2.test.ts'],
    eventName: 'pull_request',
    affected: {},
    labels: ['ci:full'],
  });
  assert.deepEqual(labeledLeaf.parts, [...CLOUD_AGENT_FULL_PARTS]);

  const mergeGroup = selectionFor({
    changedFiles: ['packages/web-shared/src/lib/example.ts'],
    eventName: 'merge_group',
    affected: dependencyUnitShards,
    labels: ['ci:full'],
  });
  assert.deepEqual(mergeGroup.parts, []);

  const push = selectionFor({
    changedFiles: ['apps/web/src/lib/example.ts'],
    eventName: 'push',
    affected: dependencyUnitTargeted,
    labels: ['ci:full'],
  });
  assert.deepEqual(push.parts, ['unit-targeted']);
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
