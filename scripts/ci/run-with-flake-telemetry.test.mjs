import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  DEFAULT_AXIOM_CI_FLAKES_DATASET,
  MAX_RERUN_FAILED_FILES,
  buildFlakeEvents,
  buildRerunInvocation,
  failedTestFilesFromReport,
  parseCliArgs,
  postFlakeEvents,
  reporterArgsFor,
  resolveAxiomBaseUrl,
  resolveAxiomDataset,
  runWithFlakeTelemetry,
} from './run-with-flake-telemetry.mjs';

const SHA = 'a'.repeat(40);
const BASE_ENV = (() => {
  const env = { ...process.env };
  delete env.AXIOM_API_TOKEN;
  delete env.AXIOM_CI_FLAKES_DATASET;
  delete env.AXIOM_API_URL;
  return env;
})();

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

function assertCiFlakeEventSchema(event) {
  assert.deepEqual(
    Object.keys(event).sort(),
    FLAKE_EVENT_KEYS,
    'event keys match kilo-workflow CiFlakeEventSchema.strictObject exactly'
  );
  const bounded = (key, min, max) => {
    assert.equal(typeof event[key], 'string', `${key} must be a string`);
    assert.ok(
      event[key].length >= min && event[key].length <= max,
      `${key} length within ${min}..${max}`
    );
  };
  bounded('attempt1ErrorHash', 1, 128);
  bounded('attempt1Excerpt', 0, 4000);
  assert.equal(typeof event.attempt2DurationMs, 'number');
  assert.equal(Number.isInteger(event.attempt2DurationMs), true);
  assert.ok(event.attempt2DurationMs >= 0);
  bounded('event', 1, 256);
  bounded('job', 1, 256);
  bounded('repo', 1, 256);
  bounded('sha', 1, 128);
  bounded('testFile', 1, 512);
  bounded('testName', 1, 1024);
  bounded('timestamp', 1, 64);
  bounded('workflow', 1, 256);
  assert.match(event.timestamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/);
  assert.equal(Number.isNaN(Date.parse(event.timestamp)), false);
}

function reportEntry(name, status, assertions = []) {
  return {
    name,
    status,
    message: status === 'failed' && assertions.length === 0 ? 'Test suite failed to run' : '',
    assertionResults: assertions,
  };
}

function failedAssertion(fullName, message) {
  return {
    fullName,
    title: fullName.split(' ').at(-1),
    status: 'failed',
    failureMessages: [message],
  };
}

function passedAssertion(fullName) {
  return { fullName, title: fullName, status: 'passed', failureMessages: [] };
}

function jsonReport(testResults, failedFiles = 0) {
  return {
    numFailedTestSuites: failedFiles,
    numFailedTests: failedFiles,
    numPassedTestSuites: testResults.length - failedFiles,
    numPassedTests: Math.max(0, testResults.length - failedFiles),
    numTotalTestSuites: testResults.length,
    numTotalTests: testResults.length,
    success: failedFiles === 0,
    testResults,
  };
}

function makeFakeRunner(t, { runner, root, report, exitCodes }) {
  const statePath = join(root, 'runner-state.json');
  const state = { calls: [], envs: [], exitCodes, report };
  writeFileSync(statePath, JSON.stringify(state));
  const binDir = join(root, 'node_modules', '.bin');
  mkdirSync(binDir, { recursive: true });
  const binary = join(binDir, runner);
  writeFileSync(
    binary,
    `#!/usr/bin/env node
const fs = require('node:fs');
const statePath = process.env.FAKE_RUNNER_STATE;
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const args = process.argv.slice(2);
state.calls.push(args);
state.envs.push(process.env.NODE_ENV ?? null);
const flag = args.find(arg => arg.startsWith('--outputFile=')) ||
  args.find(arg => arg.startsWith('--outputFile.json='));
if (flag) {
  const reportPath = flag.slice(flag.indexOf('=') + 1);
  const body = typeof state.report === 'string' ? state.report : JSON.stringify(state.report);
  fs.writeFileSync(reportPath, body);
}
fs.writeFileSync(statePath, JSON.stringify(state));
const index = Math.min(state.calls.length - 1, state.exitCodes.length - 1);
process.exit(state.exitCodes[index]);
`,
    'utf8'
  );
  chmodSync(binary, 0o755);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    ...BASE_ENV,
    GITHUB_REPOSITORY: 'Kilo-Org/cloud',
    GITHUB_SHA: SHA,
    GITHUB_WORKFLOW: 'CI',
    GITHUB_JOB: 'web-test (2/6)',
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_WORKSPACE: root,
    CI_FLAKE_REPORT_PATH: join(root, 'ci-flakes.jsonl'),
    FAKE_RUNNER_STATE: statePath,
  };
  return {
    binary,
    statePath,
    env,
    calls: () => JSON.parse(readFileSync(statePath, 'utf8')).calls,
    envs: () => JSON.parse(readFileSync(statePath, 'utf8')).envs,
    jsonlPath: join(root, 'ci-flakes.jsonl'),
  };
}

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'ci-flake-wrapper-test-'));
}

test('parseCliArgs accepts runner, root, and the command after --', () => {
  assert.deepEqual(
    parseCliArgs([
      '--runner',
      'jest',
      '--root',
      'apps/web',
      '--',
      'pnpm',
      '--filter',
      'web',
      'test',
    ]),
    { runner: 'jest', root: 'apps/web', command: ['pnpm', '--filter', 'web', 'test'] }
  );
  assert.deepEqual(parseCliArgs(['--runner=vitest', '--', 'vitest', 'run']).runner, 'vitest');
  assert.throws(
    () => parseCliArgs(['--runner', 'mocha', '--', 'mocha']),
    /--runner must be jest or vitest/
  );
  assert.throws(() => parseCliArgs(['--runner', 'jest', '--']), /missing test command/);
  assert.throws(
    () => parseCliArgs(['--unknown', '--runner', 'jest', '--', 'jest']),
    /unknown argument/
  );
});

test('reporterArgsFor keeps console output and writes the JSON report to the requested path', () => {
  assert.deepEqual(reporterArgsFor('jest', '/tmp/report.json'), [
    '--json',
    '--outputFile=/tmp/report.json',
  ]);
  assert.deepEqual(reporterArgsFor('vitest', '/tmp/report.json'), [
    '--reporter=default',
    '--reporter=json',
    '--outputFile.json=/tmp/report.json',
  ]);
  assert.throws(() => reporterArgsFor('mocha', '/tmp/report.json'), /unsupported runner/);
});

test('buildRerunInvocation targets only the failed files with the project runner binary', () => {
  assert.deepEqual(
    buildRerunInvocation('jest', '/repo/apps/web', ['/repo/apps/web/src/a.test.ts']),
    {
      command: '/repo/apps/web/node_modules/.bin/jest',
      args: ['--runTestsByPath', '/repo/apps/web/src/a.test.ts'],
      cwd: '/repo/apps/web',
    }
  );
  assert.deepEqual(
    buildRerunInvocation('vitest', '/repo/apps/mobile', ['/repo/apps/mobile/src/a.test.ts']),
    {
      command: '/repo/apps/mobile/node_modules/.bin/vitest',
      args: ['run', '/repo/apps/mobile/src/a.test.ts'],
      cwd: '/repo/apps/mobile',
    }
  );
  assert.deepEqual(
    buildRerunInvocation('vitest', '/repo/apps/mobile', ['/repo/apps/mobile/src/a.test.ts'], {
      pnpmFilter: 'kilo-app',
      cwd: '/repo',
    }),
    {
      command: 'pnpm',
      args: ['--filter', 'kilo-app', 'exec', 'vitest', 'run', '/repo/apps/mobile/src/a.test.ts'],
      cwd: '/repo',
    }
  );
  assert.deepEqual(
    buildRerunInvocation('jest', '/repo/apps/web', ['/repo/apps/web/src/a.test.ts'], {
      pnpmFilter: 'web',
      cwd: '/repo',
    }),
    {
      command: 'pnpm',
      args: ['--filter', 'web', 'exec', 'jest', '--runTestsByPath', '/repo/apps/web/src/a.test.ts'],
      cwd: '/repo',
    }
  );
  assert.throws(() => buildRerunInvocation('jest', '/repo', []), /at least one failed test file/);
});

test('failedTestFilesFromReport selects only failed files and fails closed on invalid reports', () => {
  const failed = failedTestFilesFromReport({
    testResults: [
      reportEntry('/repo/a.test.ts', 'passed', [passedAssertion('passes')]),
      reportEntry('/repo/b.test.ts', 'failed', [failedAssertion('fails', 'Error: boom')]),
      reportEntry('/repo/c.test.ts', 'failed', []),
    ],
  });
  assert.deepEqual(
    failed.map(file => file.name),
    ['/repo/b.test.ts', '/repo/c.test.ts']
  );
  assert.equal(failedTestFilesFromReport({}), null);
  assert.equal(failedTestFilesFromReport(null), null);
});

test('no_tests exits 0 without retrying or writing telemetry', async t => {
  const root = tempRoot(t);
  const runner = makeFakeRunner(t, {
    runner: 'jest',
    root,
    report: jsonReport([], 0),
    exitCodes: [0],
  });
  const outcome = await runWithFlakeTelemetry({
    runner: 'jest',
    root,
    cwd: root,
    command: [runner.binary],
    env: runner.env,
    fetchImpl: () => assert.fail('no Axiom request on no_tests'),
  });
  assert.deepEqual(outcome, { kind: 'no_tests', exitCode: 0 });
  assert.equal(runner.calls().length, 1);
  assert.equal(runner.calls()[0].includes('--json'), true);
  assert.equal(
    runner.calls()[0].some(arg => arg.startsWith('--outputFile=')),
    true
  );
  assert.equal(existsSync(runner.jsonlPath), false);
});

test('clean_pass exits 0 after a passing attempt with no rerun', async t => {
  const root = tempRoot(t);
  const runner = makeFakeRunner(t, {
    runner: 'vitest',
    root,
    report: jsonReport(
      [reportEntry(join(root, 'src/a.test.ts'), 'passed', [passedAssertion('passes')])],
      0
    ),
    exitCodes: [0],
  });
  const outcome = await runWithFlakeTelemetry({
    runner: 'vitest',
    root,
    cwd: root,
    command: [runner.binary],
    env: runner.env,
    fetchImpl: () => assert.fail('no Axiom request on clean_pass'),
  });
  assert.deepEqual(outcome, { kind: 'clean_pass', exitCode: 0 });
  assert.equal(runner.calls().length, 1);
  assert.equal(runner.calls()[0].includes('--reporter=default'), true);
  assert.equal(
    runner.calls()[0].some(arg => arg.startsWith('--outputFile.json=')),
    true
  );
});

test('flaked_and_recovered retries only failed files, writes JSONL, and posts ci-flake-v1 to Axiom', async t => {
  const root = tempRoot(t);
  const fileA = join(root, 'src/a.test.ts');
  const fileB = join(root, 'src/b.test.ts');
  const filePassed = join(root, 'src/passing.test.ts');
  const runner = makeFakeRunner(t, {
    runner: 'jest',
    root,
    report: jsonReport(
      [
        reportEntry(filePassed, 'passed', [passedAssertion('stays green')]),
        reportEntry(fileA, 'failed', [
          failedAssertion('a suite flakes on cleanup', 'Error: first flake'),
        ]),
        reportEntry(fileB, 'failed', [
          failedAssertion('b suite flakes on timer', 'Error: second flake'),
        ]),
      ],
      2
    ),
    exitCodes: [1, 0],
  });
  const posts = [];
  const fetchImpl = async (url, init) => {
    posts.push({ url, init });
    return new Response(JSON.stringify({ ingested: 2 }), { status: 200 });
  };
  runner.env.AXIOM_API_TOKEN = 'test-axiom-token';
  runner.env.NODE_ENV = 'development';
  const outcome = await runWithFlakeTelemetry({
    runner: 'jest',
    root,
    cwd: root,
    command: [runner.binary, '--ci', '--maxWorkers=2'],
    env: runner.env,
    fetchImpl,
    now: () => new Date('2026-12-23T02:00:00.000Z'),
  });
  assert.equal(outcome.kind, 'flaked_and_recovered');
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.events.length, 2);

  const calls = runner.calls();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], ['--runTestsByPath', fileA, fileB]);
  assert.equal(calls[0].includes('--json'), true);
  assert.deepEqual(runner.envs(), ['development', 'test']);

  const lines = readFileSync(runner.jsonlPath, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  const written = lines.map(line => JSON.parse(line));
  assert.deepEqual(written, outcome.events);
  for (const event of written) {
    assertCiFlakeEventSchema(event);
    assert.equal(event.repo, 'Kilo-Org/cloud');
    assert.equal(event.job, 'web-test (2/6)');
    assert.equal(event.workflow, 'CI');
    assert.equal(event.event, 'pull_request');
    assert.equal(event.sha, SHA);
    assert.equal(event.timestamp, '2026-12-23T02:00:00.000Z');
    assert.equal(event.attempt2DurationMs >= 0, true);
    assert.equal(event.attempt1ErrorHash.length, 64);
  }
  assert.equal(written[0].testFile, 'src/a.test.ts');
  assert.equal(written[1].testFile, 'src/b.test.ts');
  assert.match(written[0].testName, /a suite flakes on cleanup/);
  assert.match(written[0].attempt1Excerpt, /first flake/);
  assert.match(written[1].testName, /b suite flakes on timer/);
  assert.match(written[1].attempt1Excerpt, /second flake/);
  assert.notEqual(written[0].attempt1ErrorHash, written[1].attempt1ErrorHash);

  assert.equal(posts.length, 1);
  assert.equal(
    posts[0].url,
    `https://api.axiom.co/v1/datasets/${DEFAULT_AXIOM_CI_FLAKES_DATASET}/ingest`
  );
  assert.equal(posts[0].init.method, 'POST');
  assert.equal(posts[0].init.headers.Authorization, 'Bearer test-axiom-token');
  assert.equal(posts[0].init.headers['Content-Type'], 'application/json');
  assert.equal(posts[0].init.signal instanceof AbortSignal, true);
  assert.equal(posts[0].init.signal.aborted, false);
  assert.deepEqual(JSON.parse(posts[0].init.body), written);
});

test('vitest flake recovery reruns the failed file, keeps JSONL, and skips Axiom when the token is unset', async t => {
  const root = tempRoot(t);
  const file = join(root, 'src/flaky.mounted.test.tsx');
  const runner = makeFakeRunner(t, {
    runner: 'vitest',
    root,
    report: jsonReport(
      [
        reportEntry(file, 'failed', [
          failedAssertion('mounts once', 'AssertionError: duplicate mount'),
        ]),
      ],
      1
    ),
    exitCodes: [1, 0],
  });
  let fetchCalls = 0;
  runner.env.NODE_ENV = 'custom';
  const outcome = await runWithFlakeTelemetry({
    runner: 'vitest',
    root,
    cwd: root,
    command: [runner.binary, '--shard=2/3'],
    env: runner.env,
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 200 });
    },
  });
  assert.equal(outcome.kind, 'flaked_and_recovered');
  assert.equal(fetchCalls, 0);
  const calls = runner.calls();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].includes('--reporter=default'), true);
  assert.equal(calls[0].includes('--reporter=json'), true);
  assert.deepEqual(calls[1], ['run', file]);
  assert.deepEqual(runner.envs(), ['custom', 'custom']);
  assert.equal(existsSync(runner.jsonlPath), true);
  const events = readFileSync(runner.jsonlPath, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
  assert.equal(events.length, 1);
  assertCiFlakeEventSchema(events[0]);
  assert.equal(events[0].testFile, 'src/flaky.mounted.test.tsx');
});

test(`systemic failures with more than ${MAX_RERUN_FAILED_FILES} failed files fail fast with zero retries`, async t => {
  const root = tempRoot(t);
  const failedResults = Array.from({ length: MAX_RERUN_FAILED_FILES + 1 }, (_value, index) =>
    reportEntry(join(root, `src/fail-${index}.test.ts`), 'failed', [
      failedAssertion(`fails ${index}`, `Error: systemic ${index}`),
    ])
  );
  const runner = makeFakeRunner(t, {
    runner: 'jest',
    root,
    report: jsonReport(failedResults, failedResults.length),
    exitCodes: [1, 0],
  });
  let fetchCalls = 0;
  const outcome = await runWithFlakeTelemetry({
    runner: 'jest',
    root,
    cwd: root,
    command: [runner.binary],
    env: runner.env,
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 200 });
    },
  });
  assert.equal(outcome.kind, 'failed');
  assert.equal(outcome.exitCode, 1);
  assert.equal(outcome.reason, 'systemic');
  assert.equal(outcome.failedFiles.length, MAX_RERUN_FAILED_FILES + 1);
  assert.equal(runner.calls().length, 1, 'systemic failure makes no rerun attempt');
  assert.equal(existsSync(runner.jsonlPath), false);
  assert.equal(fetchCalls, 0);
});

test('a failed attempt 2 exits with the original non-zero code and records no flake', async t => {
  const root = tempRoot(t);
  const file = join(root, 'src/still-failing.test.ts');
  const runner = makeFakeRunner(t, {
    runner: 'jest',
    root,
    report: jsonReport(
      [reportEntry(file, 'failed', [failedAssertion('still fails', 'Error: real bug')])],
      1
    ),
    exitCodes: [7, 1],
  });
  let fetchCalls = 0;
  const outcome = await runWithFlakeTelemetry({
    runner: 'jest',
    root,
    cwd: root,
    command: [runner.binary],
    env: runner.env,
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 200 });
    },
  });
  assert.equal(outcome.kind, 'failed');
  assert.equal(outcome.exitCode, 7);
  assert.equal(outcome.reason, 'attempt2_failed');
  assert.equal(runner.calls().length, 2);
  assert.equal(existsSync(runner.jsonlPath), false);
  assert.equal(fetchCalls, 0);
});

test('unparseable or crash reports fail fast with the original exit code', async t => {
  const root = tempRoot(t);
  const runner = makeFakeRunner(t, {
    runner: 'jest',
    root,
    report: 'not-json',
    exitCodes: [2, 0],
  });
  const outcome = await runWithFlakeTelemetry({
    runner: 'jest',
    root,
    cwd: root,
    command: [runner.binary],
    env: runner.env,
    fetchImpl: () => assert.fail('no Axiom request on crash'),
  });
  assert.equal(outcome.kind, 'failed');
  assert.equal(outcome.exitCode, 2);
  assert.equal(outcome.reason, 'unparseable_report');
  assert.equal(runner.calls().length, 1);
  assert.equal(existsSync(runner.jsonlPath), false);
});

test('Axiom ingest failures are non-fatal for a recovered flake', async t => {
  const root = tempRoot(t);
  const file = join(root, 'src/recovered.test.ts');
  const runner = makeFakeRunner(t, {
    runner: 'jest',
    root,
    report: jsonReport(
      [reportEntry(file, 'failed', [failedAssertion('recovers', 'Error: flaky')])],
      1
    ),
    exitCodes: [1, 0],
  });
  runner.env.AXIOM_API_TOKEN = 'test-token';
  let attempts = 0;
  const outcome = await runWithFlakeTelemetry({
    runner: 'jest',
    root,
    cwd: root,
    command: [runner.binary],
    env: runner.env,
    fetchImpl: async () => {
      attempts += 1;
      throw new Error('Axiom unavailable');
    },
  });
  assert.equal(outcome.kind, 'flaked_and_recovered');
  assert.equal(outcome.exitCode, 0);
  assert.equal(attempts, 1);
  assert.equal(existsSync(runner.jsonlPath), true);
});

test('an invalid dataset name skips Axiom ingest while still recording the local JSONL', async t => {
  assert.equal(resolveAxiomDataset({}), 'ci-flakes');
  assert.equal(resolveAxiomDataset({ AXIOM_CI_FLAKES_DATASET: '' }), null);
  assert.equal(resolveAxiomDataset({ AXIOM_CI_FLAKES_DATASET: "ci-flakes' | drop" }), null);
  const root = tempRoot(t);
  const file = join(root, 'src/recovered.test.ts');
  const runner = makeFakeRunner(t, {
    runner: 'jest',
    root,
    report: jsonReport(
      [reportEntry(file, 'failed', [failedAssertion('recovers', 'Error: flaky')])],
      1
    ),
    exitCodes: [1, 0],
  });
  runner.env.AXIOM_API_TOKEN = 'test-token';
  runner.env.AXIOM_CI_FLAKES_DATASET = 'bad name!';
  let fetchCalls = 0;
  const outcome = await runWithFlakeTelemetry({
    runner: 'jest',
    root,
    cwd: root,
    command: [runner.binary],
    env: runner.env,
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 200 });
    },
  });
  assert.equal(outcome.kind, 'flaked_and_recovered');
  assert.equal(fetchCalls, 0);
  assert.equal(existsSync(runner.jsonlPath), true);
});

test('Axiom posting rejects plaintext or non-Axiom URLs and sends a 5s AbortSignal', async () => {
  assert.equal(resolveAxiomBaseUrl({}), 'https://api.axiom.co');
  assert.equal(
    resolveAxiomBaseUrl({ AXIOM_API_URL: 'https://us-east.axiom.co/' }),
    'https://us-east.axiom.co'
  );
  assert.equal(resolveAxiomBaseUrl({ AXIOM_API_URL: 'http://api.axiom.co' }), null);
  assert.equal(resolveAxiomBaseUrl({ AXIOM_API_URL: 'https://evil.example.com' }), null);
  assert.equal(resolveAxiomBaseUrl({ AXIOM_API_URL: 'https://api.axiom.co.evil.com' }), null);
  assert.equal(
    resolveAxiomBaseUrl({ AXIOM_API_URL: 'http://127.0.0.1:4318' }, true),
    'http://127.0.0.1:4318'
  );

  const event = { testFile: 'src/a.test.ts' };
  const posts = [];
  const fetchImpl = async (url, init) => {
    posts.push({ url, init });
    return new Response('{}', { status: 200 });
  };
  for (const badUrl of [
    'http://api.axiom.co',
    'https://evil.example.com',
    'http://127.0.0.1:4318',
  ]) {
    const result = await postFlakeEvents([event], {
      env: { AXIOM_API_TOKEN: 'tok', AXIOM_API_URL: badUrl },
      fetchImpl,
    });
    assert.deepEqual(result, { posted: false, reason: 'invalid_url' });
  }
  // Environment cannot opt into the insecure-test escape hatch.
  const envAttempt = await postFlakeEvents([event], {
    env: {
      AXIOM_API_TOKEN: 'tok',
      AXIOM_API_URL: 'http://127.0.0.1:4318',
      AXIOM_ALLOW_INSECURE_TEST_URL: '1',
    },
    fetchImpl,
  });
  assert.equal(envAttempt.posted, false);
  assert.equal(posts.length, 0);

  const posted = await postFlakeEvents([event], {
    env: { AXIOM_API_TOKEN: 'tok' },
    fetchImpl,
  });
  assert.equal(posted.posted, true);
  assert.equal(posts[0].url, 'https://api.axiom.co/v1/datasets/ci-flakes/ingest');
  assert.equal(posts[0].init.signal instanceof AbortSignal, true);

  const local = await postFlakeEvents([event], {
    env: { AXIOM_API_TOKEN: 'tok', AXIOM_API_URL: 'http://127.0.0.1:4318' },
    fetchImpl,
    allowInsecureTestUrl: true,
  });
  assert.equal(local.posted, true);
  assert.equal(posts[1].url, 'http://127.0.0.1:4318/v1/datasets/ci-flakes/ingest');
});

test('buildFlakeEvents clamps long excerpts and test names to CiFlakeEventSchema limits', () => {
  const events = buildFlakeEvents({
    failedFiles: [
      {
        name: '/repo/apps/web/src/huge.test.ts',
        message: '',
        assertions: [
          {
            fullName: 'x'.repeat(2000),
            title: 'huge',
            status: 'failed',
            failureMessages: ['\u001b[31mError: ' + 'y'.repeat(5000)],
          },
        ],
      },
    ],
    root: '/repo/apps/web',
    env: {
      GITHUB_WORKSPACE: '/repo',
      GITHUB_REPOSITORY: 'Kilo-Org/cloud',
      GITHUB_SHA: SHA,
      GITHUB_WORKFLOW: 'CI',
      GITHUB_JOB: 'web-test (1/6)',
      GITHUB_EVENT_NAME: 'merge_group',
    },
    timestamp: '2026-12-23T02:00:00.000Z',
    attempt2DurationMs: 12.6,
  });
  assert.equal(events.length, 1);
  const [event] = events;
  assertCiFlakeEventSchema(event);
  assert.equal(event.testFile, 'apps/web/src/huge.test.ts');
  assert.equal(event.attempt1Excerpt.length, 4000);
  assert.equal(event.testName.length, 1024);
  assert.equal(event.attempt2DurationMs, 13);
  assert.equal(event.event, 'merge_group');
  assert.equal(event.attempt1Excerpt.includes('\u001b'), false);
});

test('createExecutableTempDir failure neither creates nor leaks a report directory', async () => {
  const before = new Set(
    readdirSync(tmpdir()).filter(name => name.startsWith('ci-flake-telemetry-'))
  );
  await assert.rejects(
    runWithFlakeTelemetry({
      runner: 'jest',
      root: '/repo',
      cwd: '/repo',
      command: ['jest'],
      env: BASE_ENV,
      createTempDir: () => {
        throw new Error('no executable temp directory is available');
      },
      makeReportDir: () => assert.fail('report directory must not be created'),
    }),
    /no executable temp directory is available/
  );
  const leaked = readdirSync(tmpdir()).filter(
    name => name.startsWith('ci-flake-telemetry-') && !before.has(name)
  );
  assert.deepEqual(leaked, []);
});

test('report directory creation failure still cleans up the executable temp directory', async () => {
  let cleanedUp = 0;
  await assert.rejects(
    runWithFlakeTelemetry({
      runner: 'jest',
      root: '/repo',
      cwd: '/repo',
      command: ['jest'],
      env: BASE_ENV,
      createTempDir: () => ({
        dir: '/tmp/executable-temp',
        env: { ...BASE_ENV },
        cleanup: () => {
          cleanedUp += 1;
        },
      }),
      makeReportDir: () => {
        throw new Error('mkdtemp failed');
      },
    }),
    /mkdtemp failed/
  );
  assert.equal(cleanedUp, 1);
});

test('report directory cleanup failure does not mask the test result or a thrown error', async t => {
  const root = tempRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runner = makeFakeRunner(t, {
    runner: 'jest',
    root,
    report: jsonReport(
      [reportEntry(join(root, 'src/a.test.ts'), 'passed', [passedAssertion('passes')])],
      0
    ),
    exitCodes: [0],
  });
  let cleanedUp = 0;
  const outcome = await runWithFlakeTelemetry({
    runner: 'jest',
    root,
    cwd: root,
    command: [runner.binary],
    env: runner.env,
    fetchImpl: () => assert.fail('no Axiom request on clean_pass'),
    createTempDir: () => ({
      dir: join(root, 'executable-temp'),
      env: { ...runner.env },
      cleanup: () => {
        cleanedUp += 1;
      },
    }),
    removeTempDir: () => {
      throw new Error('EBUSY');
    },
  });
  assert.deepEqual(outcome, { kind: 'clean_pass', exitCode: 0 });
  assert.equal(cleanedUp, 1);

  await assert.rejects(
    runWithFlakeTelemetry({
      runner: 'jest',
      root,
      cwd: root,
      command: [runner.binary],
      env: runner.env,
      spawn: () => {
        throw new Error('spawn failed');
      },
      removeTempDir: () => {
        throw new Error('EBUSY');
      },
    }),
    /spawn failed/
  );
});

test('redactFlakeExcerpt scrubs quoted JSON and Jest/Vitest diff credentials as well as Bearer tokens', async () => {
  const { redactFlakeExcerpt } = await import('./run-with-flake-telemetry.mjs');
  const syntheticBearer = ['fake', 'bearer', 'value', '987654'].join('_');
  const syntheticAuth = ['raw', 'auth', 'sample', 'value'].join('-');
  const raw = [
    `Expected: {"password": "demo pass multi word", "authorization": "Custom ${syntheticAuth}"}`,
    "Received: { apiKey: 'demo_api_val', token: 'demo_tok_val' }",
    `Env: AXIOM_API_TOKEN=env_tok_999 CLIENT_SECRET=env_sec_888`,
    `Header: Authorization: Bearer ${syntheticBearer}`,
    `Truncated: {"secret": "unterminated_secret_val`,
    `Escaped: {"password": "part1\\"part2_leaked"}`,
  ].join('\n');
  const scrubbed = redactFlakeExcerpt(raw);
  assert.equal(scrubbed.includes('demo pass multi word'), false);
  assert.equal(scrubbed.includes(syntheticAuth), false);
  assert.equal(scrubbed.includes('demo_api_val'), false);
  assert.equal(scrubbed.includes('demo_tok_val'), false);
  assert.equal(scrubbed.includes('env_tok_999'), false);
  assert.equal(scrubbed.includes('env_sec_888'), false);
  assert.equal(scrubbed.includes(syntheticBearer), false);
  assert.equal(scrubbed.includes('unterminated_secret_val'), false);
  assert.equal(scrubbed.includes('part2_leaked'), false);
  assert.equal(scrubbed.includes('[REDACTED]'), true);
});
