import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  DEFAULT_MAX_JOB_RECORD_BYTES,
  EXECUTION_RECORD_BATCH_SCHEMA,
  EXECUTION_RECORD_MARKER,
  EXECUTION_RECORD_SCHEMA,
  EXECUTION_RECORD_TRAILER_SCHEMA,
  RECORD_FLUSH_MAX_MS,
  RECORD_WRITE_TIMEOUT_MS,
  buildScriptCommandRecord,
  createExecutionRecordEmitter,
  createExecutionTreeResolver,
  decodeExecutionRecordLines,
  decodeScriptOutput,
  executionRecordKey,
  executionRecordsEnabled,
  executionStatusOfEntry,
  extractFailureLines,
  failureFingerprintFor,
  normalizeExecutionReport,
  redactSensitiveText,
  resolveExecutionTree,
} from './execution-record.mjs';
import { runWithFlakeTelemetry } from './run-with-flake-telemetry.mjs';
import { createExecutableTempDir } from './run-test-scripts.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const FIXTURES_ROOT = join(REPO_ROOT, 'scripts', 'ci', 'execution-report-fixtures');
const RUN_TEST_SCRIPTS_MODULE_URL = pathToFileURL(
  join(REPO_ROOT, 'scripts', 'ci', 'run-test-scripts.mjs')
).href;

test('createExecutableTempDir can be imported from a cwd without dev/', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'ci-no-dev-cwd-'));
  try {
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `import { createExecutableTempDir } from ${JSON.stringify(RUN_TEST_SCRIPTS_MODULE_URL)}; if (typeof createExecutableTempDir !== 'function') process.exit(2);`,
      ],
      { cwd, encoding: 'utf8' }
    );
    assert.equal(result.status, 0, result.stderr);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('createExecutableTempDir joins GIT_CEILING_DIRECTORIES with the platform delimiter', () => {
  const root = mkdtempSync(join(tmpdir(), 'ci-ceiling-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  try {
    const temp = createExecutableTempDir({
      env: { ...process.env, GITHUB_WORKSPACE: workspace, GIT_CEILING_DIRECTORIES: '/existing' },
      cwd: workspace,
    });
    try {
      assert.equal(temp.env.GIT_CEILING_DIRECTORIES, `${temp.dir}${delimiter}/existing`);
    } finally {
      temp.cleanup();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('createExecutableTempDir cleanup swallows removal errors', () => {
  const root = mkdtempSync(join(tmpdir(), 'ci-cleanup-error-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  try {
    const temp = createExecutableTempDir({
      env: { ...process.env, GITHUB_WORKSPACE: workspace },
      cwd: workspace,
      removeDir: () => {
        throw new Error('EBUSY');
      },
    });
    assert.doesNotThrow(() => temp.cleanup());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const WRAPPER_CLI = join(REPO_ROOT, 'scripts', 'ci', 'run-with-flake-telemetry.mjs');
const WRAPPER_MODULE_URL = pathToFileURL(WRAPPER_CLI).href;
const SHA = 'b'.repeat(40);
const BASE_CONTEXT = {
  repoRoot: '/repo',
  repo: 'Kilo-Org/cloud',
  workflow: 'CI',
  event: 'pull_request',
  runId: '12345',
  runAttempt: '1',
  job: 'web-test (1/36)',
  shard: '1',
  testedSha: SHA,
  tree: SHA,
};

const FLAKE_EVENT_KEYS = [
  'attempt1ErrorHash',
  'attempt1Excerpt',
  'attempt2DurationMs',
  'event',
  'job',
  'repo',
  'sha',
  'testFile',
  'testName',
  'timestamp',
  'workflow',
].sort();

function findRunnerBinary(runner, repoRoot = REPO_ROOT) {
  const candidates =
    runner === 'jest'
      ? [
          join(repoRoot, 'apps', 'web', 'node_modules', '.bin', 'jest'),
          join(repoRoot, 'node_modules', '.bin', 'jest'),
        ]
      : [
          join(repoRoot, 'apps', 'mobile', 'node_modules', '.bin', 'vitest'),
          join(repoRoot, 'packages', 'env-config', 'node_modules', '.bin', 'vitest'),
          join(repoRoot, 'services', 'usage-ingest', 'node_modules', '.bin', 'vitest'),
          join(repoRoot, 'node_modules', '.bin', 'vitest'),
        ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      try {
        return realpathSync(candidate);
      } catch {
        return candidate;
      }
    }
  }
  return null;
}

function passedAssertion(fullName) {
  return { fullName, title: fullName, status: 'passed', failureMessages: [] };
}

function failedAssertion(fullName, message) {
  return {
    fullName,
    title: fullName.split(' ').at(-1),
    status: 'failed',
    failureMessages: [message],
  };
}

function reportEntry(name, status, assertions = [], extra = {}) {
  return {
    name,
    status,
    message: '',
    assertionResults: assertions,
    ...extra,
  };
}

function jsonReport(testResults, { failed = 0 } = {}) {
  return {
    numFailedTestSuites: failed,
    numFailedTests: failed,
    numPassedTestSuites: testResults.length - failed,
    numPassedTests: Math.max(0, testResults.length - failed),
    numTotalTestSuites: testResults.length,
    numTotalTests: testResults.length,
    success: failed === 0,
    testResults,
  };
}

function parseRecordOutput(text) {
  return decodeExecutionRecordLines(text);
}

function parseRecordLines(text) {
  return parseRecordOutput(text).records;
}

function parseWireLines(text) {
  const messages = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith(`${EXECUTION_RECORD_MARKER} `)) continue;
    messages.push(JSON.parse(line.slice(EXECUTION_RECORD_MARKER.length + 1)));
  }
  return messages;
}

function captureStream() {
  const chunks = [];
  return {
    chunks,
    write(chunk, callback) {
      chunks.push(String(chunk));
      if (typeof callback === 'function') callback();
      return true;
    },
    text() {
      return chunks.join('');
    },
  };
}

function fakeTimers() {
  let clock = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => clock,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { at: clock + ms, fn });
      return id;
    },
    clearTimer: id => {
      timers.delete(id);
    },
    advance: ms => {
      clock += ms;
      while (true) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= clock)
          .sort((left, right) => left[1].at - right[1].at)[0];
        if (due === undefined) break;
        timers.delete(due[0]);
        due[1].fn();
      }
    },
    pending: () => timers.size,
  };
}

function makeFakeRunner(
  t,
  { runner = 'jest', reports, exitCodes, stderrFillBytes = 0, stderrFillCall = null }
) {
  const repoRoot = mkdtempSync(join(tmpdir(), `ci-exec-record-${runner}-`));
  const project = runner === 'jest' ? 'apps/web' : 'apps/mobile';
  const root = join(repoRoot, project);
  const binDir = join(root, 'node_modules', '.bin');
  mkdirSync(binDir, { recursive: true });
  const binary = join(binDir, runner);
  const statePath = join(repoRoot, 'runner-state.json');
  writeFileSync(
    statePath,
    JSON.stringify({ calls: [], envs: [], reports, exitCodes, stderrFillBytes, stderrFillCall })
  );
  writeFileSync(
    binary,
    `#!/usr/bin/env node
const fs = require('node:fs');
const statePath = process.env.FAKE_RUNNER_STATE;
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const args = process.argv.slice(2);
state.calls.push(args);
state.envs.push(process.env.NODE_ENV ?? null);
const index = state.calls.length - 1;
const report = state.reports[index];
if (report !== null && report !== undefined) {
  const flag = args.find(arg => arg.startsWith('--outputFile=')) ||
    args.find(arg => arg.startsWith('--outputFile.json='));
  if (flag) {
    const reportPath = flag.slice(flag.indexOf('=') + 1);
    const body = typeof report === 'string' ? report : JSON.stringify(report);
    fs.writeFileSync(reportPath, body);
  }
}
fs.writeFileSync(statePath, JSON.stringify(state));
const fillBytes =
  state.stderrFillCall === null || state.stderrFillCall === index
    ? Number(state.stderrFillBytes ?? 0)
    : 0;
if (fillBytes > 0) {
  try { process.stderr._handle?.setBlocking?.(false); } catch {}
  let remaining = fillBytes;
  const chunk = 'e'.repeat(8192);
  while (remaining > 0) {
    try {
      const written = fs.writeSync(2, chunk.slice(0, Math.min(chunk.length, remaining)));
      remaining -= written;
    } catch { break; }
  }
}
const exitCode = state.exitCodes[Math.min(index, state.exitCodes.length - 1)];
process.exit(exitCode);
`,
    'utf8'
  );
  chmodSync(binary, 0o755);
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  const env = { ...process.env };
  delete env.AXIOM_API_TOKEN;
  delete env.AXIOM_CI_FLAKES_DATASET;
  delete env.AXIOM_API_URL;
  delete env.CI_EXECUTION_RECORDS;
  delete env.GITHUB_TREE;
  Object.assign(env, {
    GITHUB_REPOSITORY: 'Kilo-Org/cloud',
    GITHUB_SHA: SHA,
    GITHUB_WORKFLOW: 'CI',
    GITHUB_JOB: 'web-test (1/36)',
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_RUN_ID: '12345',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_WORKSPACE: repoRoot,
    SHARD: '1',
    CI_FLAKE_REPORT_PATH: join(repoRoot, 'ci-flakes.jsonl'),
    FAKE_RUNNER_STATE: statePath,
  });
  return {
    binary,
    root,
    repoRoot,
    statePath,
    env,
    calls: () => JSON.parse(readFileSync(statePath, 'utf8')).calls,
    envs: () => JSON.parse(readFileSync(statePath, 'utf8')).envs,
    jsonlPath: join(repoRoot, 'ci-flakes.jsonl'),
    file: name => join(root, ...name.split('/')),
    repoFile: name => `${project}/${name}`,
  };
}

async function runWrapper({ runner, fixture, env, recordStream, now, fetchImpl, warn }) {
  return await runWithFlakeTelemetry({
    runner,
    root: fixture.root,
    cwd: fixture.root,
    command: [fixture.binary],
    env,
    recordStream,
    ...(now ? { now } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(warn ? { warn } : {}),
  });
}

function makeShim(fixtureRoot, name, realBinary) {
  const binDir = join(fixtureRoot, 'node_modules', '.bin');
  mkdirSync(binDir, { recursive: true });
  const shim = join(binDir, name);
  writeFileSync(shim, `#!/bin/sh\nexec "${realBinary}" "$@"\n`, 'utf8');
  chmodSync(shim, 0o755);
  return shim;
}

function makeFixtureProject(t, { runner, files, configName, configBody }) {
  const repoRoot = mkdtempSync(join(tmpdir(), `ci-exec-fixture-${runner}-`));
  const project = runner === 'jest' ? 'apps/web' : 'apps/mobile';
  const root = join(repoRoot, project);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, configName), configBody, 'utf8');
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(root, name), body, 'utf8');
  }
  const realBinary = findRunnerBinary(runner);
  if (realBinary === null) {
    throw new Error(`required ${runner} binary is not installed`);
  }
  const binary = makeShim(root, runner, realBinary);
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  const env = { ...process.env };
  delete env.AXIOM_API_TOKEN;
  delete env.AXIOM_CI_FLAKES_DATASET;
  delete env.AXIOM_API_URL;
  delete env.CI_EXECUTION_RECORDS;
  delete env.GITHUB_TREE;
  Object.assign(env, {
    GITHUB_REPOSITORY: 'Kilo-Org/cloud',
    GITHUB_SHA: SHA,
    GITHUB_WORKFLOW: 'CI',
    GITHUB_JOB: runner === 'jest' ? 'web-test (1/36)' : 'mobile-test (1/10)',
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_RUN_ID: '12345',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_WORKSPACE: repoRoot,
    SHARD: '1',
    NODE_ENV: 'test',
    CI_FLAKE_REPORT_PATH: join(repoRoot, 'ci-flakes.jsonl'),
  });
  return {
    binary,
    root,
    repoRoot,
    env,
    file: name => `${project}/${name}`,
  };
}

test('passing files survive temporary report cleanup', async t => {
  const fixture = makeFakeRunner(t, {
    runner: 'jest',
    reports: [],
    exitCodes: [0],
  });
  const report = jsonReport([
    reportEntry(fixture.file('src/a.test.ts'), 'passed', [passedAssertion('passes')], {
      duration: 42,
    }),
  ]);
  writeFileSync(
    fixture.statePath,
    JSON.stringify({ calls: [], envs: [], reports: [report], exitCodes: [0] })
  );
  fixture.env.CI_EXECUTION_RECORDS = '1';
  const stream = captureStream();
  const outcome = await runWrapper({
    runner: 'jest',
    fixture,
    env: fixture.env,
    recordStream: stream,
    fetchImpl: () => assert.fail('no network on clean pass'),
  });
  assert.deepEqual(outcome, { kind: 'clean_pass', exitCode: 0 });
  const records = parseRecordLines(stream.text());
  assert.equal(records.length, 1);
  const [record] = records;
  assert.equal(record.schema, EXECUTION_RECORD_SCHEMA);
  assert.equal(record.runner, 'jest');
  assert.equal(record.file, fixture.repoFile('src/a.test.ts'));
  assert.equal(record.status, 'passed');
  assert.equal(record.attempt, 1);
  assert.equal(record.durationMs, 42);
  assert.equal(record.recovery, 'none');
  assert.equal(record.commandId.includes('attempt1'), true);
  assert.equal(existsSync(fixture.jsonlPath), false);
});

test('first failure remains visible after a successful retry', async t => {
  const fixture = makeFakeRunner(t, {
    runner: 'jest',
    reports: [],
    exitCodes: [1, 0],
  });
  const passing = fixture.file('src/passing.test.ts');
  const flaky = fixture.file('src/flaky.test.ts');
  const attempt1 = jsonReport(
    [
      reportEntry(passing, 'passed', [passedAssertion('stays green')], { duration: 15 }),
      reportEntry(flaky, 'failed', [failedAssertion('flakes on cleanup', 'Error: first flake')], {
        duration: 20,
      }),
    ],
    { failed: 1 }
  );
  const attempt2 = jsonReport(
    [reportEntry(flaky, 'passed', [passedAssertion('flakes on cleanup')], { duration: 18 })],
    { failed: 0 }
  );
  writeFileSync(
    fixture.statePath,
    JSON.stringify({ calls: [], envs: [], reports: [attempt1, attempt2], exitCodes: [1, 0] })
  );
  fixture.env.CI_EXECUTION_RECORDS = '1';
  const stream = captureStream();
  const outcome = await runWrapper({
    runner: 'jest',
    fixture,
    env: fixture.env,
    recordStream: stream,
    fetchImpl: async () => new Response('{}', { status: 200 }),
    now: () => new Date('2026-12-27T00:00:00.000Z'),
  });
  assert.equal(outcome.kind, 'flaked_and_recovered');
  assert.equal(outcome.exitCode, 0);
  const records = parseRecordLines(stream.text());
  const attempt1Records = records.filter(record => record.attempt === 1);
  const attempt2Records = records.filter(record => record.attempt === 2);
  assert.deepEqual(
    attempt1Records
      .map(record => [record.file, record.status, record.recovery])
      .sort((left, right) => left[0].localeCompare(right[0])),
    [
      [fixture.repoFile('src/flaky.test.ts'), 'failed', 'recovered'],
      [fixture.repoFile('src/passing.test.ts'), 'passed', 'none'],
    ]
  );
  assert.equal(
    attempt1Records.find(record => record.file === fixture.repoFile('src/flaky.test.ts'))
      .failureFingerprint.length,
    64
  );
  assert.deepEqual(
    attempt2Records.map(record => [record.file, record.status, record.recovery]),
    [[fixture.repoFile('src/flaky.test.ts'), 'passed', 'recovered']]
  );
  assert.equal(attempt2Records[0].failureFingerprint, null);
});

test('retry records do not double count passing files', async t => {
  const fixture = makeFakeRunner(t, {
    runner: 'vitest',
    reports: [],
    exitCodes: [1, 0],
  });
  const passing = fixture.file('src/passing.test.ts');
  const flaky = fixture.file('src/flaky.mounted.test.tsx');
  const attempt1 = jsonReport(
    [
      reportEntry(passing, 'passed', [passedAssertion('stays green')], { duration: 11 }),
      reportEntry(flaky, 'failed', [failedAssertion('mounts once', 'AssertionError: mount')], {
        duration: 12,
      }),
    ],
    { failed: 1 }
  );
  const attempt2 = jsonReport(
    [
      reportEntry(passing, 'passed', [passedAssertion('stays green')], { duration: 11 }),
      reportEntry(flaky, 'passed', [passedAssertion('mounts once')], { duration: 9 }),
    ],
    { failed: 0 }
  );
  writeFileSync(
    fixture.statePath,
    JSON.stringify({ calls: [], envs: [], reports: [attempt1, attempt2], exitCodes: [1, 0] })
  );
  fixture.env.CI_EXECUTION_RECORDS = '1';
  const stream = captureStream();
  const outcome = await runWrapper({
    runner: 'vitest',
    fixture,
    env: fixture.env,
    recordStream: stream,
    fetchImpl: async () => new Response('{}', { status: 200 }),
  });
  assert.equal(outcome.kind, 'flaked_and_recovered');
  const records = parseRecordLines(stream.text());
  const attempt2Records = records.filter(record => record.attempt === 2);
  assert.deepEqual(
    attempt2Records.map(record => record.file),
    [fixture.repoFile('src/flaky.mounted.test.tsx')]
  );
  assert.equal(
    records.filter(record => record.file === fixture.repoFile('src/passing.test.ts')).length,
    1
  );
  assert.equal(attempt2Records[0].variant, 'mobile-mounted');
});

test('missing retry result remains inconclusive', async t => {
  const fixture = makeFakeRunner(t, {
    runner: 'jest',
    reports: [],
    exitCodes: [1, 0],
  });
  const flaky = fixture.file('src/flaky.test.ts');
  const attempt1 = jsonReport(
    [reportEntry(flaky, 'failed', [failedAssertion('recovers', 'Error: flaky')], { duration: 5 })],
    { failed: 1 }
  );
  writeFileSync(
    fixture.statePath,
    JSON.stringify({ calls: [], envs: [], reports: [attempt1, null], exitCodes: [1, 0] })
  );
  fixture.env.CI_EXECUTION_RECORDS = '1';
  const stream = captureStream();
  const outcome = await runWrapper({
    runner: 'jest',
    fixture,
    env: fixture.env,
    recordStream: stream,
    fetchImpl: async () => new Response('{}', { status: 200 }),
  });
  assert.equal(outcome.kind, 'flaked_and_recovered');
  assert.equal(outcome.exitCode, 0);
  const records = parseRecordLines(stream.text());
  const attempt1Record = records.find(record => record.attempt === 1);
  const attempt2Records = records.filter(record => record.attempt === 2);
  assert.equal(attempt1Record.recovery, 'inconclusive');
  assert.equal(attempt2Records.length, 1);
  assert.equal(attempt2Records[0].file, fixture.repoFile('src/flaky.test.ts'));
  assert.equal(attempt2Records[0].status, 'incomplete');
  assert.equal(attempt2Records[0].recovery, 'inconclusive');
  assert.equal(attempt2Records[0].durationMs, null);
  assert.equal(
    records.some(record => record.attempt === 2 && record.status === 'passed'),
    false
  );
});

test('same file under separate projects remains distinct', async () => {
  const report = jsonReport([
    reportEntry('/repo/src/shared.test.ts', 'passed', [passedAssertion('passes')]),
  ]);
  const webRecord = normalizeExecutionReport({
    runner: 'jest',
    project: 'apps/web',
    variant: 'web',
    root: '/repo',
    attempt: 1,
    report,
    exitCode: 0,
    elapsedMs: 100,
    context: { ...BASE_CONTEXT, commandId: 'cmd-web' },
  })[0];
  const mobileRecord = normalizeExecutionReport({
    runner: 'vitest',
    project: 'apps/mobile',
    variant: 'mobile-pure',
    root: '/repo',
    attempt: 1,
    report,
    exitCode: 0,
    elapsedMs: 100,
    context: { ...BASE_CONTEXT, commandId: 'cmd-mobile' },
  })[0];
  assert.equal(webRecord.file, 'src/shared.test.ts');
  assert.equal(mobileRecord.file, 'src/shared.test.ts');
  assert.notEqual(executionRecordKey(webRecord), executionRecordKey(mobileRecord));
  const stream = captureStream();
  const emitter = createExecutionRecordEmitter({ stream, maxBytes: 8192 });
  const result = await emitter.emit([webRecord, mobileRecord]);
  assert.equal(result.emitted, 2);
  const emitted = parseRecordLines(stream.text());
  assert.equal(emitted.length, 2);
  assert.deepEqual(
    emitted.map(record => [record.project, record.variant]),
    [
      ['apps/web', 'web'],
      ['apps/mobile', 'mobile-pure'],
    ]
  );
});

test('missing or negative duration remains unknown', () => {
  const records = normalizeExecutionReport({
    runner: 'jest',
    project: 'apps/web',
    variant: 'default',
    root: '/repo/apps/web',
    attempt: 1,
    report: jsonReport([
      reportEntry('/repo/apps/web/src/missing.test.ts', 'passed', [passedAssertion('passes')]),
      reportEntry('/repo/apps/web/src/negative.test.ts', 'passed', [passedAssertion('passes')], {
        duration: -5,
      }),
      reportEntry('/repo/apps/web/src/nan.test.ts', 'passed', [passedAssertion('passes')], {
        duration: Number.NaN,
      }),
      reportEntry('/repo/apps/web/src/valid.test.ts', 'passed', [passedAssertion('passes')], {
        duration: 12,
      }),
    ]),
    exitCode: 0,
    elapsedMs: 500,
    context: BASE_CONTEXT,
  });
  assert.deepEqual(
    records.map(record => record.durationMs),
    [null, null, null, 12]
  );
  assert.equal(records[0].commandDurationMs, 500);
  assert.equal(records[1].commandDurationMs, null);
});

test('parallel file durations do not replace command elapsed time', () => {
  const records = normalizeExecutionReport({
    runner: 'jest',
    project: 'apps/web',
    variant: 'default',
    root: '/repo/apps/web',
    attempt: 1,
    report: jsonReport([
      reportEntry('/repo/apps/web/src/a.test.ts', 'passed', [passedAssertion('a')], {
        duration: 100,
      }),
      reportEntry('/repo/apps/web/src/b.test.ts', 'passed', [passedAssertion('b')], {
        duration: 200,
      }),
      reportEntry('/repo/apps/web/src/c.test.ts', 'passed', [passedAssertion('c')], {
        duration: 300,
      }),
    ]),
    exitCode: 0,
    elapsedMs: 9000,
    context: BASE_CONTEXT,
  });
  assert.deepEqual(
    records.map(record => record.durationMs),
    [100, 200, 300]
  );
  assert.deepEqual(
    records.map(record => record.commandDurationMs),
    [9000, null, null]
  );
});

test('script failures retain their command identity', () => {
  const env = {
    GITHUB_REPOSITORY: 'Kilo-Org/cloud',
    GITHUB_SHA: SHA,
    GITHUB_WORKFLOW: 'CI',
    GITHUB_JOB: 'test-scripts (1/2)',
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_RUN_ID: '12345',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_WORKSPACE: '/repo',
  };
  const failed = buildScriptCommandRecord({
    name: 'test:firewall-rules',
    exitCode: 1,
    signal: null,
    elapsedMs: 1234.6,
    output: 'not ok Authorization: ' + 'Bearer abcdefghijklmnop\npassword=supersecret',
    context: { shard: '1/2', repoRoot: '/repo' },
    env,
  });
  assert.equal(failed.runner, 'script');
  assert.equal(failed.commandId, 'test:firewall-rules');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.file, null);
  assert.equal(failed.durationMs, null);
  assert.equal(failed.commandDurationMs, 1235);
  assert.equal(failed.failureFingerprint.length, 64);
  assert.equal(failed.shard, '1/2');
  assert.equal(JSON.stringify(failed).includes('supersecret'), false);
  const passed = buildScriptCommandRecord({
    name: 'test:web-rewrites',
    exitCode: 0,
    signal: null,
    elapsedMs: 10,
    output: '',
    context: { shard: '1/2', repoRoot: '/repo' },
    env,
  });
  assert.equal(passed.commandId, 'test:web-rewrites');
  assert.equal(passed.status, 'passed');
  assert.equal(passed.failureFingerprint, null);
});

test('bounded records contain no raw failure output or outside-root path', async () => {
  const syntheticSecret = 'sk-abcdefghijklmnopqrstuvwx123456';
  const syntheticPassword = 'super-secret-password-value';
  const run = root => {
    const message = [
      `AssertionError: expected password=${syntheticPassword} to equal ${syntheticSecret}`,
      `at Object.<anonymous> (${root}/apps/web/src/fail.test.ts:12:5)`,
    ].join('\n');
    return normalizeExecutionReport({
      runner: 'jest',
      project: 'apps/web',
      variant: 'default',
      root: `${root}/apps/web`,
      attempt: 1,
      report: jsonReport([
        reportEntry(
          `${root}/apps/web/src/fail.test.ts`,
          'failed',
          [failedAssertion('fails with secret', message)],
          { duration: 20 }
        ),
        reportEntry('/etc/passwd', 'failed', [failedAssertion('outside', 'Error: outside')]),
      ]),
      exitCode: 1,
      elapsedMs: 100,
      context: { ...BASE_CONTEXT, repoRoot: root },
    });
  };
  const first = run('/tmp/ci-exec-root-a');
  const second = run('/tmp/ci-exec-root-b');
  const serialized = JSON.stringify([first, second]);
  assert.equal(serialized.includes(syntheticSecret), false);
  assert.equal(serialized.includes(syntheticPassword), false);
  assert.equal(serialized.includes('AssertionError'), false);
  assert.equal(serialized.includes('/etc/passwd'), false);
  assert.equal(serialized.includes('/tmp/ci-exec-root-a'), false);
  assert.equal(first[1].file, 'outside-root');
  assert.equal(first[0].failureFingerprint.length, 64);
  assert.equal(first[0].failureFingerprint, second[0].failureFingerprint);
  assert.notEqual(
    first[0].failureFingerprint,
    normalizeExecutionReport({
      runner: 'jest',
      project: 'apps/web',
      variant: 'default',
      root: '/tmp/ci-exec-root-a/apps/web',
      attempt: 1,
      report: jsonReport([
        reportEntry(
          '/tmp/ci-exec-root-a/apps/web/src/fail.test.ts',
          'failed',
          [failedAssertion('fails with secret', 'AssertionError: different failure')],
          { duration: 20 }
        ),
      ]),
      exitCode: 1,
      elapsedMs: 100,
      context: { ...BASE_CONTEXT, repoRoot: '/tmp/ci-exec-root-a' },
    })[0].failureFingerprint
  );

  const stream = captureStream();
  const maxBytes = 4096;
  const emitter = createExecutionRecordEmitter({ stream, maxBytes });
  const many = Array.from(
    { length: 20 },
    (_value, index) =>
      normalizeExecutionReport({
        runner: 'jest',
        project: 'apps/web',
        variant: 'default',
        root: '/repo/apps/web',
        attempt: 1,
        report: jsonReport([
          reportEntry(`/repo/apps/web/src/file-${index}.test.ts`, 'passed', [
            passedAssertion(`passes ${index}`),
          ]),
        ]),
        exitCode: 0,
        elapsedMs: 10,
        context: { ...BASE_CONTEXT, commandId: 'cmd-many' },
      })[0]
  );
  const result = await emitter.emit(many);
  const output = stream.text();
  assert.ok(Buffer.byteLength(output, 'utf8') <= maxBytes);
  const parsed = parseRecordOutput(output);
  const records = parsed.records;
  assert.equal(parsed.truncations.length, 0);
  assert.equal(parsed.complete, false);
  const [batch] = parsed.batches;
  assert.equal(batch.truncated, true);
  assert.equal(batch.expectedRows, records.length);
  assert.equal(batch.decodedRows, records.length);
  assert.equal(batch.droppedRows, many.length - records.length);
  assert.equal(result.dropped, batch.droppedRows);
  assert.equal(result.emitted, records.length);
  assert.ok(records.length > 0 && records.length < many.length);
});

test('observation failure preserves existing CI exit status', async t => {
  const explodingStream = {
    write() {
      throw new Error('record stream exploded');
    },
  };
  const passingFixture = makeFakeRunner(t, { runner: 'jest', reports: [], exitCodes: [0] });
  const passedReport = jsonReport([
    reportEntry(passingFixture.file('src/pass.test.ts'), 'passed', [passedAssertion('passes')]),
  ]);
  writeFileSync(
    passingFixture.statePath,
    JSON.stringify({ calls: [], envs: [], reports: [passedReport], exitCodes: [0] })
  );
  passingFixture.env.CI_EXECUTION_RECORDS = '0';
  const offStream = captureStream();
  const offPass = await runWrapper({
    runner: 'jest',
    fixture: passingFixture,
    env: passingFixture.env,
    recordStream: offStream,
  });
  assert.deepEqual(offPass, { kind: 'clean_pass', exitCode: 0 });
  assert.equal(offStream.text(), '');

  passingFixture.env.CI_EXECUTION_RECORDS = '1';
  const warnedPass = await runWrapper({
    runner: 'jest',
    fixture: passingFixture,
    env: passingFixture.env,
    recordStream: explodingStream,
  });
  assert.deepEqual(warnedPass, { kind: 'clean_pass', exitCode: 0 });

  const failingFixture = makeFakeRunner(t, {
    runner: 'jest',
    reports: [],
    exitCodes: [7],
  });
  const failedFiles = Array.from({ length: 4 }, (_value, index) =>
    reportEntry(failingFixture.file(`src/fail-${index}.test.ts`), 'failed', [
      failedAssertion(`fails ${index}`, `Error: systemic ${index}`),
    ])
  );
  writeFileSync(
    failingFixture.statePath,
    JSON.stringify({
      calls: [],
      envs: [],
      reports: [jsonReport(failedFiles, { failed: failedFiles.length })],
      exitCodes: [7],
    })
  );
  failingFixture.env.CI_EXECUTION_RECORDS = '1';
  const warnedFail = await runWrapper({
    runner: 'jest',
    fixture: failingFixture,
    env: failingFixture.env,
    recordStream: explodingStream,
    fetchImpl: () => assert.fail('no network on failed tests'),
  });
  assert.equal(warnedFail.kind, 'failed');
  assert.equal(warnedFail.exitCode, 7);
  assert.equal(warnedFail.reason, 'systemic');
});

test('legacy ci-flake-v1 remains schema compatible', async t => {
  const fixture = makeFakeRunner(t, { runner: 'jest', reports: [], exitCodes: [1, 0] });
  const file = fixture.file('src/recovered.test.ts');
  const attempt1 = jsonReport(
    [reportEntry(file, 'failed', [failedAssertion('recovers', 'Error: flaky')])],
    { failed: 1 }
  );
  const attempt2 = jsonReport([reportEntry(file, 'passed', [passedAssertion('recovers')])]);
  writeFileSync(
    fixture.statePath,
    JSON.stringify({ calls: [], envs: [], reports: [attempt1, attempt2], exitCodes: [1, 0] })
  );
  const observed = [];
  const originalDateNow = Date.now;
  Date.now = () => 1_700_000_000_000;
  try {
    for (const enabled of ['0', '1']) {
      writeFileSync(
        fixture.statePath,
        JSON.stringify({ calls: [], envs: [], reports: [attempt1, attempt2], exitCodes: [1, 0] })
      );
      fixture.env.CI_EXECUTION_RECORDS = enabled;
      if (existsSync(fixture.jsonlPath)) rmSync(fixture.jsonlPath);
      const stream = captureStream();
      const outcome = await runWrapper({
        runner: 'jest',
        fixture,
        env: fixture.env,
        recordStream: stream,
        fetchImpl: async () => new Response('{}', { status: 200 }),
        now: () => new Date('2026-12-27T02:00:00.000Z'),
      });
      assert.equal(outcome.kind, 'flaked_and_recovered', JSON.stringify(outcome));
      assert.equal(outcome.exitCode, 0);
      assert.equal(outcome.events.length, 1);
      const event = outcome.events[0];
      assert.deepEqual(Object.keys(event).sort(), FLAKE_EVENT_KEYS);
      const jsonlEvents = readFileSync(fixture.jsonlPath, 'utf8')
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      assert.deepEqual(jsonlEvents, outcome.events);
      observed.push(event);
    }
  } finally {
    Date.now = originalDateNow;
  }
  assert.deepEqual(observed[0], observed[1]);
  assert.equal(JSON.stringify(observed[0]), JSON.stringify(observed[1]));
});

test('execution record emission is off unless CI_EXECUTION_RECORDS is 1', () => {
  assert.equal(executionRecordsEnabled({}), false);
  assert.equal(executionRecordsEnabled({ CI_EXECUTION_RECORDS: '0' }), false);
  assert.equal(executionRecordsEnabled({ CI_EXECUTION_RECORDS: 'true' }), false);
  assert.equal(executionRecordsEnabled({ CI_EXECUTION_RECORDS: ' 1 ' }), true);
});

function readFixture(name) {
  return JSON.parse(readFileSync(join(FIXTURES_ROOT, name), 'utf8'));
}

function normalizeFixtureRecord(fileName, runner, project, variant) {
  const report = readFixture(fileName);
  const expectedFailed = fileName.includes('-failed') || fileName.includes('load-failure');
  return normalizeExecutionReport({
    runner,
    project,
    variant,
    root: `/repo/${project}`,
    attempt: 1,
    report,
    exitCode: expectedFailed ? 1 : 0,
    elapsedMs: 100,
    context: { ...BASE_CONTEXT, repoRoot: '/repo', commandId: `fixture-${fileName}` },
  });
}

function listTestFiles(relativeDir, pattern) {
  const root = join(REPO_ROOT, ...relativeDir.split('/'));
  const files = [];
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.match(pattern)) {
        files.push(
          full
            .slice(REPO_ROOT.length + 1)
            .split('\\')
            .join('/')
        );
      }
    }
  };
  walk(root);
  return files.sort();
}

function ciRecordsForFiles(paths, { runner, project, job, shard, variant }) {
  const report = jsonReport(
    paths.map(path =>
      reportEntry(`/repo/${path}`, 'passed', [passedAssertion('passes')], {
        startTime: 1_000,
        endTime: 1_012,
      })
    )
  );
  return normalizeExecutionReport({
    runner,
    project,
    variant,
    root: `/repo/${project}`,
    attempt: 1,
    report,
    exitCode: 0,
    elapsedMs: 60_000,
    context: {
      ...BASE_CONTEXT,
      repoRoot: '/repo',
      job,
      shard,
      commandId: `${job}:${project}:${shard}:attempt1`,
      testedSha: 'a'.repeat(40),
      tree: 'b'.repeat(40),
      profile: {
        runtime: runner === 'jest' ? 'node-jest' : 'node-vitest',
        configuration: 'auto',
        toolchain: 'node',
        cache: 'unknown',
        fixture: 'none',
      },
    },
  });
}

function makeClosedStdoutFixture(t, { reportForProject, exitCode }) {
  const repoRoot = mkdtempSync(join(tmpdir(), 'ci-exec-stdout-'));
  const project = join(repoRoot, 'apps', 'web');
  const binDir = join(project, 'node_modules', '.bin');
  mkdirSync(binDir, { recursive: true });
  const binary = join(binDir, 'jest');
  const report = reportForProject(project);
  writeFileSync(
    binary,
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const flag = args.find(arg => arg.startsWith('--outputFile='));
const report = ${JSON.stringify(report)};
setTimeout(() => {
  if (flag) fs.writeFileSync(flag.slice('--outputFile='.length), JSON.stringify(report));
  process.exit(${exitCode});
}, 150);
`,
    'utf8'
  );
  chmodSync(binary, 0o755);
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  const env = { ...process.env };
  delete env.AXIOM_API_TOKEN;
  delete env.AXIOM_CI_FLAKES_DATASET;
  delete env.AXIOM_API_URL;
  delete env.CI_EXECUTION_RECORDS;
  delete env.GITHUB_TREE;
  Object.assign(env, {
    GITHUB_REPOSITORY: 'Kilo-Org/cloud',
    GITHUB_SHA: SHA,
    GITHUB_WORKFLOW: 'CI',
    GITHUB_JOB: 'web-test (1/36)',
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_RUN_ID: '12345',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_WORKSPACE: repoRoot,
    SHARD: '1',
    CI_FLAKE_REPORT_PATH: join(repoRoot, 'ci-flakes.jsonl'),
  });
  return { repoRoot, project, binary, env };
}

function runClosedStdout(fixture, enabled, { closeStderr = false } = {}) {
  return new Promise(resolve => {
    const child = spawn(
      process.execPath,
      [WRAPPER_CLI, '--runner', 'jest', '--root', fixture.project, '--', fixture.binary],
      {
        cwd: fixture.repoRoot,
        env: { ...fixture.env, CI_EXECUTION_RECORDS: enabled },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    child.stdout.destroy();
    if (closeStderr) child.stderr.destroy();
    let stderr = '';
    if (!closeStderr) {
      child.stderr.on('data', chunk => {
        stderr += String(chunk);
      });
    }
    child.on('close', (code, signal) => resolve({ code, signal, stderr }));
  });
}

test('vitest rerun keeps github-actions reporter when GITHUB_ACTIONS is true', async t => {
  const fixture = makeFakeRunner(t, { runner: 'vitest', reports: [], exitCodes: [1, 0] });
  const file = fixture.file('src/flaky.test.ts');
  const attempt1 = jsonReport(
    [reportEntry(file, 'failed', [failedAssertion('recovers', 'Error: flaky')])],
    { failed: 1 }
  );
  const attempt2 = jsonReport([reportEntry(file, 'passed', [passedAssertion('recovers')])]);
  const reset = () => {
    writeFileSync(
      fixture.statePath,
      JSON.stringify({ calls: [], envs: [], reports: [attempt1, attempt2], exitCodes: [1, 0] })
    );
  };
  fixture.env.GITHUB_ACTIONS = 'true';
  reset();
  fixture.env.CI_EXECUTION_RECORDS = '1';
  const onOutcome = await runWrapper({
    runner: 'vitest',
    fixture,
    env: fixture.env,
    recordStream: captureStream(),
    fetchImpl: async () => new Response('{}', { status: 200 }),
  });
  assert.equal(onOutcome.kind, 'flaked_and_recovered');
  const onCalls = fixture.calls();
  assert.deepEqual(onCalls[1].slice(0, 2), ['run', file]);
  assert.equal(onCalls[1].includes('--reporter=github-actions'), true);
  assert.equal(onCalls[1].includes('--reporter=default'), true);
  assert.equal(
    onCalls[1].some(arg => arg.startsWith('--outputFile.json=')),
    true
  );

  reset();
  fixture.env.CI_EXECUTION_RECORDS = '0';
  const offOutcome = await runWrapper({
    runner: 'vitest',
    fixture,
    env: fixture.env,
    recordStream: captureStream(),
    fetchImpl: async () => new Response('{}', { status: 200 }),
  });
  assert.equal(offOutcome.kind, 'flaked_and_recovered');
  assert.deepEqual(fixture.calls()[1], ['run', file]);
});

test('script output is decoded only for failed commands', () => {
  const decodedOnPass = decodeScriptOutput(
    [
      {
        toString() {
          throw new Error('passing output must not be decoded');
        },
      },
    ],
    true
  );
  assert.equal(decodedOnPass, '');
  const failureChunks = [Buffer.from('first line\n'), Buffer.from('Error: failed')];
  assert.equal(decodeScriptOutput(failureChunks, false), 'first line\nError: failed');
});

test('runner lookup finds the Vitest installed for the wiring job', t => {
  const root = mkdtempSync(join(tmpdir(), 'ci-runner-lookup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const envConfigVitest = join(root, 'packages', 'env-config', 'node_modules', '.bin', 'vitest');
  mkdirSync(join(root, 'packages', 'env-config', 'node_modules', '.bin'), { recursive: true });
  writeFileSync(envConfigVitest, '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(findRunnerBinary('vitest', root), realpathSync(envConfigVitest));
  rmSync(envConfigVitest);
  const usageIngestVitest = join(
    root,
    'services',
    'usage-ingest',
    'node_modules',
    '.bin',
    'vitest'
  );
  mkdirSync(join(root, 'services', 'usage-ingest', 'node_modules', '.bin'), { recursive: true });
  writeFileSync(usageIngestVitest, '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(findRunnerBinary('vitest', root), realpathSync(usageIngestVitest));
  assert.equal(findRunnerBinary('vitest', mkdtempSync(join(root, 'empty-'))), null);
  const webJest = join(root, 'apps', 'web', 'node_modules', '.bin', 'jest');
  mkdirSync(join(root, 'apps', 'web', 'node_modules', '.bin'), { recursive: true });
  writeFileSync(webJest, '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(findRunnerBinary('jest', root), realpathSync(webJest));
});

test('real runner report fixtures map statuses', () => {
  const manifest = JSON.parse(readFileSync(join(FIXTURES_ROOT, 'manifest.json'), 'utf8'));
  assert.match(manifest.recordedWith.jest, /^30\./);
  assert.match(manifest.recordedWith.vitest, /^5\./);
  for (const fixtureFile of manifest.fixtures) {
    assert.equal(existsSync(join(FIXTURES_ROOT, fixtureFile)), true, fixtureFile);
  }
  const cases = [
    ['jest-passed.json', 'jest', 'apps/web', 'default', 'passed'],
    ['jest-failed.json', 'jest', 'apps/web', 'default', 'failed'],
    ['jest-mixed-skip.json', 'jest', 'apps/web', 'default', 'passed'],
    ['jest-all-skipped.json', 'jest', 'apps/web', 'default', 'skipped'],
    ['jest-todo.json', 'jest', 'apps/web', 'default', 'skipped'],
    ['jest-load-failure.json', 'jest', 'apps/web', 'default', 'failed'],
    ['vitest-passed.json', 'vitest', 'apps/mobile', 'auto', 'passed'],
    ['vitest-failed.json', 'vitest', 'apps/mobile', 'auto', 'failed'],
    ['vitest-mixed-skip.json', 'vitest', 'apps/mobile', 'auto', 'passed'],
    ['vitest-all-skipped.json', 'vitest', 'apps/mobile', 'auto', 'skipped'],
    ['vitest-todo.json', 'vitest', 'apps/mobile', 'auto', 'skipped'],
    ['vitest-load-failure.json', 'vitest', 'apps/mobile', 'auto', 'failed'],
  ];
  for (const [fileName, runner, project, variant, expectedStatus] of cases) {
    const report = readFixture(fileName);
    for (const entry of report.testResults) {
      assert.equal(Object.hasOwn(entry, 'duration'), false, `${fileName} uses startTime/endTime`);
    }
    const records = normalizeFixtureRecord(fileName, runner, project, variant);
    assert.equal(records.length, 1, fileName);
    assert.equal(records[0].file.startsWith(`${project}/`), true, fileName);
    assert.equal(records[0].status, expectedStatus, fileName);
    if (records[0].status === 'failed') {
      assert.equal(records[0].failureFingerprint.length, 64, fileName);
    } else {
      assert.equal(records[0].failureFingerprint, null, fileName);
    }
  }
});

test('duration is null when no test executed', () => {
  for (const [fileName, runner, project] of [
    ['jest-all-skipped.json', 'jest', 'apps/web'],
    ['jest-todo.json', 'jest', 'apps/web'],
    ['jest-load-failure.json', 'jest', 'apps/web'],
    ['vitest-all-skipped.json', 'vitest', 'apps/mobile'],
    ['vitest-todo.json', 'vitest', 'apps/mobile'],
    ['vitest-load-failure.json', 'vitest', 'apps/mobile'],
  ]) {
    const records = normalizeFixtureRecord(fileName, runner, project, 'auto');
    assert.equal(records[0].durationMs, null, fileName);
  }
  for (const [fileName, runner, project] of [
    ['jest-mixed-skip.json', 'jest', 'apps/web'],
    ['vitest-mixed-skip.json', 'vitest', 'apps/mobile'],
  ]) {
    const records = normalizeFixtureRecord(fileName, runner, project, 'auto');
    assert.equal(typeof records[0].durationMs, 'number', fileName);
    assert.ok(records[0].durationMs > 0, fileName);
  }
});

test('script failure fingerprint uses extracted failure lines without durations', () => {
  const passingPrefix = timingSuffix =>
    Array.from(
      { length: 60 },
      (_value, index) => `ok ${index} passes (${index}.${timingSuffix}ms)`
    ).join('\n');
  const outputA = [
    passingPrefix('1'),
    '✖ fails expectation (12.3ms)',
    'Error: expected 1 to be 2',
    'expected: 1',
    'actual: 2',
    '# fail 1',
  ].join('\n');
  const outputB = [
    passingPrefix('9'),
    '✖ fails expectation (98.7ms)',
    'Error: expected 1 to be 2',
    'expected: 1',
    'actual: 2',
    '# fail 1',
  ].join('\n');
  const outputC = [passingPrefix('1'), '✖ fails other (12.3ms)', 'Error: expected 3 to be 4'].join(
    '\n'
  );
  const build = output =>
    buildScriptCommandRecord({
      name: 'test:example',
      exitCode: 1,
      signal: null,
      elapsedMs: 100,
      output,
      context: { repoRoot: '/repo' },
      env: {
        GITHUB_REPOSITORY: 'Kilo-Org/cloud',
        GITHUB_SHA: SHA,
        GITHUB_WORKFLOW: 'CI',
        GITHUB_JOB: 'test-scripts (1/2)',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_RUN_ID: '12345',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_WORKSPACE: '/repo',
      },
    });
  const recordA = build(outputA);
  const recordB = build(outputB);
  const recordC = build(outputC);
  assert.equal(recordA.failureFingerprint.length, 64);
  assert.equal(recordA.failureFingerprint, recordB.failureFingerprint);
  assert.notEqual(recordA.failureFingerprint, recordC.failureFingerprint);
  const extracted = extractFailureLines(outputA);
  assert.ok(extracted.includes('Error: expected 1 to be 2'));
  assert.equal(extracted.includes('ok 0 passes'), false);
  assert.equal(extracted.includes('12.3ms'), false);
  const noFailureLines = build('ok 1 passes\nok 2 passes');
  assert.equal(noFailureLines.failureFingerprint, null);
});

test('tree is the real git tree or null, never the commit SHA', async t => {
  const fixture = makeFakeRunner(t, { runner: 'jest', reports: [], exitCodes: [0] });
  const report = jsonReport([
    reportEntry(fixture.file('src/a.test.ts'), 'passed', [passedAssertion('passes')]),
  ]);
  writeFileSync(
    fixture.statePath,
    JSON.stringify({ calls: [], envs: [], reports: [report], exitCodes: [0] })
  );
  const git = args => {
    const result = spawnSync('git', ['-C', fixture.repoRoot, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git(['init', '-q']);
  git(['add', '-A']);
  git(['-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-q', '-m', 'init']);
  const commitSha = git(['rev-parse', 'HEAD']);
  const treeSha = git(['rev-parse', 'HEAD^{tree}']);
  fixture.env.CI_EXECUTION_RECORDS = '1';
  fixture.env.GITHUB_SHA = commitSha;
  const stream = captureStream();
  const outcome = await runWrapper({
    runner: 'jest',
    fixture,
    env: fixture.env,
    recordStream: stream,
  });
  assert.equal(outcome.kind, 'clean_pass');
  const [record] = parseRecordLines(stream.text());
  assert.equal(record.testedSha, commitSha);
  assert.equal(record.tree, treeSha);
  assert.notEqual(record.tree, commitSha);

  const nonGit = makeFakeRunner(t, { runner: 'jest', reports: [], exitCodes: [0] });
  writeFileSync(
    nonGit.statePath,
    JSON.stringify({ calls: [], envs: [], reports: [report], exitCodes: [0] })
  );
  nonGit.env.CI_EXECUTION_RECORDS = '1';
  const nonGitStream = captureStream();
  await runWrapper({
    runner: 'jest',
    fixture: nonGit,
    env: nonGit.env,
    recordStream: nonGitStream,
  });
  const [nonGitRecord] = parseRecordLines(nonGitStream.text());
  assert.equal(nonGitRecord.tree, null);
  assert.equal(resolveExecutionTree(fixture.repoRoot), treeSha);
  const scriptRecord = buildScriptCommandRecord({
    name: 'test:tree',
    exitCode: 0,
    context: { repoRoot: '/repo' },
    env: { GITHUB_SHA: commitSha },
  });
  assert.equal(scriptRecord.tree, null);
});

test('closed stdout pipe keeps the wrapped exit status with recording on', async t => {
  const passingFixture = makeClosedStdoutFixture(t, {
    reportForProject: project =>
      jsonReport([
        reportEntry(join(project, 'src', 'pass.test.ts'), 'passed', [passedAssertion('passes')]),
      ]),
    exitCode: 0,
  });
  const offPass = await runClosedStdout(passingFixture, '0');
  const onPass = await runClosedStdout(passingFixture, '1');
  assert.equal(offPass.code, 0);
  assert.equal(onPass.code, 0);
  assert.equal(onPass.stderr.includes("Unhandled 'error' event"), false);
  const offPassBoth = await runClosedStdout(passingFixture, '0', { closeStderr: true });
  const onPassBoth = await runClosedStdout(passingFixture, '1', { closeStderr: true });
  assert.equal(offPassBoth.code, 0);
  assert.equal(onPassBoth.code, 0);

  const failingFixture = makeClosedStdoutFixture(t, {
    reportForProject: project => {
      const entries = Array.from({ length: 4 }, (_value, index) =>
        reportEntry(join(project, 'src', `fail-${index}.test.ts`), 'failed', [
          failedAssertion(`fails ${index}`, `Error: systemic ${index}`),
        ])
      );
      return jsonReport(entries, { failed: entries.length });
    },
    exitCode: 7,
  });
  const offFail = await runClosedStdout(failingFixture, '0');
  const onFail = await runClosedStdout(failingFixture, '1');
  assert.equal(offFail.code, 7);
  assert.equal(onFail.code, 7);
  assert.equal(onFail.code, offFail.code);
  assert.equal(onFail.stderr.includes("Unhandled 'error' event"), false);
  const offFailBoth = await runClosedStdout(failingFixture, '0', { closeStderr: true });
  const onFailBoth = await runClosedStdout(failingFixture, '1', { closeStderr: true });
  assert.equal(onFailBoth.code, offFailBoth.code);
});

async function waitForStderrEnd(child) {
  if (child.stderr.readableEnded) return;
  await new Promise(resolve => child.stderr.once('end', resolve));
}

function waitForChildEvent(child, event, timeoutMs = 60_000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`child did not emit ${event} within ${timeoutMs} ms`));
    }, timeoutMs);
    child.once(event, (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, signal });
    });
    child.once('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}

const SHORT_PIPE_STALL_TIMEOUTS = { recordWriteTimeoutMs: 150, recordFlushTimeoutMs: 300 };
const SLOW_DRAIN_TIMEOUTS = { recordWriteTimeoutMs: 150, recordFlushTimeoutMs: 5_000 };

function wrapperCliScript(args, timeouts) {
  const deps = timeouts ? `, ${JSON.stringify(timeouts)}` : '';
  return [
    `import { runWithFlakeTelemetryCli } from ${JSON.stringify(WRAPPER_MODULE_URL)};`,
    `await runWithFlakeTelemetryCli(${JSON.stringify(args)}${deps});`,
  ].join('\n');
}

function makePipeStallFixture(t, exitCode) {
  const fixture = makeFakeRunner(t, { runner: 'jest', reports: [], exitCodes: [exitCode] });
  const report = jsonReport(
    Array.from({ length: 1_000 }, (_value, index) =>
      reportEntry(fixture.file(`src/file-${index}.test.ts`), 'passed', [passedAssertion('passes')])
    )
  );
  writeFileSync(
    fixture.statePath,
    JSON.stringify({ calls: [], envs: [], reports: [report], exitCodes: [exitCode] })
  );
  fixture.env.CI_EXECUTION_RECORDS = '1';
  return fixture;
}

function spawnPipeStallWrapper(fixture, timeouts) {
  const args = ['--runner', 'jest', '--root', fixture.root, '--', fixture.binary];
  return spawn(
    process.execPath,
    ['--input-type=module', '--eval', wrapperCliScript(args, timeouts)],
    {
      cwd: fixture.repoRoot,
      env: fixture.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
}

test('wrapper exits with child status when the record write stalls on an unread pipe (exit 0)', async t => {
  const fixture = makePipeStallFixture(t, 0);
  const child = spawnPipeStallWrapper(fixture, SHORT_PIPE_STALL_TIMEOUTS);
  let stderr = '';
  child.stderr.on('data', chunk => {
    stderr += String(chunk);
  });
  const result = await waitForChildEvent(child, 'exit', 60_000);
  child.stdout.destroy();
  await waitForStderrEnd(child);
  child.stderr.destroy();
  assert.equal(result.signal, null);
  assert.equal(result.code, 0, stderr);
  assert.doesNotMatch(stderr, /\[execution-record\] warning:/);
});

test('wrapper exits with child status when the record write stalls on an unread pipe (exit 7)', async t => {
  const fixture = makePipeStallFixture(t, 7);
  const child = spawnPipeStallWrapper(fixture, SHORT_PIPE_STALL_TIMEOUTS);
  let stderr = '';
  child.stderr.on('data', chunk => {
    stderr += String(chunk);
  });
  const result = await waitForChildEvent(child, 'exit', 60_000);
  child.stdout.destroy();
  await waitForStderrEnd(child);
  child.stderr.destroy();
  assert.equal(result.signal, null);
  assert.equal(result.code, 7, stderr);
  assert.doesNotMatch(stderr, /\[execution-record\] warning:/);
});

test('wrapper exits with child status when the record write stalls on an unread pipe (read stdout)', async t => {
  const fixture = makePipeStallFixture(t, 0);
  const child = spawnPipeStallWrapper(fixture);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => {
    stdout += String(chunk);
  });
  child.stderr.on('data', chunk => {
    stderr += String(chunk);
  });
  const result = await waitForChildEvent(child, 'close', 60_000);
  assert.equal(result.code, 0, stderr);
  const decoded = decodeExecutionRecordLines(stdout);
  assert.equal(decoded.records.length, 1_000);
  assert.equal(decoded.complete, true);
  assert.equal(decoded.orphanCount, 0);
  assert.equal(decoded.unparsedMarkerLines, 0);
});

test('wrapper exits with child status when the record write stalls on an unread pipe (both unread, exit 0)', async t => {
  const bothUnreadFixture = makePipeStallFixture(t, 0);
  const bothUnreadChild = spawnPipeStallWrapper(bothUnreadFixture, SHORT_PIPE_STALL_TIMEOUTS);
  const bothUnreadResult = await waitForChildEvent(bothUnreadChild, 'exit', 60_000);
  bothUnreadChild.stdout.destroy();
  bothUnreadChild.stderr.destroy();
  assert.equal(bothUnreadResult.signal, null);
  assert.equal(bothUnreadResult.code, 0);
});

test('wrapper exits with child status when the record write stalls on an unread pipe (both unread, exit 7)', async t => {
  const bothUnreadFixture = makePipeStallFixture(t, 7);
  const bothUnreadChild = spawnPipeStallWrapper(bothUnreadFixture, SHORT_PIPE_STALL_TIMEOUTS);
  const bothUnreadResult = await waitForChildEvent(bothUnreadChild, 'exit', 60_000);
  bothUnreadChild.stdout.destroy();
  bothUnreadChild.stderr.destroy();
  assert.equal(bothUnreadResult.signal, null);
  assert.equal(bothUnreadResult.code, 7);
});

test('wrapper exits when the child fills stderr and both pipes are unread, including rerun', async t => {
  const fileCount = 1_000;
  const passedReport = fixture =>
    jsonReport(
      Array.from({ length: fileCount }, (_value, index) =>
        reportEntry(fixture.file(`src/file-${index}.test.ts`), 'passed', [
          passedAssertion('passes'),
        ])
      )
    );
  const makeFixture = ({
    reportsFor,
    exitCodes,
    stderrFillBytes = 200_000,
    stderrFillCall = null,
  }) => {
    const fixture = makeFakeRunner(t, { runner: 'jest', reports: [], exitCodes });
    writeFileSync(
      fixture.statePath,
      JSON.stringify({
        calls: [],
        envs: [],
        reports: reportsFor(fixture),
        exitCodes,
        stderrFillBytes,
        stderrFillCall,
      })
    );
    fixture.env.CI_EXECUTION_RECORDS = '1';
    return fixture;
  };
  const spawnWrapper = fixture => spawnPipeStallWrapper(fixture, SHORT_PIPE_STALL_TIMEOUTS);
  const runBothUnread = async fixture => {
    const child = spawnWrapper(fixture);
    const result = await waitForChildEvent(child, 'exit', 60_000);
    child.stdout.destroy();
    child.stderr.destroy();
    assert.equal(result.signal, null);
    return result.code;
  };
  assert.equal(await runBothUnread(makeFixture({ reportsFor: passedReport, exitCodes: [0] })), 0);
  assert.equal(await runBothUnread(makeFixture({ reportsFor: passedReport, exitCodes: [7] })), 7);
  const rerunFixture = makeFixture({
    reportsFor: fixture => {
      const attempt1 = jsonReport(
        [
          reportEntry(fixture.file('src/file-0.test.ts'), 'failed', [
            failedAssertion('fails first', 'Error: first'),
          ]),
          ...Array.from({ length: fileCount - 1 }, (_value, index) =>
            reportEntry(fixture.file(`src/file-${index + 1}.test.ts`), 'passed', [
              passedAssertion('passes'),
            ])
          ),
        ],
        { failed: 1 }
      );
      const attempt2 = jsonReport([
        reportEntry(fixture.file('src/file-0.test.ts'), 'passed', [passedAssertion('fails first')]),
      ]);
      return [attempt1, attempt2];
    },
    exitCodes: [1, 0],
    stderrFillCall: 1,
  });
  assert.equal(await runBothUnread(rerunFixture), 0);
});

const pipeStallScriptsModuleUrl = pathToFileURL(
  join(REPO_ROOT, 'scripts', 'ci', 'run-test-scripts.mjs')
).href;

function pipeStallScriptsScript(suitesCode, timeouts) {
  const timeoutArgs = Object.entries(timeouts ?? {})
    .map(([name, value]) => `${name}: ${value}`)
    .join(', ');
  const extra = timeoutArgs.length > 0 ? `, ${timeoutArgs}` : '';
  return [
    `import { runTestScriptsCli } from ${JSON.stringify(pipeStallScriptsModuleUrl)};`,
    `await runTestScriptsCli({ suites: ${suitesCode}${extra} });`,
  ].join('\n');
}

const pipeStallPassingSuitesCode =
  "Array.from({ length: 28 }, (_, i) => ['pass-' + i + '-' + 'x'.repeat(8192), ['true']])";

function pipeStallFailingSuitesCode(reportBytes) {
  const failureOutput = `require('node:fs').writeSync(1, 'FAIL_REPORT_START\\n' + 'x'.repeat(${reportBytes}) + '\\nFAIL_REPORT_END_MARKER\\n'); process.exit(7)`;
  return `[...Array.from({ length: 27 }, (_, i) => ['pass-' + i + '-' + 'x'.repeat(8192), ['true']]), ['fail-suite', [process.execPath, '-e', ${JSON.stringify(failureOutput)}]]]`;
}

function spawnPipeStallScripts(suitesCode, timeouts) {
  const env = { ...process.env, CI_EXECUTION_RECORDS: '1' };
  delete env.AXIOM_API_TOKEN;
  delete env.AXIOM_CI_FLAKES_DATASET;
  delete env.AXIOM_API_URL;
  return spawn(
    process.execPath,
    ['--input-type=module', '--eval', pipeStallScriptsScript(suitesCode, timeouts)],
    {
      cwd: REPO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
}

test('run-test-scripts exits when records stall on an unread pipe and flushes failure report (unread stdout, passing)', async () => {
  const child = spawnPipeStallScripts(pipeStallPassingSuitesCode, SHORT_PIPE_STALL_TIMEOUTS);
  let stderr = '';
  child.stderr.on('data', chunk => {
    stderr += String(chunk);
  });
  const result = await waitForChildEvent(child, 'exit', 60_000);
  child.stdout.destroy();
  await waitForStderrEnd(child);
  child.stderr.destroy();
  assert.equal(result.signal, null);
  assert.equal(result.code, 0, stderr);
  assert.doesNotMatch(stderr, /\[execution-record\] warning:/);
});

test('run-test-scripts exits when records stall on an unread pipe and flushes failure report (unread stdout, failing)', async () => {
  const child = spawnPipeStallScripts(pipeStallFailingSuitesCode(200000), SLOW_DRAIN_TIMEOUTS);
  let stderr = '';
  child.stderr.on('data', chunk => {
    stderr += String(chunk);
  });
  const result = await waitForChildEvent(child, 'exit', 60_000);
  child.stdout.destroy();
  await waitForStderrEnd(child);
  child.stderr.destroy();
  assert.equal(result.signal, null);
  assert.equal(result.code, 1, stderr);
  assert.doesNotMatch(stderr, /\[execution-record\] warning:/);
  assert.match(stderr, /--- FAILED: fail-suite ---/);
  assert.match(stderr, /FAIL_REPORT_START/);
  assert.match(stderr, /FAIL_REPORT_END_MARKER/);
});

test('run-test-scripts exits when records stall on an unread pipe and flushes failure report (read stdout)', async () => {
  const child = spawnPipeStallScripts(pipeStallPassingSuitesCode);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => {
    stdout += String(chunk);
  });
  child.stderr.on('data', chunk => {
    stderr += String(chunk);
  });
  const result = await waitForChildEvent(child, 'close', 60_000);
  assert.equal(result.code, 0, stderr);
  const decoded = decodeExecutionRecordLines(stdout);
  assert.equal(decoded.records.length, 28);
  assert.equal(decoded.complete, true);
  assert.equal(decoded.orphanCount, 0);
  assert.equal(decoded.unparsedMarkerLines, 0);
});

test('run-test-scripts exits when records stall on an unread pipe and flushes failure report (slow stderr drain)', async () => {
  const slowChild = spawnPipeStallScripts(pipeStallFailingSuitesCode(600000), SLOW_DRAIN_TIMEOUTS);
  let slowStderr = '';
  let slowBuffered = 0;
  slowChild.stderr.on('data', chunk => {
    slowBuffered += chunk.length;
    slowStderr += String(chunk);
    if (slowBuffered >= 50 * 1024) {
      slowBuffered = 0;
      slowChild.stderr.pause();
      setTimeout(() => slowChild.stderr.resume(), 100);
    }
  });
  const slowResult = await waitForChildEvent(slowChild, 'exit', 60_000);
  slowChild.stdout.destroy();
  slowChild.stderr.destroy();
  assert.equal(slowResult.signal, null);
  assert.equal(slowResult.code, 1);
  assert.ok(slowStderr.length > 500_000);
  assert.match(slowStderr, /--- FAILED: fail-suite ---/);
  assert.match(slowStderr, /FAIL_REPORT_END_MARKER/);
});

test('run-test-scripts exits when records stall on an unread pipe and flushes failure report (stdout closed mid-drain)', async () => {
  const closedStdoutChild = spawnPipeStallScripts(
    pipeStallFailingSuitesCode(600000),
    SLOW_DRAIN_TIMEOUTS
  );
  let closedStdoutStderr = '';
  let closedStdoutBuffered = 0;
  let closedStdoutTimer = null;
  closedStdoutChild.stderr.on('data', chunk => {
    closedStdoutBuffered += chunk.length;
    closedStdoutStderr += String(chunk);
    if (closedStdoutTimer === null) {
      closedStdoutTimer = setTimeout(() => closedStdoutChild.stdout.destroy(), 300);
    }
    if (closedStdoutBuffered >= 50 * 1024) {
      closedStdoutBuffered = 0;
      closedStdoutChild.stderr.pause();
      setTimeout(() => closedStdoutChild.stderr.resume(), 200);
    }
  });
  const closedStdoutResult = await waitForChildEvent(closedStdoutChild, 'exit', 60_000);
  await waitForStderrEnd(closedStdoutChild);
  closedStdoutChild.stderr.destroy();
  assert.equal(closedStdoutResult.signal, null);
  assert.equal(closedStdoutResult.code, 1);
  assert.ok(closedStdoutStderr.length > 500_000);
  assert.match(closedStdoutStderr, /--- FAILED: fail-suite ---/);
  assert.match(closedStdoutStderr, /FAIL_REPORT_END_MARKER/);
});

test('run-test-scripts exits when records stall on an unread pipe and flushes failure report (closed stderr)', async () => {
  const closedStderrChild = spawnPipeStallScripts(pipeStallPassingSuitesCode);
  closedStderrChild.stderr.destroy();
  let closedStderrStdout = '';
  closedStderrChild.stdout.on('data', chunk => {
    closedStderrStdout += String(chunk);
  });
  const closedStderrResult = await waitForChildEvent(closedStderrChild, 'close', 60_000);
  assert.equal(closedStderrResult.code, 0);
  const closedStderrDecoded = decodeExecutionRecordLines(closedStderrStdout);
  assert.equal(closedStderrDecoded.records.length, 28);
  assert.equal(closedStderrDecoded.complete, true);
});

test('run-test-scripts exits when records stall on an unread pipe and flushes failure report (both unread, passing)', async () => {
  const bothUnreadChild = spawnPipeStallScripts(
    pipeStallPassingSuitesCode,
    SHORT_PIPE_STALL_TIMEOUTS
  );
  const bothUnreadResult = await waitForChildEvent(bothUnreadChild, 'exit', 60_000);
  bothUnreadChild.stdout.destroy();
  bothUnreadChild.stderr.destroy();
  assert.equal(bothUnreadResult.signal, null);
  assert.equal(bothUnreadResult.code, 0);
});

test('run-test-scripts exits when records stall on an unread pipe and flushes failure report (both unread, failing)', async () => {
  const bothUnreadChild = spawnPipeStallScripts(
    pipeStallFailingSuitesCode(200000),
    SHORT_PIPE_STALL_TIMEOUTS
  );
  const bothUnreadResult = await waitForChildEvent(bothUnreadChild, 'exit', 60_000);
  bothUnreadChild.stdout.destroy();
  bothUnreadChild.stderr.destroy();
  assert.equal(bothUnreadResult.signal, null);
  assert.equal(bothUnreadResult.code, 1);
});

test('compact command batches fit the largest real shard with margin', () => {
  const mobileFiles = listTestFiles('apps/mobile', /\.test\.[cm]?[jt]sx?$/);
  const webFiles = [
    ...listTestFiles('apps/web', /\.test\.[cm]?[jt]sx?$/),
    ...listTestFiles('packages/web-shared', /\.test\.[cm]?[jt]sx?$/),
    ...listTestFiles('apps/ai-gateway', /\.test\.[cm]?[jt]sx?$/),
  ];
  assert.ok(mobileFiles.length > 0, 'mobile test files exist');
  assert.ok(webFiles.length > 0, 'web test files exist');
  const longest = (files, count) =>
    [...files].sort((left, right) => right.length - left.length).slice(0, count);
  const scenarios = [
    {
      label: 'mobile shard',
      paths: longest(mobileFiles, Math.ceil(mobileFiles.length / 10)),
      options: {
        runner: 'vitest',
        project: 'apps/mobile',
        job: 'mobile-test (1/10)',
        shard: '1',
        variant: 'auto',
      },
    },
    {
      label: 'web full shard',
      paths: longest(webFiles, Math.ceil(webFiles.length / 36)),
      options: {
        runner: 'jest',
        project: 'apps/web',
        job: 'web-test (1/36)',
        shard: '1',
        variant: 'default',
      },
    },
    {
      label: 'web related-sharded worst case',
      paths: longest(webFiles, Math.ceil(webFiles.length / 16)),
      options: {
        runner: 'jest',
        project: 'apps/web',
        job: 'web-test (related 1/16)',
        shard: '1',
        variant: 'default',
      },
    },
  ];
  for (const scenario of scenarios) {
    const records = ciRecordsForFiles(scenario.paths, scenario.options);
    const stream = captureStream();
    const emitter = createExecutionRecordEmitter({ stream });
    emitter.emit(records);
    const output = stream.text();
    const decoded = parseRecordOutput(output);
    assert.equal(decoded.records.length, scenario.paths.length, scenario.label);
    assert.equal(decoded.truncations.length, 0, scenario.label);
    assert.ok(
      Buffer.byteLength(output, 'utf8') < DEFAULT_MAX_JOB_RECORD_BYTES / 2,
      `${scenario.label} fits with margin`
    );
    assert.equal(
      output.split('"repo":"Kilo-Org/cloud"').length - 1,
      2,
      `${scenario.label} writes shared identity in header and trailer`
    );
    const lineCount = output.split('\n').filter(line => line.length > 0).length;
    assert.equal(lineCount, scenario.paths.length + 2, scenario.label);
  }
});

test('failures and retries emit first and the trailer carries the dropped count', async () => {
  const attempt1Report = jsonReport(
    [
      ...Array.from({ length: 20 }, (_value, index) =>
        reportEntry(`/repo/apps/web/src/pass-${index}.test.ts`, 'passed', [
          passedAssertion(`passes ${index}`),
        ])
      ),
      reportEntry('/repo/apps/web/src/fail-a.test.ts', 'failed', [
        failedAssertion('fails a', 'Error: a'),
      ]),
      reportEntry('/repo/apps/web/src/fail-b.test.ts', 'failed', [
        failedAssertion('fails b', 'Error: b'),
      ]),
    ],
    { failed: 2 }
  );
  const attempt2Report = jsonReport(
    [
      reportEntry('/repo/apps/web/src/fail-a.test.ts', 'passed', [passedAssertion('fails a')]),
      reportEntry('/repo/apps/web/src/fail-b.test.ts', 'failed', [
        failedAssertion('fails b', 'Error: b'),
      ]),
    ],
    { failed: 1 }
  );
  const attempt1 = normalizeExecutionReport({
    runner: 'jest',
    project: 'apps/web',
    variant: 'default',
    root: '/repo/apps/web',
    attempt: 1,
    report: attempt1Report,
    exitCode: 1,
    elapsedMs: 1000,
    context: {
      ...BASE_CONTEXT,
      commandId: 'cmd-attempt1',
      recovery: {
        byFile: {
          '/repo/apps/web/src/fail-a.test.ts': 'recovered',
          '/repo/apps/web/src/fail-b.test.ts': 'persistent',
        },
      },
    },
  });
  const attempt2 = normalizeExecutionReport({
    runner: 'jest',
    project: 'apps/web',
    variant: 'default',
    root: '/repo/apps/web',
    attempt: 2,
    report: attempt2Report,
    exitCode: 1,
    elapsedMs: 500,
    context: {
      ...BASE_CONTEXT,
      commandId: 'cmd-attempt2',
      recovery: {
        byFile: {
          '/repo/apps/web/src/fail-a.test.ts': 'recovered',
          '/repo/apps/web/src/fail-b.test.ts': 'persistent',
        },
      },
    },
  });
  const stream = captureStream();
  const emitter = createExecutionRecordEmitter({ stream, maxBytes: 5500 });
  const allRecords = [...attempt1, ...attempt2];
  const result = await emitter.emit(allRecords);
  const parsed = parseRecordOutput(stream.text());
  const records = parsed.records;
  assert.equal(parsed.truncations.length, 0);
  assert.equal(parsed.complete, false);
  const droppedRows = parsed.batches.reduce((sum, batch) => sum + batch.droppedRows, 0);
  assert.equal(droppedRows, allRecords.length - records.length);
  assert.equal(result.dropped, droppedRows);
  assert.ok(droppedRows > 0);
  const priority = record => (record.attempt > 1 ? 0 : record.status === 'failed' ? 1 : 3);
  for (let index = 1; index < records.length; index += 1) {
    assert.ok(
      priority(records[index]) >= priority(records[index - 1]),
      'failed and retried records precede passing records'
    );
  }
  assert.equal(records.filter(record => record.attempt === 2).length, 2);
  assert.equal(
    records.filter(record => record.attempt === 1 && record.status === 'failed').length,
    2
  );
  assert.equal(records[0].attempt, 2);
});

test('rerun exiting non-zero derives recovery per file and keeps missing report inconclusive', async t => {
  const mixed = makeFakeRunner(t, { runner: 'jest', reports: [], exitCodes: [1, 1] });
  const pass = mixed.file('src/pass.test.ts');
  const failA = mixed.file('src/fail-a.test.ts');
  const failB = mixed.file('src/fail-b.test.ts');
  const attempt1 = jsonReport(
    [
      reportEntry(pass, 'passed', [passedAssertion('passes')]),
      reportEntry(failA, 'failed', [failedAssertion('fails a', 'Error: a')]),
      reportEntry(failB, 'failed', [failedAssertion('fails b', 'Error: b')]),
    ],
    { failed: 2 }
  );
  const attempt2 = jsonReport(
    [
      reportEntry(failA, 'passed', [passedAssertion('fails a')]),
      reportEntry(failB, 'failed', [failedAssertion('fails b', 'Error: b')]),
    ],
    { failed: 1 }
  );
  writeFileSync(
    mixed.statePath,
    JSON.stringify({ calls: [], envs: [], reports: [attempt1, attempt2], exitCodes: [1, 1] })
  );
  mixed.env.CI_EXECUTION_RECORDS = '1';
  const mixedStream = captureStream();
  const mixedOutcome = await runWrapper({
    runner: 'jest',
    fixture: mixed,
    env: mixed.env,
    recordStream: mixedStream,
    fetchImpl: () => assert.fail('no network for failed rerun'),
  });
  assert.equal(mixedOutcome.kind, 'failed');
  assert.equal(mixedOutcome.exitCode, 1);
  assert.equal(mixedOutcome.reason, 'attempt2_failed');
  const mixedRecords = parseRecordLines(mixedStream.text());
  const findRecord = (records, attempt, file) =>
    records.find(record => record.attempt === attempt && record.file === file);
  assert.equal(
    findRecord(mixedRecords, 1, mixed.repoFile('src/fail-a.test.ts')).recovery,
    'recovered'
  );
  assert.equal(
    findRecord(mixedRecords, 1, mixed.repoFile('src/fail-b.test.ts')).recovery,
    'persistent'
  );
  assert.equal(findRecord(mixedRecords, 2, mixed.repoFile('src/fail-a.test.ts')).status, 'passed');
  assert.equal(
    findRecord(mixedRecords, 2, mixed.repoFile('src/fail-a.test.ts')).recovery,
    'recovered'
  );
  assert.equal(
    findRecord(mixedRecords, 2, mixed.repoFile('src/fail-b.test.ts')).recovery,
    'persistent'
  );

  const crashed = makeFakeRunner(t, { runner: 'jest', reports: [], exitCodes: [1, 137] });
  const crashA = crashed.file('src/fail-a.test.ts');
  const crashB = crashed.file('src/fail-b.test.ts');
  const crashAttempt1 = jsonReport(
    [
      reportEntry(crashA, 'failed', [failedAssertion('fails a', 'Error: a')]),
      reportEntry(crashB, 'failed', [failedAssertion('fails b', 'Error: b')]),
    ],
    { failed: 2 }
  );
  writeFileSync(
    crashed.statePath,
    JSON.stringify({ calls: [], envs: [], reports: [crashAttempt1, null], exitCodes: [1, 137] })
  );
  crashed.env.CI_EXECUTION_RECORDS = '1';
  const crashStream = captureStream();
  const crashOutcome = await runWrapper({
    runner: 'jest',
    fixture: crashed,
    env: crashed.env,
    recordStream: crashStream,
    fetchImpl: () => assert.fail('no network for crashed rerun'),
  });
  assert.equal(crashOutcome.kind, 'failed');
  assert.equal(crashOutcome.reason, 'attempt2_failed');
  const crashRecords = parseRecordLines(crashStream.text());
  for (const file of [crashA, crashB]) {
    const relative = crashed.repoFile(file.slice(crashed.root.length + 1));
    const attempt1Record = crashRecords.find(
      record => record.attempt === 1 && record.file === relative
    );
    const attempt2Record = crashRecords.find(
      record => record.attempt === 2 && record.file === relative
    );
    assert.equal(attempt1Record.recovery, 'inconclusive');
    assert.equal(attempt2Record.status, 'incomplete');
    assert.equal(attempt2Record.recovery, 'inconclusive');
  }
  assert.equal(
    crashRecords.some(record => record.recovery === 'persistent'),
    false
  );
});

function loadFixtureReport(fileName, fixture, project) {
  const report = JSON.parse(readFileSync(join(FIXTURES_ROOT, fileName), 'utf8'));
  const prefix = `/repo/${project}`;
  return {
    ...report,
    testResults: report.testResults.map(entry => ({
      ...entry,
      name:
        typeof entry.name === 'string' ? entry.name.split(prefix).join(fixture.root) : entry.name,
    })),
  };
}

function assertRecordDuration(record, expectation, label) {
  if (expectation === 'null') {
    assert.equal(record.durationMs, null, `${label} duration is null`);
  } else {
    assert.equal(typeof record.durationMs, 'number', `${label} duration is numeric`);
    assert.ok(record.durationMs > 0, `${label} duration is positive`);
  }
}

test('real suite-level failure fixtures record status, duration, fingerprint and recovery', async t => {
  const cases = [
    {
      runner: 'jest',
      project: 'apps/web',
      persistent: {
        file: 'afterall.test.js',
        attempts: ['jest-afterall-failure.json', 'jest-afterall-retry-failed.json'],
        durations: ['null', 'null'],
      },
      recovery: {
        file: 'afterall-recovery.test.js',
        attempts: ['jest-afterall-recovery-attempt1.json', 'jest-afterall-recovery-attempt2.json'],
        durations: ['null', 'positive'],
      },
    },
    {
      runner: 'jest',
      project: 'apps/web',
      persistent: {
        file: 'beforeall.test.js',
        attempts: ['jest-beforeall-failure.json', 'jest-beforeall-retry-failed.json'],
        durations: ['positive', 'positive'],
      },
      recovery: {
        file: 'beforeall-recovery.test.js',
        attempts: [
          'jest-beforeall-recovery-attempt1.json',
          'jest-beforeall-recovery-attempt2.json',
        ],
        durations: ['positive', 'positive'],
      },
    },
    {
      runner: 'vitest',
      project: 'apps/mobile',
      persistent: {
        file: 'afterall.test.mjs',
        attempts: ['vitest-afterall-failure.json', 'vitest-afterall-retry-failed.json'],
        durations: ['positive', 'positive'],
      },
      recovery: {
        file: 'afterall-recovery.test.mjs',
        attempts: [
          'vitest-afterall-recovery-attempt1.json',
          'vitest-afterall-recovery-attempt2.json',
        ],
        durations: ['positive', 'positive'],
      },
    },
    {
      runner: 'vitest',
      project: 'apps/mobile',
      persistent: {
        file: 'beforeall.test.mjs',
        attempts: ['vitest-beforeall-failure.json', 'vitest-beforeall-retry-failed.json'],
        durations: ['null', 'null'],
      },
      recovery: {
        file: 'beforeall-recovery.test.mjs',
        attempts: [
          'vitest-beforeall-recovery-attempt1.json',
          'vitest-beforeall-recovery-attempt2.json',
        ],
        durations: ['null', 'positive'],
      },
    },
  ];
  for (const testCase of cases) {
    const persistentFixture = makeFakeRunner(t, {
      runner: testCase.runner,
      reports: [],
      exitCodes: [1, 1],
    });
    const persistentReports = testCase.persistent.attempts.map(fileName =>
      loadFixtureReport(fileName, persistentFixture, testCase.project)
    );
    writeFileSync(
      persistentFixture.statePath,
      JSON.stringify({ calls: [], envs: [], reports: persistentReports, exitCodes: [1, 1] })
    );
    persistentFixture.env.CI_EXECUTION_RECORDS = '1';
    const persistentStream = captureStream();
    const persistentOutcome = await runWrapper({
      runner: testCase.runner,
      fixture: persistentFixture,
      env: persistentFixture.env,
      recordStream: persistentStream,
      fetchImpl: () => assert.fail('no network for persistent suite failure'),
    });
    assert.equal(persistentOutcome.kind, 'failed');
    assert.equal(persistentOutcome.reason, 'attempt2_failed');
    const persistentRecords = parseRecordLines(persistentStream.text());
    const persistentFile = persistentFixture.repoFile(testCase.persistent.file);
    const persistentAttempt1 = persistentRecords.find(
      record => record.attempt === 1 && record.file === persistentFile
    );
    const persistentAttempt2 = persistentRecords.find(
      record => record.attempt === 2 && record.file === persistentFile
    );
    assert.ok(persistentAttempt1, `${testCase.runner} persistent attempt 1 record`);
    assert.ok(persistentAttempt2, `${testCase.runner} persistent attempt 2 record`);
    assert.equal(persistentAttempt1.status, 'failed');
    assert.equal(persistentAttempt2.status, 'failed');
    assertRecordDuration(persistentAttempt1, testCase.persistent.durations[0], 'persistent a1');
    assertRecordDuration(persistentAttempt2, testCase.persistent.durations[1], 'persistent a2');
    assert.equal(persistentAttempt1.failureFingerprint.length, 64);
    assert.equal(persistentAttempt2.failureFingerprint.length, 64);
    assert.equal(persistentAttempt1.recovery, 'persistent');
    assert.equal(persistentAttempt2.recovery, 'persistent');

    const recoveryFixture = makeFakeRunner(t, {
      runner: testCase.runner,
      reports: [],
      exitCodes: [1, 0],
    });
    const recoveryReports = testCase.recovery.attempts.map(fileName =>
      loadFixtureReport(fileName, recoveryFixture, testCase.project)
    );
    writeFileSync(
      recoveryFixture.statePath,
      JSON.stringify({ calls: [], envs: [], reports: recoveryReports, exitCodes: [1, 0] })
    );
    recoveryFixture.env.CI_EXECUTION_RECORDS = '1';
    const recoveryStream = captureStream();
    const recoveryOutcome = await runWrapper({
      runner: testCase.runner,
      fixture: recoveryFixture,
      env: recoveryFixture.env,
      recordStream: recoveryStream,
      fetchImpl: async () => new Response('{}', { status: 200 }),
    });
    assert.equal(recoveryOutcome.kind, 'flaked_and_recovered');
    assert.equal(recoveryOutcome.exitCode, 0);
    const recoveryRecords = parseRecordLines(recoveryStream.text());
    const recoveryFile = recoveryFixture.repoFile(testCase.recovery.file);
    const recoveryAttempt1 = recoveryRecords.find(
      record => record.attempt === 1 && record.file === recoveryFile
    );
    const recoveryAttempt2 = recoveryRecords.find(
      record => record.attempt === 2 && record.file === recoveryFile
    );
    assert.ok(recoveryAttempt1, `${testCase.runner} recovery attempt 1 record`);
    assert.ok(recoveryAttempt2, `${testCase.runner} recovery attempt 2 record`);
    assert.equal(recoveryAttempt1.status, 'failed');
    assert.equal(recoveryAttempt2.status, 'passed');
    assertRecordDuration(recoveryAttempt1, testCase.recovery.durations[0], 'recovery a1');
    assertRecordDuration(recoveryAttempt2, testCase.recovery.durations[1], 'recovery a2');
    assert.equal(recoveryAttempt1.failureFingerprint.length, 64);
    assert.equal(recoveryAttempt2.failureFingerprint, null);
    assert.equal(recoveryAttempt1.recovery, 'recovered');
    assert.equal(recoveryAttempt2.recovery, 'recovered');
  }
});

test('execution status follows the decision table', () => {
  const assertion = status => ({
    fullName: 'a test',
    title: 'a test',
    status,
    failureMessages: [],
  });
  const recordFor = (status, assertions, extra = {}) =>
    normalizeExecutionReport({
      runner: 'jest',
      project: 'apps/web',
      variant: 'default',
      root: '/repo/apps/web',
      attempt: 1,
      report: jsonReport([
        reportEntry('/repo/apps/web/src/case.test.ts', status, assertions, extra),
      ]),
      exitCode: 1,
      elapsedMs: 100,
      context: { ...BASE_CONTEXT, commandId: 'status-table' },
    })[0];
  const cases = [
    ['file status failed with passed assertion', 'failed', [assertion('passed')], {}, 'failed'],
    ['failed assertion with focused file', 'focused', [assertion('failed')], {}, 'failed'],
    [
      'failureMessage suite error',
      'passed',
      [assertion('passed')],
      { failureMessage: 'afterAll failed' },
      'failed',
    ],
    [
      'testExecError suite error',
      'passed',
      [assertion('passed')],
      { testExecError: { message: 'boom' } },
      'failed',
    ],
    ['Vitest state fail', 'passed', [assertion('passed')], { state: 'fail' }, 'failed'],
    ['file-level errors', 'passed', [assertion('passed')], { errors: ['file error'] }, 'failed'],
    ['zero assertions', 'passed', [], {}, 'skipped'],
    ['all pending', 'passed', [assertion('pending')], {}, 'skipped'],
    ['all todo', 'focused', [assertion('todo')], {}, 'skipped'],
    ['passed assertion', 'passed', [assertion('passed')], {}, 'passed'],
    ['unknown executed assertion', 'passed', [assertion('unknown')], {}, 'incomplete'],
  ];
  for (const [label, status, assertions, extra, expected] of cases) {
    const record = recordFor(status, assertions, extra);
    assert.equal(record.status, expected, label);
    assert.equal(
      executionStatusOfEntry({ status, assertionResults: assertions, ...extra }),
      expected,
      label
    );
    if (expected === 'failed') {
      assert.equal(record.failureFingerprint.length, 64, label);
    }
  }
});

test('healthy file never becomes incomplete because another file failed', async t => {
  const fixture = makeFakeRunner(t, { runner: 'jest', reports: [], exitCodes: [1, 1] });
  const healthy = fixture.file('src/healthy.test.ts');
  const failA = fixture.file('src/fail-a.test.ts');
  const failB = fixture.file('src/fail-b.test.ts');
  const attempt1 = jsonReport(
    [
      reportEntry(healthy, 'passed', [passedAssertion('passes')]),
      reportEntry(failA, 'failed', [failedAssertion('fails a', 'Error: a')]),
      reportEntry(failB, 'failed', [failedAssertion('fails b', 'Error: b')]),
    ],
    { failed: 2 }
  );
  const attempt2 = jsonReport([reportEntry(failA, 'passed', [passedAssertion('fails a')])]);
  writeFileSync(
    fixture.statePath,
    JSON.stringify({ calls: [], envs: [], reports: [attempt1, attempt2], exitCodes: [1, 1] })
  );
  fixture.env.CI_EXECUTION_RECORDS = '1';
  const stream = captureStream();
  const outcome = await runWrapper({
    runner: 'jest',
    fixture,
    env: fixture.env,
    recordStream: stream,
    fetchImpl: () => assert.fail('no network'),
  });
  assert.equal(outcome.kind, 'failed');
  const records = parseRecordLines(stream.text());
  const healthyRecord = records.find(
    record => record.attempt === 1 && record.file === fixture.repoFile('src/healthy.test.ts')
  );
  assert.equal(healthyRecord.status, 'passed');
  assert.equal(healthyRecord.recovery, 'none');
  const recoveredA = records.find(
    record => record.attempt === 2 && record.file === fixture.repoFile('src/fail-a.test.ts')
  );
  assert.equal(recoveredA.status, 'passed');
  assert.equal(recoveredA.recovery, 'recovered');
  const missingB = records.find(
    record => record.attempt === 2 && record.file === fixture.repoFile('src/fail-b.test.ts')
  );
  assert.equal(missingB.status, 'incomplete');
  assert.equal(missingB.recovery, 'inconclusive');
});

test('file present only in retry report is recorded as attempt-2 row', async t => {
  const fixture = makeFakeRunner(t, { runner: 'jest', reports: [], exitCodes: [1, 0] });
  const failA = fixture.file('src/fail-a.test.ts');
  const extra = fixture.file('src/extra.test.ts');
  const attempt1 = jsonReport(
    [reportEntry(failA, 'failed', [failedAssertion('fails a', 'Error: a')])],
    { failed: 1 }
  );
  const attempt2 = jsonReport([
    reportEntry(failA, 'passed', [passedAssertion('fails a')]),
    reportEntry(extra, 'passed', [passedAssertion('extra passes')]),
  ]);
  writeFileSync(
    fixture.statePath,
    JSON.stringify({ calls: [], envs: [], reports: [attempt1, attempt2], exitCodes: [1, 0] })
  );
  fixture.env.CI_EXECUTION_RECORDS = '1';
  const stream = captureStream();
  const outcome = await runWrapper({
    runner: 'jest',
    fixture,
    env: fixture.env,
    recordStream: stream,
    fetchImpl: async () => new Response('{}', { status: 200 }),
  });
  assert.equal(outcome.kind, 'flaked_and_recovered');
  const records = parseRecordLines(stream.text());
  const extraRecord = records.find(
    record => record.attempt === 2 && record.file === fixture.repoFile('src/extra.test.ts')
  );
  assert.ok(extraRecord, 'extra retry row exists');
  assert.equal(extraRecord.status, 'passed');
  assert.equal(extraRecord.recovery, 'none');
});

test('batch rows carry their command id and headers carry the profile', () => {
  const report = jsonReport([
    reportEntry('/repo/apps/mobile/src/a.test.ts', 'passed', [passedAssertion('passes')]),
  ]);
  const records = normalizeExecutionReport({
    runner: 'vitest',
    project: 'apps/mobile',
    variant: 'auto',
    root: '/repo/apps/mobile',
    attempt: 1,
    report,
    exitCode: 0,
    elapsedMs: 100,
    context: {
      ...BASE_CONTEXT,
      repoRoot: '/repo',
      commandId: 'wire-command',
      profile: {
        runtime: 'node-vitest',
        configuration: 'mobile-pure',
        toolchain: 'node',
        cache: 'warm',
        fixture: 'unit',
      },
    },
  });
  const stream = captureStream();
  const emitter = createExecutionRecordEmitter({ stream });
  emitter.emit(records);
  const output = stream.text();
  const wire = parseWireLines(output);
  const header = wire.find(message => message.schema === EXECUTION_RECORD_BATCH_SCHEMA);
  const trailer = wire.find(message => message.schema === EXECUTION_RECORD_TRAILER_SCHEMA);
  const rows = wire.filter(message => message.file !== undefined);
  assert.ok(header, 'batch header is present');
  assert.ok(trailer, 'batch trailer is present');
  assert.match(header.command, /^c[0-9a-f]+-\d+$/);
  assert.equal(trailer.command, header.command);
  assert.equal(trailer.rows, 1);
  assert.equal(trailer.truncated, false);
  assert.equal(trailer.droppedRows, 0);
  assert.equal(header.profile.cache, 'warm');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].command, header.command);
  assert.equal(Object.hasOwn(rows[0], 'profile'), false);
  const lines = output.split('\n').filter(line => line.length > 0);
  const headerIndex = lines.findIndex(line =>
    line.includes('"schema":"ci-execution-record-batch-v1"')
  );
  const rowIndex = lines.findIndex(line => !line.includes('"schema"'));
  assert.ok(headerIndex >= 0 && rowIndex >= 0);
  const swapped = [...lines];
  [swapped[headerIndex], swapped[rowIndex]] = [swapped[rowIndex], swapped[headerIndex]];
  const decoded = decodeExecutionRecordLines(`${swapped.join('\n')}\n`);
  assert.equal(decoded.records.length, 1);
  assert.equal(decoded.records[0].commandId, 'wire-command');
  assert.equal(decoded.records[0].profile.cache, 'warm');
});

test('decoder reads prefixed downloaded job logs with two processes and foreign lines', async () => {
  const moduleUrl = pathToFileURL(join(REPO_ROOT, 'scripts', 'ci', 'execution-record.mjs')).href;
  const makeScript = commandId =>
    [
      `import { createExecutionRecordEmitter, normalizeExecutionReport } from ${JSON.stringify(moduleUrl)};`,
      'const report = {',
      '  testResults: [{',
      `    name: '/repo/apps/web/src/${commandId}.test.ts',`,
      "    status: 'passed',",
      "    assertionResults: [{ fullName: 'passes', title: 'passes', status: 'passed', failureMessages: [] }],",
      '    startTime: 1000,',
      '    endTime: 1010,',
      '  }],',
      '};',
      "const records = normalizeExecutionReport({ runner: 'jest', project: 'apps/web', variant: 'default', root: '/repo/apps/web', attempt: 1, report, exitCode: 0, elapsedMs: 100, context: { repoRoot: '/repo', repo: 'Kilo-Org/cloud', workflow: 'CI', event: 'pull_request', runId: '1', runAttempt: '1', job: 'web-test (1/36)', shard: '1',",
      `  testedSha: '${SHA}', tree: '${'d'.repeat(40)}', commandId: ${JSON.stringify(commandId)}, profile: { runtime: 'node-jest', configuration: 'default', toolchain: 'node', cache: 'unknown', fixture: 'none' } } });`,
      'const emitter = createExecutionRecordEmitter({ stream: process.stdout });',
      'await emitter.emit(records);',
    ].join('\n');
  const runEmitter = commandId =>
    new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--input-type=module', '--eval', makeScript(commandId)],
        {
          cwd: REPO_ROOT,
        }
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => {
        stdout += String(chunk);
      });
      child.stderr.on('data', chunk => {
        stderr += String(chunk);
      });
      child.on('close', code => {
        if (code === 0) resolve(stdout);
        else reject(new Error(`emitter exited ${code}: ${stderr}`));
      });
    });
  const firstOutput = await runEmitter('process-one-command');
  const secondOutput = await runEmitter('process-two-command');
  const firstHeader = parseWireLines(firstOutput).find(
    message => message.schema === EXECUTION_RECORD_BATCH_SCHEMA
  );
  const secondHeader = parseWireLines(secondOutput).find(
    message => message.schema === EXECUTION_RECORD_BATCH_SCHEMA
  );
  assert.notEqual(firstHeader.command, secondHeader.command);
  const timestamp = '2026-12-27T17:00:00.1234567Z ';
  const prefix = wire =>
    wire
      .trimEnd()
      .split('\n')
      .map(line => `${timestamp}${line}`);
  const firstLines = prefix(firstOutput);
  firstLines.splice(
    1,
    0,
    `${timestamp}[execution-record] not-json-foreign-line`,
    `${timestamp}\x1b[33mforeign runner output\x1b[0m`
  );
  const downloadedLog = [
    `${timestamp}##[group]Run web tests`,
    `${timestamp}\x1b[36mrunner started\x1b[0m`,
    ...firstLines,
    ...prefix(secondOutput),
    `${timestamp}##[endgroup]`,
  ].join('\n');
  const decoded = decodeExecutionRecordLines(downloadedLog);
  assert.equal(decoded.records.length, 2);
  assert.equal(decoded.orphanCount, 0);
  assert.deepEqual(
    decoded.records.map(record => record.commandId).sort(),
    ['process-one-command', 'process-two-command'].sort()
  );
});

test('batch trailers keep rows attributable when a header is damaged and count orphans', async () => {
  const report = jsonReport([
    reportEntry('/repo/apps/web/src/a.test.ts', 'passed', [passedAssertion('a')], {
      startTime: 1_000,
      endTime: 1_010,
    }),
    reportEntry('/repo/apps/web/src/b.test.ts', 'passed', [passedAssertion('b')], {
      startTime: 1_000,
      endTime: 1_012,
    }),
  ]);
  const records = normalizeExecutionReport({
    runner: 'jest',
    project: 'apps/web',
    variant: 'default',
    root: '/repo/apps/web',
    attempt: 1,
    report,
    exitCode: 0,
    elapsedMs: 100,
    context: { ...BASE_CONTEXT, commandId: 'trailer-command' },
  });
  const stream = captureStream();
  const emitter = createExecutionRecordEmitter({ stream });
  emitter.emit(records);
  const lines = stream
    .text()
    .split('\n')
    .filter(line => line.length > 0);
  const headerIndex = lines.findIndex(line =>
    line.includes(`"schema":"${EXECUTION_RECORD_BATCH_SCHEMA}"`)
  );
  const trailerIndex = lines.findIndex(line =>
    line.includes(`"schema":"${EXECUTION_RECORD_TRAILER_SCHEMA}"`)
  );
  assert.ok(headerIndex >= 0 && trailerIndex > headerIndex);
  const trailer = JSON.parse(lines[trailerIndex].slice(EXECUTION_RECORD_MARKER.length + 1));
  assert.equal(trailer.rows, 2);
  assert.equal(trailer.truncated, false);
  assert.equal(trailer.droppedRows, 0);
  const damagedHeader = [...lines];
  damagedHeader[headerIndex] =
    `${EXECUTION_RECORD_MARKER} {"schema":"${EXECUTION_RECORD_BATCH_SCHEMA}", broken`;
  const attributed = decodeExecutionRecordLines(damagedHeader.join('\n'));
  assert.equal(attributed.records.length, 2);
  assert.equal(attributed.orphanCount, 0);
  assert.deepEqual(attributed.records.map(record => record.file).sort(), [
    'apps/web/src/a.test.ts',
    'apps/web/src/b.test.ts',
  ]);
  const damagedBoth = [...damagedHeader];
  damagedBoth[trailerIndex] =
    `${EXECUTION_RECORD_MARKER} {"schema":"${EXECUTION_RECORD_TRAILER_SCHEMA}", broken`;
  const orphans = decodeExecutionRecordLines(damagedBoth.join('\n'));
  assert.equal(orphans.records.length, 0);
  assert.equal(orphans.orphanCount, 2);
  assert.equal(orphans.orphans.length, 2);

  const multiStream = captureStream();
  const multiEmitter = createExecutionRecordEmitter({ stream: multiStream });
  const buildRecord = (file, commandId) =>
    normalizeExecutionReport({
      runner: 'jest',
      project: 'apps/web',
      variant: 'default',
      root: '/repo/apps/web',
      attempt: 1,
      report: jsonReport([
        reportEntry(`/repo/apps/web/src/${file}`, 'passed', [passedAssertion(file)], {
          startTime: 1_000,
          endTime: 1_010,
        }),
      ]),
      exitCode: 0,
      elapsedMs: 100,
      context: { ...BASE_CONTEXT, commandId },
    })[0];
  await multiEmitter.emit([buildRecord('a.test.ts', 'command-a')]);
  await multiEmitter.emit([buildRecord('b.test.ts', 'command-b')]);
  const multiWire = parseWireLines(multiStream.text());
  assert.equal(
    multiWire.filter(message => message.schema === EXECUTION_RECORD_TRAILER_SCHEMA).length,
    2
  );
  assert.equal(decodeExecutionRecordLines(multiStream.text()).records.length, 2);
});

function singleBatchLines(records) {
  const stream = captureStream();
  createExecutionRecordEmitter({ stream }).emit(records);
  return stream.text().trimEnd().split('\n');
}

function decoderRecordsFor(count, options = {}) {
  const files = Array.from(
    { length: count },
    (_value, index) => `apps/web/src/file-${index}.test.ts`
  );
  return ciRecordsForFiles(files, {
    runner: 'jest',
    project: 'apps/web',
    job: 'web-test (1/36)',
    shard: '1',
    variant: 'default',
    ...options,
  });
}

test('decoder reports a row cut by a foreign line as incomplete and unparsed', () => {
  const records = decoderRecordsFor(3);
  const lines = singleBatchLines(records);
  const rowIndex = lines.findIndex(line => line.includes('apps/web/src/file-1.test.ts'));
  const rowLine = lines[rowIndex];
  const half = Math.floor(rowLine.length / 2);
  lines.splice(rowIndex, 1, rowLine.slice(0, half), 'foreign runner output', rowLine.slice(half));
  const decoded = decodeExecutionRecordLines(lines.join('\n'));
  assert.equal(decoded.records.length, 2);
  assert.equal(decoded.unparsedMarkerLines, 1);
  assert.equal(decoded.complete, false);
  assert.equal(decoded.batches.length, 1);
  const [batch] = decoded.batches;
  assert.equal(batch.trailerSeen, true);
  assert.equal(batch.expectedRows, 3);
  assert.equal(batch.decodedRows, 2);
  assert.equal(batch.headerDamaged, false);
  assert.equal(batch.trailerDamaged, false);
});

test('decoder reports a trailer whose rows disagree with decoded rows', () => {
  const records = decoderRecordsFor(2);
  const lines = singleBatchLines(records);
  const trailerIndex = lines.findIndex(line =>
    line.includes(`"schema":"${EXECUTION_RECORD_TRAILER_SCHEMA}"`)
  );
  assert.ok(trailerIndex >= 0);
  const trailer = JSON.parse(lines[trailerIndex].slice(EXECUTION_RECORD_MARKER.length + 1));
  trailer.rows = 9;
  lines[trailerIndex] = `${EXECUTION_RECORD_MARKER} ${JSON.stringify(trailer)}`;
  const decoded = decodeExecutionRecordLines(lines.join('\n'));
  assert.equal(decoded.records.length, 2);
  assert.equal(decoded.unparsedMarkerLines, 0);
  assert.equal(decoded.complete, false);
  const [batch] = decoded.batches;
  assert.equal(batch.trailerSeen, true);
  assert.equal(batch.expectedRows, 9);
  assert.equal(batch.decodedRows, 2);
  assert.equal(batch.headerDamaged, false);
  assert.equal(batch.trailerDamaged, false);
});

test('decoder reports a batch as incomplete when the writer stops before its trailer', async () => {
  const records = decoderRecordsFor(10);
  const timers = fakeTimers();
  let accepted = '';
  const stream = {
    write(text) {
      const lines = text.trimEnd().split('\n');
      accepted += `${lines.slice(0, 3).join('\n')}\n`;
      return false;
    },
  };
  const emitter = createExecutionRecordEmitter({
    stream,
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  const pending = emitter.emit(records);
  timers.advance(2_000);
  await pending;
  assert.equal(accepted.endsWith('\n'), true);
  const decoded = decodeExecutionRecordLines(accepted);
  assert.equal(decoded.records.length, 2);
  assert.ok(decoded.records.length < records.length);
  assert.equal(decoded.complete, false);
  assert.equal(decoded.batches.length, 1);
  const [batch] = decoded.batches;
  assert.equal(batch.trailerSeen, false);
  assert.equal(batch.expectedRows, null);
  assert.equal(batch.droppedRows, null);
  assert.equal(batch.decodedRows, decoded.records.length);
  assert.equal(batch.headerDamaged, false);
  assert.equal(batch.trailerDamaged, false);
});

test('failure fingerprint bounds redaction input and redacts a secret near the limit', () => {
  const limit = 8_192;
  const seenLengths = [];
  const longMessage = 'a'.repeat(limit + 25_000);
  failureFingerprintFor({
    file: 'apps/web/src/a.test.ts',
    message: longMessage,
    redact: value => {
      seenLengths.push(value.length);
      return redactSensitiveText(value);
    },
  });
  assert.ok(seenLengths.length > 0);
  assert.equal(Math.max(...seenLengths), limit);
  assert.ok(seenLengths.every(length => length <= limit));
  const prefix = 'a'.repeat(limit - 80);
  const fingerprintFor = secret =>
    failureFingerprintFor({
      file: 'apps/web/src/a.test.ts',
      message: `${prefix} token=${secret}`,
    });
  const first = fingerprintFor('secret-value-one-1234567890');
  const second = fingerprintFor('secret-value-two-0987654321');
  assert.equal(first, second);
});

test('decoder rejects invalid rows and counts them', () => {
  const records = decoderRecordsFor(1);
  const lines = singleBatchLines(records);
  const header = parseWireLines(lines.join('\n')).find(
    message => message.schema === EXECUTION_RECORD_BATCH_SCHEMA
  );
  const baseRow = {
    command: header.command,
    variant: 'default',
    attempt: 1,
    status: 'passed',
    durationMs: 12,
    commandDurationMs: 60_000,
    failureFingerprint: null,
    recovery: 'none',
  };
  const invalidFile = { ...baseRow, file: { path: 'apps/web/src/forged.test.ts' } };
  const invalidStatus = { ...baseRow, file: 'apps/web/src/forged.test.ts', status: 'zzz' };
  const trailerIndex = lines.findIndex(line =>
    line.includes(`"schema":"${EXECUTION_RECORD_TRAILER_SCHEMA}"`)
  );
  lines.splice(
    trailerIndex,
    0,
    `${EXECUTION_RECORD_MARKER} ${JSON.stringify(invalidFile)}`,
    `${EXECUTION_RECORD_MARKER} ${JSON.stringify(invalidStatus)}`
  );
  const decoded = decodeExecutionRecordLines(lines.join('\n'));
  assert.equal(decoded.records.length, 1);
  assert.equal(decoded.rejectedRows, 2);
  assert.equal(decoded.unparsedMarkerLines, 0);
  assert.equal(decoded.complete, false);
  const [batch] = decoded.batches;
  assert.equal(batch.rejectedRows, 2);
  assert.equal(batch.decodedRows, 1);
  assert.equal(batch.expectedRows, 1);
});

test('decoder keeps header identity when a row tries to override schema, job, and runId', () => {
  const records = decoderRecordsFor(2);
  const lines = singleBatchLines(records);
  const rowIndex = lines.findIndex(line => line.includes('apps/web/src/file-0.test.ts'));
  const row = JSON.parse(lines[rowIndex].slice(EXECUTION_RECORD_MARKER.length + 1));
  row.schema = 'forged-schema';
  row.job = 'forged-job';
  row.runId = 'forged-run';
  lines[rowIndex] = `${EXECUTION_RECORD_MARKER} ${JSON.stringify(row)}`;
  const decoded = decodeExecutionRecordLines(lines.join('\n'));
  assert.equal(decoded.records.length, 2);
  assert.equal(decoded.rejectedRows, 0);
  assert.equal(decoded.complete, true);
  const record = decoded.records.find(entry => entry.file === 'apps/web/src/file-0.test.ts');
  assert.ok(record);
  assert.equal(record.schema, EXECUTION_RECORD_SCHEMA);
  assert.equal(record.job, 'web-test (1/36)');
  assert.equal(record.runId, '12345');
});

test('decoder strips CSI, private-mode, and OSC sequences before marker parsing', () => {
  const records = decoderRecordsFor(2);
  const wireLines = singleBatchLines(records);
  const cases = [
    {
      label: 'CSI colour inside marker',
      transform: line => line.replace(EXECUTION_RECORD_MARKER, '[execution-\x1b[33mrecord]'),
    },
    { label: 'CSI private mode suffix', transform: line => `${line}\x1b[?25h` },
    { label: 'OSC title suffix', transform: line => `${line}\x1b]0;title\x07` },
  ];
  for (const { label, transform } of cases) {
    const decoded = decodeExecutionRecordLines(wireLines.map(transform).join('\n'));
    assert.equal(decoded.records.length, 2, label);
    assert.equal(decoded.unparsedMarkerLines, 0, label);
    assert.equal(decoded.complete, true, label);
    assert.equal(decoded.batches[0].expectedRows, 2, label);
    assert.equal(decoded.batches[0].decodedRows, 2, label);
  }
});

function runEmitterChild(streamSource) {
  const moduleUrl = pathToFileURL(join(REPO_ROOT, 'scripts', 'ci', 'execution-record.mjs')).href;
  const script = [
    `import { EventEmitter } from 'node:events';`,
    `import { createExecutionRecordEmitter, normalizeExecutionReport } from ${JSON.stringify(moduleUrl)};`,
    'let clock = 0;',
    'let nextId = 1;',
    'const timers = new Map();',
    'const writes = [];',
    `const stream = ${streamSource};`,
    'const emitter = createExecutionRecordEmitter({',
    '  stream,',
    '  now: () => clock,',
    '  setTimer: (fn, ms) => { const id = nextId; nextId += 1; timers.set(id, { at: clock + ms, fn }); return id; },',
    '  clearTimer: id => { timers.delete(id); },',
    '});',
    "const report = { testResults: [{ name: '/repo/apps/web/src/a.test.ts', status: 'passed', assertionResults: [{ fullName: 'passes', title: 'passes', status: 'passed', failureMessages: [] }], startTime: 1000, endTime: 1010 }] };",
    `const record = normalizeExecutionReport({ runner: 'jest', project: 'apps/web', variant: 'default', root: '/repo/apps/web', attempt: 1, report, exitCode: 0, elapsedMs: 100, context: { repoRoot: '/repo', repo: 'Kilo-Org/cloud', workflow: 'CI', event: 'pull_request', runId: '1', runAttempt: '1', job: 'web-test (1/36)', shard: '1', testedSha: '${SHA}', tree: '${'e'.repeat(40)}', commandId: 'child-command', profile: { runtime: 'node-jest', configuration: 'default', toolchain: 'node', cache: 'unknown', fixture: 'none' } } })[0];`,
    'const first = emitter.emit([record]);',
    'await Promise.resolve();',
    'while (timers.size > 0) {',
    '  const [id, timer] = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];',
    '  clock = timer.at;',
    '  timers.delete(id);',
    '  timer.fn();',
    '}',
    'const firstResult = await first;',
    "const secondResult = await emitter.emit([{ ...record, file: 'apps/web/src/b.test.ts' }]);",
    'process.stdout.write(JSON.stringify({ firstResult, secondResult, writes: writes.length }));',
  ].join('\n');
  return spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
}

test('rows over one emit budget are dropped and counted in the trailer', async () => {
  const records = decoderRecordsFor(8);
  const stream = captureStream();
  const emitter = createExecutionRecordEmitter({ stream, maxBytes: 1600 });
  const result = await emitter.emit(records);
  const decoded = decodeExecutionRecordLines(stream.text());
  const [batch] = decoded.batches;
  assert.ok(result.emitted > 0 && result.emitted < 8);
  assert.equal(result.dropped, 8 - result.emitted);
  assert.equal(decoded.records.length, result.emitted);
  assert.equal(decoded.complete, false);
  assert.equal(decoded.truncations.length, 0);
  assert.equal(batch.trailerSeen, true);
  assert.equal(batch.expectedRows, result.emitted);
  assert.equal(batch.decodedRows, result.emitted);
  assert.equal(batch.droppedRows, result.dropped);
  assert.equal(batch.truncated, true);
  assert.ok(Buffer.byteLength(stream.text(), 'utf8') <= 1600);
});

test('two emits on one shared emitter each get their full budget', async () => {
  const stream = captureStream();
  const emitter = createExecutionRecordEmitter({ stream, maxBytes: 2_000 });
  const firstResult = await emitter.emit(decoderRecordsFor(1, { job: 'job-one' }));
  const secondResult = await emitter.emit(decoderRecordsFor(1, { job: 'job-two' }));
  assert.equal(firstResult.emitted, 1);
  assert.equal(firstResult.dropped, 0);
  assert.equal(secondResult.emitted, 1);
  assert.equal(secondResult.dropped, 0);
  const output = stream.text();
  assert.ok(Buffer.byteLength(output, 'utf8') > 2_000);
  assert.ok(Buffer.byteLength(output, 'utf8') <= DEFAULT_MAX_JOB_RECORD_BYTES);
  const decoded = decodeExecutionRecordLines(output);
  assert.equal(decoded.records.length, 2);
  assert.equal(decoded.complete, true);
  assert.equal(decoded.batches.length, 2);
  for (const batch of decoded.batches) {
    assert.equal(batch.expectedRows, 1);
    assert.equal(batch.decodedRows, 1);
    assert.equal(batch.droppedRows, 0);
    assert.equal(batch.truncated, false);
  }
});

test('many emits in one process stay within the process cap', async () => {
  const stream = captureStream();
  const emitter = createExecutionRecordEmitter({ stream });
  const env = {
    GITHUB_REPOSITORY: 'Kilo-Org/cloud',
    GITHUB_SHA: SHA,
    GITHUB_WORKFLOW: 'CI',
    GITHUB_JOB: 'test-scripts',
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_RUN_ID: '12345',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_WORKSPACE: '/repo',
  };
  for (let index = 0; index < 111; index += 1) {
    const record = buildScriptCommandRecord({
      name: `command-${index}`,
      exitCode: 0,
      elapsedMs: 100 + index,
      output: '',
      context: { repoRoot: '/repo' },
      env,
    });
    const result = await emitter.emit([record]);
    assert.equal(result.emitted, 1);
    assert.equal(result.dropped, 0);
  }
  const output = stream.text();
  assert.ok(Buffer.byteLength(output, 'utf8') <= DEFAULT_MAX_JOB_RECORD_BYTES);
  assert.ok(emitter.stats().bytesUsed <= DEFAULT_MAX_JOB_RECORD_BYTES);
  const decoded = decodeExecutionRecordLines(output);
  assert.equal(decoded.records.length, 111);
  assert.equal(decoded.batches.length, 111);
  assert.equal(decoded.complete, true);
  assert.equal(decoded.truncations.length, 0);
});

test('emitter stops at the write limit when a stream callback never fires and keeps exit status', () => {
  const result = runEmitterChild('({ write(text) { writes.push(text); return false; } })');
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.writes, 1);
  assert.equal(summary.firstResult.emitted, 1);
  assert.equal(summary.secondResult.emitted, 0);
  assert.equal(summary.secondResult.dropped, 1);
});

test('emitter stops after a stream error and keeps exit status', () => {
  const streamSource =
    '(() => { const stream = new EventEmitter(); stream.write = text => { writes.push(text); queueMicrotask(() => stream.emit("error", new Error("broken pipe"))); return false; }; return stream; })()';
  const result = runEmitterChild(streamSource);
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.writes, 1);
  assert.equal(summary.firstResult.emitted, 1);
  assert.equal(summary.secondResult.emitted, 0);
  assert.equal(summary.secondResult.dropped, 1);
});

test('a failed emit writes nothing to stdout or stderr', () => {
  const moduleUrl = pathToFileURL(join(REPO_ROOT, 'scripts', 'ci', 'execution-record.mjs')).href;
  const script = [
    `import { EventEmitter } from 'node:events';`,
    `import { createExecutionRecordEmitter, normalizeExecutionReport } from ${JSON.stringify(moduleUrl)};`,
    'const writes = [];',
    'const stream = new EventEmitter();',
    'stream.write = (text, done) => { writes.push(text); queueMicrotask(() => { const error = new Error("broken pipe"); done(error); stream.emit("error", error); }); return true; };',
    'const emitter = createExecutionRecordEmitter({ stream });',
    "const report = { testResults: [{ name: '/repo/apps/web/src/a.test.ts', status: 'passed', assertionResults: [{ fullName: 'passes', title: 'passes', status: 'passed', failureMessages: [] }], startTime: 1000, endTime: 1010 }] };",
    `const record = normalizeExecutionReport({ runner: 'jest', project: 'apps/web', variant: 'default', root: '/repo/apps/web', attempt: 1, report, exitCode: 0, elapsedMs: 100, context: { repoRoot: '/repo', repo: 'Kilo-Org/cloud', workflow: 'CI', event: 'pull_request', runId: '1', runAttempt: '1', job: 'web-test (1/36)', shard: '1', testedSha: '${SHA}', tree: '${'e'.repeat(40)}', commandId: 'silent-command', profile: { runtime: 'node-jest', configuration: 'default', toolchain: 'node', cache: 'unknown', fixture: 'none' } } })[0];`,
    'const firstResult = await emitter.emit([record]);',
    'process.stdout.write(JSON.stringify({ firstResult, writes: writes.length }));',
  ].join('\n');
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.firstResult.emitted, 1);
  assert.equal(summary.writes, 1);
});

test('emitter attaches its stream error listener only for one in-flight write', async () => {
  const timers = fakeTimers();
  const stream = new EventEmitter();
  stream.write = () => true;
  const baseline = stream.listenerCount('error');
  assert.throws(
    () => stream.emit('error', new Error('baseline stream error')),
    /baseline stream error/
  );
  const emitter = createExecutionRecordEmitter({
    stream,
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  assert.equal(stream.listenerCount('error'), baseline);
  assert.throws(() => stream.emit('error', new Error('idle stream error')), /idle stream error/);
  let callback = null;
  stream.write = (text, done) => {
    callback = done;
    return true;
  };
  const success = emitter.emit(decoderRecordsFor(1, { job: 'success-job' }));
  assert.equal(stream.listenerCount('error'), baseline + 1);
  callback();
  await success;
  assert.equal(stream.listenerCount('error'), baseline);
  const failed = emitter.emit(decoderRecordsFor(1, { job: 'error-job' }));
  assert.equal(stream.listenerCount('error'), baseline + 1);
  stream.emit('error', new Error('broken pipe'));
  await failed;
  assert.equal(stream.listenerCount('error'), baseline);
  const timeoutEmitter = createExecutionRecordEmitter({
    stream,
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  let timeoutCallback = null;
  stream.write = (text, done) => {
    timeoutCallback = done;
    return true;
  };
  const timedOut = timeoutEmitter.emit(decoderRecordsFor(1, { job: 'timeout-job' }));
  assert.equal(stream.listenerCount('error'), baseline + 1);
  timers.advance(2_000);
  await timedOut;
  assert.equal(stream.listenerCount('error'), baseline + 1);
  timeoutCallback();
  assert.equal(stream.listenerCount('error'), baseline);
});

test('emitter keeps its error listener until a timed-out write fails with EPIPE', () => {
  const moduleUrl = pathToFileURL(join(REPO_ROOT, 'scripts', 'ci', 'execution-record.mjs')).href;
  const script = [
    `import { EventEmitter } from 'node:events';`,
    `import { createExecutionRecordEmitter, normalizeExecutionReport } from ${JSON.stringify(moduleUrl)};`,
    'let clock = 0;',
    'let nextId = 1;',
    'const timers = new Map();',
    'const writes = [];',
    'let callback = null;',
    'const stream = new EventEmitter();',
    'stream.write = (text, done) => { writes.push(text); callback = done; return true; };',
    'const emitter = createExecutionRecordEmitter({',
    '  stream,',
    '  now: () => clock,',
    '  setTimer: (fn, ms) => { const id = nextId; nextId += 1; timers.set(id, { at: clock + ms, fn }); return id; },',
    '  clearTimer: id => { timers.delete(id); },',
    '});',
    'const initial = stream.listenerCount("error");',
    "const report = { testResults: [{ name: '/repo/apps/web/src/a.test.ts', status: 'passed', assertionResults: [{ fullName: 'passes', title: 'passes', status: 'passed', failureMessages: [] }], startTime: 1000, endTime: 1010 }] };",
    `const record = normalizeExecutionReport({ runner: 'jest', project: 'apps/web', variant: 'default', root: '/repo/apps/web', attempt: 1, report, exitCode: 0, elapsedMs: 100, context: { repoRoot: '/repo', repo: 'Kilo-Org/cloud', workflow: 'CI', event: 'pull_request', runId: '1', runAttempt: '1', job: 'web-test (1/36)', shard: '1', testedSha: '${SHA}', tree: '${'e'.repeat(40)}', commandId: 'timeout-late-command', profile: { runtime: 'node-jest', configuration: 'default', toolchain: 'node', cache: 'unknown', fixture: 'none' } } })[0];`,
    'const first = emitter.emit([record]);',
    'const during = stream.listenerCount("error");',
    'while (timers.size > 0) {',
    '  const [id, timer] = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];',
    '  clock = timer.at;',
    '  timers.delete(id);',
    '  timer.fn();',
    '}',
    'await first;',
    'const afterTimeout = stream.listenerCount("error");',
    "const second = emitter.emit([{ ...record, file: 'apps/web/src/b.test.ts' }]);",
    'const afterSecond = stream.listenerCount("error");',
    'const secondResult = await second;',
    'const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });',
    'callback(epipe);',
    'stream.emit("error", epipe);',
    'await Promise.resolve();',
    'const afterLate = stream.listenerCount("error");',
    'process.stdout.write(JSON.stringify({ initial, during, afterTimeout, afterSecond, afterLate, secondResult, writes: writes.length }));',
  ].join('\n');
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.initial, 0);
  assert.equal(summary.during, 1);
  assert.equal(summary.afterTimeout, 1);
  assert.equal(summary.afterSecond, 1);
  assert.equal(summary.afterLate, 0);
  assert.equal(summary.writes, 1);
  assert.equal(summary.secondResult.emitted, 0);
});

test('record write and flush timeouts default to the production constants', async () => {
  assert.equal(RECORD_WRITE_TIMEOUT_MS, 2_000);
  assert.equal(RECORD_FLUSH_MAX_MS, 10_000);

  let clock = 0;
  let timerFn = null;
  const writeDelays = [];
  const stream = new EventEmitter();
  stream.write = () => false;
  const emitter = createExecutionRecordEmitter({
    stream,
    now: () => clock,
    setTimer: (fn, ms) => {
      writeDelays.push(ms);
      timerFn = fn;
      return 1;
    },
    clearTimer: () => {},
  });
  const pending = emitter.emit(decoderRecordsFor(1, { job: 'default-timeout-job' }));
  assert.deepEqual(writeDelays, [RECORD_WRITE_TIMEOUT_MS]);
  clock = RECORD_WRITE_TIMEOUT_MS;
  timerFn();
  await pending;
  stream.removeAllListeners();

  const moduleUrl = pathToFileURL(join(REPO_ROOT, 'scripts', 'ci', 'execution-record.mjs')).href;
  const script = [
    `import { flushOutput } from ${JSON.stringify(moduleUrl)};`,
    'const delays = [];',
    'globalThis.setTimeout = (fn, ms) => { delays.push(ms); return 1; };',
    'globalThis.clearTimeout = () => {};',
    'const stream = { writableLength: 1, write: () => false, on() {}, once() {}, off() {} };',
    'flushOutput([stream], 123);',
    'flushOutput([stream]);',
    'process.stdout.write(JSON.stringify({ delays }));',
  ].join('\n');
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).delays, [123, RECORD_FLUSH_MAX_MS]);
});

test('emitter serializes emits and stops queued emits after a write error', async () => {
  const writes = [];
  const callbacks = [];
  const stream = {
    write(text, callback) {
      writes.push(text);
      callbacks.push(callback);
      return true;
    },
  };
  const emitter = createExecutionRecordEmitter({ stream });
  const first = emitter.emit(decoderRecordsFor(1, { job: 'serial-one' }));
  const second = emitter.emit(decoderRecordsFor(1, { job: 'serial-two' }));
  const third = emitter.emit(decoderRecordsFor(1, { job: 'serial-three' }));
  assert.equal(writes.length, 1);
  callbacks[0]();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes.length, 2);
  callbacks[1](new Error('second write failed'));
  const results = await Promise.all([first, second, third]);
  assert.equal(results.length, 3);
  assert.equal(writes.length, 2);
  assert.ok(writes[0].includes('serial-one'));
  assert.ok(writes[1].includes('serial-two'));
  assert.equal(
    writes.some(text => text.includes('serial-three')),
    false
  );
});

test('emitter deduplicates repeated rows within one emit', async () => {
  const records = decoderRecordsFor(2);
  const stream = captureStream();
  const emitter = createExecutionRecordEmitter({ stream });
  const result = await emitter.emit([records[0], records[0], records[1], records[0]]);
  assert.equal(result.emitted, 2);
  assert.equal(result.dropped, 0);
  const decoded = decodeExecutionRecordLines(stream.text());
  assert.equal(decoded.records.length, 2);
  assert.equal(decoded.complete, true);
  const [batch] = decoded.batches;
  assert.equal(batch.expectedRows, 2);
  assert.equal(batch.decodedRows, 2);
  assert.equal(batch.droppedRows, 0);
  const trailer = parseWireLines(stream.text()).find(
    message => message.schema === EXECUTION_RECORD_TRAILER_SCHEMA
  );
  assert.equal(trailer.rows, 2);
});

test('tree resolution times out after 5s and is cached once per root', () => {
  const timeoutCalls = [];
  const timeoutResolver = createExecutionTreeResolver((command, args, options) => {
    timeoutCalls.push({ command, args, options });
    return {
      status: null,
      signal: 'SIGTERM',
      error: Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      stdout: '',
    };
  });
  assert.equal(timeoutResolver('/tmp/tree-timeout'), null);
  assert.equal(timeoutResolver('/tmp/tree-timeout'), null);
  assert.equal(timeoutCalls.length, 1);
  assert.equal(timeoutCalls[0].options.timeout, 5_000);
  assert.equal(
    resolveExecutionTree('/tmp/tree-timeout', () => ({
      status: 0,
      signal: null,
      stdout: 'a'.repeat(40),
    })),
    'a'.repeat(40)
  );
  let goodCalls = 0;
  const goodResolver = createExecutionTreeResolver(() => {
    goodCalls += 1;
    return { status: 0, signal: null, stdout: `${'b'.repeat(40)}\n` };
  });
  assert.equal(goodResolver('/tmp/tree-good'), 'b'.repeat(40));
  assert.equal(goodResolver('/tmp/tree-good'), 'b'.repeat(40));
  assert.equal(goodCalls, 1);
});

test('run-test-scripts keeps the same exit status on a closed stdout with recording off and on', async () => {
  const moduleUrl = pathToFileURL(join(REPO_ROOT, 'scripts', 'ci', 'run-test-scripts.mjs')).href;
  const helper = [
    `import { runTestScripts } from ${JSON.stringify(moduleUrl)};`,
    "process.exitCode = await runTestScripts({ suites: [['fake-pass', [process.execPath, '-e', 'process.exit(0)']]] });",
  ].join('\n');
  const run = (enabled, openStdout) =>
    new Promise(resolve => {
      const child = spawn(process.execPath, ['--input-type=module', '--eval', helper], {
        cwd: REPO_ROOT,
        env: { ...process.env, CI_EXECUTION_RECORDS: enabled },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      if (openStdout) {
        child.stdout.on('data', chunk => {
          stdout += String(chunk);
        });
      } else {
        child.stdout.destroy();
      }
      child.stderr.on('data', chunk => {
        stderr += String(chunk);
      });
      child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    });
  const offClosed = await run('0', false);
  const onClosed = await run('1', false);
  assert.equal(onClosed.code, offClosed.code);
  assert.equal(offClosed.code, 0);
  const offOpen = await run('0', true);
  const onOpen = await run('1', true);
  assert.equal(offOpen.code, 0);
  assert.equal(onOpen.code, 0);
  assert.equal(offOpen.stdout.includes('[execution-record]'), false);
  const emitted = decodeExecutionRecordLines(onOpen.stdout);
  assert.equal(emitted.records.length, 1);
  assert.equal(emitted.records[0].commandId, 'fake-pass');
  assert.equal(emitted.records[0].status, 'passed');
  assert.equal(emitted.records[0].durationMs, null);
  assert.equal(typeof emitted.records[0].commandDurationMs, 'number');
});

test('real vitest fixture project records controlled failed-file recovery', async t => {
  const makeFixture = () =>
    makeFixtureProject(t, {
      runner: 'vitest',
      configName: 'vitest.config.mjs',
      configBody:
        "export default { test: { environment: 'node', globals: true, include: ['*.test.mjs'] } };\n",
      files: {
        'pass.test.mjs': "test('passes', () => { expect(1).toBe(1); });\n",
        'recovered.test.mjs': [
          "import { existsSync, writeFileSync } from 'node:fs';",
          "import { fileURLToPath } from 'node:url';",
          "const marker = fileURLToPath(new URL('./recovered.marker', import.meta.url));",
          "test('recovers on rerun', () => {",
          '  if (existsSync(marker)) { expect(1).toBe(1); return; }',
          "  writeFileSync(marker, 'ran');",
          '  expect(1).toBe(2);',
          '});',
          '',
        ].join('\n'),
      },
    });
  const onFixture = makeFixture();
  onFixture.env.CI_EXECUTION_RECORDS = '1';
  const stream = captureStream();
  const onOutcome = await runWrapper({
    runner: 'vitest',
    fixture: onFixture,
    env: onFixture.env,
    recordStream: stream,
    fetchImpl: async () => new Response('{}', { status: 200 }),
    now: () => new Date('2026-12-27T03:00:00.000Z'),
  });
  assert.equal(onOutcome.kind, 'flaked_and_recovered');
  assert.equal(onOutcome.exitCode, 0);
  const records = parseRecordLines(stream.text());
  const passing = records.filter(record => record.file === onFixture.file('pass.test.mjs'));
  assert.equal(passing.length, 1);
  assert.equal(passing[0].status, 'passed');
  assert.equal(passing[0].variant, 'mobile-pure');
  const recovered = records
    .filter(record => record.file === onFixture.file('recovered.test.mjs'))
    .sort((left, right) => left.attempt - right.attempt);
  assert.deepEqual(
    recovered.map(record => [record.attempt, record.status, record.recovery]),
    [
      [1, 'failed', 'recovered'],
      [2, 'passed', 'recovered'],
    ]
  );
  assert.equal(recovered[0].failureFingerprint.length, 64);
  const attempt1Records = records.filter(record => record.attempt === 1);
  assert.equal(attempt1Records.filter(record => record.commandDurationMs !== null).length, 1);
  assert.equal(
    attempt1Records.find(record => record.commandDurationMs !== null).status === 'passed',
    true
  );

  const offFixture = makeFixture();
  offFixture.env.CI_EXECUTION_RECORDS = '0';
  const offStream = captureStream();
  const offOutcome = await runWrapper({
    runner: 'vitest',
    fixture: offFixture,
    env: offFixture.env,
    recordStream: offStream,
    fetchImpl: async () => new Response('{}', { status: 200 }),
  });
  assert.equal(offOutcome.kind, 'flaked_and_recovered');
  assert.equal(offOutcome.exitCode, 0);
  assert.equal(offStream.text(), '');
});
