import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createExecutableTempDir, resolveExecutableTempBase } from './executable-temp-dir.mjs';
import { decodeExecutionRecordLines } from './execution-record.mjs';
import { runWithFlakeTelemetry } from './run-with-flake-telemetry.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SHA = 'c'.repeat(40);

test('executable temp base skips candidates whose probe reports no execution', () => {
  const probed = [];
  const base = resolveExecutableTempBase({
    candidates: ['/noexec/tmp', '', '/exec/fallback'],
    canExecute: directory => {
      probed.push(directory);
      return directory === '/exec/fallback';
    },
  });
  assert.equal(base, '/exec/fallback');
  assert.deepEqual(probed, ['/noexec/tmp', '/exec/fallback']);
});

test('executable temp base fails when no candidate allows execution', () => {
  assert.throws(
    () =>
      resolveExecutableTempBase({
        candidates: ['/noexec/one', '/noexec/two'],
        canExecute: () => false,
      }),
    /no executable temporary directory is available/
  );
});

function findJestBinary() {
  for (const candidate of [
    join(REPO_ROOT, 'apps', 'web', 'node_modules', '.bin', 'jest'),
    join(REPO_ROOT, 'node_modules', '.bin', 'jest'),
  ]) {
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

function makeShim(fixtureRoot, realBinary) {
  const binDir = join(fixtureRoot, 'node_modules', '.bin');
  mkdirSync(binDir, { recursive: true });
  const shim = join(binDir, 'jest');
  writeFileSync(shim, `#!/bin/sh\nexec "${realBinary}" "$@"\n`, 'utf8');
  chmodSync(shim, 0o755);
  return shim;
}

function makeFixtureProject(t, files) {
  const realBinary = findJestBinary();
  if (realBinary === null) {
    throw new Error('required jest binary is not installed');
  }
  const repoRoot = createExecutableTempDir('ci-exec-jest-fixture-', REPO_ROOT);
  const root = join(repoRoot, 'apps', 'web');
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, 'jest.config.cjs'),
    "module.exports = { testEnvironment: 'node', testMatch: ['**/*.test.js'], transform: {} };\n",
    'utf8'
  );
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(root, name), body, 'utf8');
  }
  const binary = makeShim(root, realBinary);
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
    NODE_ENV: 'test',
    CI_FLAKE_REPORT_PATH: join(repoRoot, 'ci-flakes.jsonl'),
  });
  return { binary, root, repoRoot, env, file: name => `apps/web/${name}` };
}

function captureStream() {
  const chunks = [];
  return {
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

async function runWrapper(fixture, stream, fetchImpl) {
  return await runWithFlakeTelemetry({
    runner: 'jest',
    root: fixture.root,
    cwd: fixture.root,
    command: [fixture.binary],
    env: fixture.env,
    recordStream: stream,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

test('real jest fixture project records passing and deterministic failing files', async t => {
  const run = async () => {
    const fixture = makeFixtureProject(t, {
      'pass.test.js': "test('passes', () => { expect(1).toBe(1); });\n",
      'fail.test.js': "test('fails deterministically', () => { expect('left').toBe('right'); });\n",
    });
    fixture.env.CI_EXECUTION_RECORDS = '1';
    const stream = captureStream();
    const outcome = await runWrapper(fixture, stream, () =>
      assert.fail('no network for persistent failure')
    );
    return {
      fixture,
      outcome,
      records: decodeExecutionRecordLines(stream.text()).records,
    };
  };
  const first = await run();
  assert.equal(first.outcome.kind, 'failed');
  assert.equal(first.outcome.exitCode, 1);
  assert.equal(first.outcome.reason, 'attempt2_failed');
  const passingRecords = first.records.filter(
    record => record.file === first.fixture.file('pass.test.js')
  );
  const failingRecords = first.records
    .filter(record => record.file === first.fixture.file('fail.test.js'))
    .sort((left, right) => left.attempt - right.attempt);
  assert.equal(passingRecords.length, 1);
  assert.equal(passingRecords[0].status, 'passed');
  assert.ok(passingRecords[0].durationMs > 0);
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
  const secondFailing = second.records.find(
    record => record.file === second.fixture.file('fail.test.js') && record.attempt === 1
  );
  assert.equal(
    failingRecords[0].failureFingerprint,
    secondFailing.failureFingerprint,
    'two independent runs share the fingerprint'
  );
});

test('real jest fixture project records controlled failed-file recovery', async t => {
  const fixture = makeFixtureProject(t, {
    'pass.test.js': "test('passes', () => { expect(1).toBe(1); });\n",
    'recovered.test.js': [
      "const { existsSync, writeFileSync } = require('node:fs');",
      "const { join } = require('node:path');",
      "const marker = join(__dirname, 'recovered.marker');",
      "test('recovers on rerun', () => {",
      '  if (existsSync(marker)) { expect(1).toBe(1); return; }',
      "  writeFileSync(marker, 'ran');",
      '  expect(1).toBe(2);',
      '});',
      '',
    ].join('\n'),
  });
  fixture.env.CI_EXECUTION_RECORDS = '1';
  const stream = captureStream();
  const outcome = await runWrapper(
    fixture,
    stream,
    async () => new Response('{}', { status: 200 })
  );
  assert.equal(outcome.kind, 'flaked_and_recovered');
  assert.equal(outcome.exitCode, 0);
  const records = decodeExecutionRecordLines(stream.text()).records;
  const passing = records.filter(record => record.file === fixture.file('pass.test.js'));
  assert.equal(passing.length, 1);
  assert.equal(passing[0].status, 'passed');
  const recovered = records
    .filter(record => record.file === fixture.file('recovered.test.js'))
    .sort((left, right) => left.attempt - right.attempt);
  assert.deepEqual(
    recovered.map(record => [record.attempt, record.status, record.recovery]),
    [
      [1, 'failed', 'recovered'],
      [2, 'passed', 'recovered'],
    ]
  );
  assert.equal(recovered[0].failureFingerprint.length, 64);
});
