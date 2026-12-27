import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  EXECUTION_RECORD_MARKER,
  EXECUTION_RECORD_SCHEMA,
  EXECUTION_RECORD_TRUNCATION_SCHEMA,
  buildScriptCommandRecord,
  createExecutionRecordEmitter,
  executionRecordKey,
  executionRecordsEnabled,
  normalizeExecutionReport,
} from './execution-record.mjs';
import { runWithFlakeTelemetry } from './run-with-flake-telemetry.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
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

function findingRunner(runner) {
  const project = runner === 'jest' ? 'apps/web' : 'apps/mobile';
  const candidates = [
    join(REPO_ROOT, project, 'node_modules', '.bin', runner),
    join(REPO_ROOT, 'node_modules', '.bin', runner),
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

const JEST_BINARY = findingRunner('jest');
const VITEST_BINARY = findingRunner('vitest');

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

function parseRecordLines(text) {
  const records = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith(`${EXECUTION_RECORD_MARKER} `)) continue;
    records.push(JSON.parse(line.slice(EXECUTION_RECORD_MARKER.length + 1)));
  }
  return records;
}

function captureStream() {
  const chunks = [];
  return {
    chunks,
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
    text() {
      return chunks.join('');
    },
  };
}

function makeFakeRunner(t, { runner = 'jest', reports, exitCodes }) {
  const repoRoot = mkdtempSync(join(tmpdir(), `ci-exec-record-${runner}-`));
  const project = runner === 'jest' ? 'apps/web' : 'apps/mobile';
  const root = join(repoRoot, project);
  const binDir = join(root, 'node_modules', '.bin');
  mkdirSync(binDir, { recursive: true });
  const binary = join(binDir, runner);
  const statePath = join(repoRoot, 'runner-state.json');
  writeFileSync(statePath, JSON.stringify({ calls: [], envs: [], reports, exitCodes }));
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

async function runWrapper({ runner, fixture, env, recordStream, now, fetchImpl }) {
  return await runWithFlakeTelemetry({
    runner,
    root: fixture.root,
    cwd: fixture.root,
    command: [fixture.binary],
    env,
    recordStream,
    ...(now ? { now } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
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
  const realBinary = runner === 'jest' ? JEST_BINARY : VITEST_BINARY;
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
    GITHUB_JOB: runner === 'jest' ? 'web-test (1/36)' : 'mobile-test (1/6)',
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
  let fixture;
  fixture = makeFakeRunner(t, {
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
    attempt1Records.map(record => [record.file, record.status, record.recovery]),
    [
      [fixture.repoFile('src/passing.test.ts'), 'passed', 'none'],
      [fixture.repoFile('src/flaky.test.ts'), 'failed', 'recovered'],
    ]
  );
  assert.equal(attempt1Records[1].failureFingerprint.length, 64);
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

test('same file under separate projects remains distinct', () => {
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
  const emitter = createExecutionRecordEmitter({ stream, maxBytes: 4096 });
  const result = emitter.emit([webRecord, mobileRecord]);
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

test('bounded records contain no raw failure output or outside-root path', () => {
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
  const maxBytes = 700;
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
        context: { ...BASE_CONTEXT, commandId: `cmd-${index}` },
      })[0]
  );
  for (const record of many) emitter.emit([record]);
  const output = stream.text();
  assert.ok(Buffer.byteLength(output, 'utf8') <= maxBytes);
  const messages = parseRecordLines(output);
  const marker = messages.find(message => message.schema === EXECUTION_RECORD_TRUNCATION_SCHEMA);
  assert.ok(marker, 'truncation marker is explicit');
  assert.equal(marker.truncated, true);
  assert.equal(marker.limitBytes, maxBytes);
  assert.ok(
    messages.filter(message => message.schema === EXECUTION_RECORD_SCHEMA).length < many.length
  );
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
  const captureStderr = async callback => {
    const original = process.stderr.write;
    const lines = [];
    process.stderr.write = chunk => {
      lines.push(String(chunk));
      return true;
    };
    try {
      const result = await callback();
      return { result, text: lines.join('') };
    } finally {
      process.stderr.write = original;
    }
  };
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
  const warnedPass = await captureStderr(() =>
    runWrapper({
      runner: 'jest',
      fixture: passingFixture,
      env: passingFixture.env,
      recordStream: explodingStream,
    })
  );
  assert.deepEqual(warnedPass.result, { kind: 'clean_pass', exitCode: 0 });
  const passWarnings = warnedPass.text
    .split('\n')
    .filter(line => line.startsWith(`${EXECUTION_RECORD_MARKER} warning:`));
  assert.equal(passWarnings.length, 1);
  assert.match(passWarnings[0], /record stream exploded/);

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
  const warnedFail = await captureStderr(() =>
    runWrapper({
      runner: 'jest',
      fixture: failingFixture,
      env: failingFixture.env,
      recordStream: explodingStream,
      fetchImpl: () => assert.fail('no network on failed tests'),
    })
  );
  assert.equal(warnedFail.result.kind, 'failed');
  assert.equal(warnedFail.result.exitCode, 7);
  assert.equal(warnedFail.result.reason, 'systemic');
  const failWarnings = warnedFail.text
    .split('\n')
    .filter(line => line.startsWith(`${EXECUTION_RECORD_MARKER} warning:`));
  assert.equal(failWarnings.length, 1);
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
  assert.deepEqual(
    observed.map(event => Object.keys(event).sort()),
    [FLAKE_EVENT_KEYS, FLAKE_EVENT_KEYS]
  );
});

test('execution record emission is off unless CI_EXECUTION_RECORDS is 1', () => {
  assert.equal(executionRecordsEnabled({}), false);
  assert.equal(executionRecordsEnabled({ CI_EXECUTION_RECORDS: '0' }), false);
  assert.equal(executionRecordsEnabled({ CI_EXECUTION_RECORDS: 'true' }), false);
  assert.equal(executionRecordsEnabled({ CI_EXECUTION_RECORDS: ' 1 ' }), true);
});

test(
  'real jest fixture project records passing and deterministic failing files',
  { skip: JEST_BINARY === null ? 'jest is not installed' : false },
  async t => {
    const run = async () => {
      const fixture = makeFixtureProject(t, {
        runner: 'jest',
        configName: 'jest.config.cjs',
        configBody:
          "module.exports = { testEnvironment: 'node', testMatch: ['**/*.test.js'], transform: {} };\n",
        files: {
          'pass.test.js': "test('passes', () => { expect(1).toBe(1); });\n",
          'fail.test.js':
            "test('fails deterministically', () => { expect('left').toBe('right'); });\n",
        },
      });
      fixture.env.CI_EXECUTION_RECORDS = '1';
      const stream = captureStream();
      const outcome = await runWrapper({
        runner: 'jest',
        fixture,
        env: fixture.env,
        recordStream: stream,
        fetchImpl: () => assert.fail('no network for persistent failure'),
      });
      return { fixture, outcome, records: parseRecordLines(stream.text()) };
    };
    const first = await run();
    assert.equal(first.outcome.kind, 'failed');
    assert.equal(first.outcome.exitCode, 1);
    assert.equal(first.outcome.reason, 'attempt2_failed');
    const passingRecords = first.records.filter(
      record => record.file === first.fixture.file('pass.test.js')
    );
    const failingRecords = first.records.filter(
      record => record.file === first.fixture.file('fail.test.js')
    );
    assert.equal(passingRecords.length, 1);
    assert.equal(passingRecords[0].status, 'passed');
    assert.equal(passingRecords[0].durationMs === null || passingRecords[0].durationMs >= 0, true);
    assert.equal(failingRecords.length, 2);
    assert.deepEqual(
      failingRecords.map(record => [record.attempt, record.status, record.recovery]),
      [
        [1, 'failed', 'persistent'],
        [2, 'failed', 'persistent'],
      ]
    );
    assert.equal(failingRecords[0].failureFingerprint.length, 64);
    assert.equal(
      failingRecords[0].failureFingerprint,
      failingRecords[1].failureFingerprint,
      'attempt 1 and attempt 2 fingerprints match'
    );
    const second = await run();
    assert.equal(second.records[0].runner, 'jest');
    const secondFailing = second.records.find(
      record => record.file === second.fixture.file('fail.test.js') && record.attempt === 1
    );
    assert.equal(
      failingRecords[0].failureFingerprint,
      secondFailing.failureFingerprint,
      'two independent runs share the fingerprint'
    );
  }
);

test(
  'real vitest fixture project records controlled failed-file recovery',
  { skip: VITEST_BINARY === null ? 'vitest is not installed' : false },
  async t => {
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
    const recovered = records.filter(
      record => record.file === onFixture.file('recovered.test.mjs')
    );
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
  }
);
