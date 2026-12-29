import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_BUDGET_MS,
  DEFAULT_LIMIT,
  DEFAULT_RUNS,
  SKIP_MESSAGE,
  isPureUnitTestFile,
  main,
  resolveRunner,
  runStress,
  selectStressFiles,
} from './stress-changed-tests.mjs';

function capture() {
  const output = { stdout: '', stderr: '' };
  return {
    output,
    stdout: { write: chunk => (output.stdout += chunk) },
    stderr: { write: chunk => (output.stderr += chunk) },
  };
}

function okSpawn(calls, stepMs = 0) {
  let elapsed = 0;
  const now = () => elapsed;
  const spawn = (command, args) => {
    calls.push({ command, args });
    elapsed += stepMs;
    return { status: 0, signal: null, stdout: '', stderr: '' };
  };
  return { spawn, now };
}

test('selection keeps pure unit tests under the allowed roots', () => {
  const allowed = [
    'scripts/ci/stress-changed-tests.test.mjs',
    'scripts/validate.test.mjs',
    'packages/worker-utils/src/membership.test.ts',
    'packages/sts-contracts/src/broker.test.tsx',
    'services/sts/test/worker/mint-core.test.ts',
    'services/sts/test/repo/policy-files.test.ts',
    'apps/mobile/src/lib/session.test.tsx',
    'apps/web/src/lib/format.test.ts',
  ];
  for (const file of allowed) assert.equal(isPureUnitTestFile(file), true, file);
  assert.deepEqual(selectStressFiles(allowed, { limit: allowed.length }), allowed);
});

test('selection rejects infrastructure, integration and out-of-scope tests', () => {
  const denied = [
    'services/sts/test/repo/db-migration-lease-pg17.test.ts',
    'packages/db/src/schema.test.ts',
    'services/foo/test/postgres-store.test.ts',
    'services/foo/test/e2e/flow.test.ts',
    'apps/web/tests/e2e/checkout.test.ts',
    'apps/web/src/foo.integration.test.ts',
    'apps/web/src/playwright-helpers.test.ts',
    'services/foo/test/docker-compose.test.ts',
    'services/foo/src/browser-acl.test.ts',
    'services/foo/test/migrations.test.ts',
    'services/foo/test/live-check.test.ts',
    'services/foo/test/bar.test.mjs',
    'apps/extension/src/a.test.ts',
    'scripts/foo.test.ts',
    'README.md',
    '../scripts/foo.test.mjs',
  ];
  for (const file of denied) assert.equal(isPureUnitTestFile(file), false, file);
});

test('selection caps changed files at the first five', () => {
  const files = Array.from({ length: 8 }, (_, index) => `scripts/ci/suite-${index}.test.mjs`);
  const selected = selectStressFiles(files);
  assert.equal(selected.length, DEFAULT_LIMIT);
  assert.deepEqual(selected, files.slice(0, 5));
});

test('zero pure unit test files skips cleanly without running a process', () => {
  const { output, stdout, stderr } = capture();
  const result = runStress({
    changedFiles: ['README.md', 'services/sts/test/repo/db-migration-lease-pg17.test.ts'],
    spawn: () => {
      throw new Error('must not spawn');
    },
    stdout,
    stderr,
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.results, []);
  assert.equal(output.stdout, `${SKIP_MESSAGE}\n`);
});

test('a deterministic test passes ten of ten runs with summaries', () => {
  const { output, stdout, stderr } = capture();
  const calls = [];
  const { spawn, now } = okSpawn(calls, 100);
  const result = runStress({
    changedFiles: ['scripts/ci/stable.test.mjs'],
    root: '/tmp/repo',
    spawn,
    now,
    stdout,
    stderr,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(calls.length, DEFAULT_RUNS);
  assert.deepEqual(calls[0], {
    command: process.execPath,
    args: ['--test', 'scripts/ci/stable.test.mjs'],
  });
  assert.equal(output.stdout, `PASS ${DEFAULT_RUNS}/${DEFAULT_RUNS} scripts/ci/stable.test.mjs\n`);
});

test('a flaky test fails fast on the first failing run with output', () => {
  const { output, stdout, stderr } = capture();
  const calls = [];
  let elapsed = 0;
  const spawn = (command, args) => {
    calls.push({ command, args });
    elapsed += 10;
    if (calls.length === 5) {
      return { status: 1, signal: null, stdout: 'flaky stdout', stderr: 'flaky stderr' };
    }
    return { status: 0, signal: null, stdout: '', stderr: '' };
  };
  const result = runStress({
    changedFiles: ['services/sts/src/a.test.ts', 'services/sts/src/b.test.ts'],
    root: '/tmp/repo',
    spawn,
    now: () => elapsed,
    stdout,
    stderr,
    resolve: () => ({
      command: 'pnpm',
      args: ['exec', 'vitest', 'run'],
      cwd: '/tmp/repo',
      env: {},
    }),
  });
  assert.equal(result.exitCode, 1);
  assert.equal(calls.length, 5);
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].runNumber, 5);
  assert.match(
    output.stdout,
    /FLAKE services\/sts\/src\/a\.test\.ts failed on run 5\/10 \(exit 1\):/
  );
  assert.match(output.stdout, /flaky stdout/);
  assert.match(output.stdout, /flaky stderr/);
  assert.doesNotMatch(output.stdout, /services\/sts\/src\/b\.test\.ts/);
});

test('the per-file wall budget stops repeated runs after passing', () => {
  const { output, stdout, stderr } = capture();
  const calls = [];
  const { spawn, now } = okSpawn(calls, 20_000);
  const result = runStress({
    changedFiles: ['scripts/ci/slow.test.mjs'],
    root: '/tmp/repo',
    budgetMs: DEFAULT_BUDGET_MS,
    spawn,
    now,
    stdout,
    stderr,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(calls.length, 2);
  assert.equal(result.results[0].completed, 2);
  assert.equal(result.results[0].budgetReached, true);
  assert.match(
    output.stdout,
    /^PASS 2\/10 \(40\.0s per-file budget\) scripts\/ci\/slow\.test\.mjs\n$/
  );
});

test('runner selection maps each root to its repository runner', t => {
  const root = mkdtempSync(join(tmpdir(), 'stress-gate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of [
    'services/sts',
    'services/sts/test/repo',
    'apps/web',
    'packages/worker-utils',
  ]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  writeFileSync(join(root, 'services/sts/package.json'), '{}\n');
  writeFileSync(join(root, 'services/sts/vitest.node.config.ts'), 'export default {};\n');
  writeFileSync(join(root, 'apps/web/package.json'), '{}\n');
  writeFileSync(join(root, 'packages/worker-utils/package.json'), '{}\n');
  writeFileSync(join(root, 'packages/worker-utils/tsconfig.json'), '{}\n');

  assert.deepEqual(resolveRunner('scripts/a.test.mjs', root), {
    command: process.execPath,
    args: ['--test', 'scripts/a.test.mjs'],
    cwd: root,
    env: {},
  });
  assert.deepEqual(resolveRunner('services/sts/test/repo/policy-files.test.ts', root), {
    command: 'pnpm',
    args: [
      'exec',
      'vitest',
      'run',
      '--config',
      'vitest.node.config.ts',
      'test/repo/policy-files.test.ts',
    ],
    cwd: join(root, 'services/sts'),
    env: {},
  });
  assert.deepEqual(resolveRunner('services/sts/test/worker/mint-core.test.ts', root), {
    command: 'pnpm',
    args: ['exec', 'vitest', 'run', 'test/worker/mint-core.test.ts'],
    cwd: join(root, 'services/sts'),
    env: {},
  });
  assert.deepEqual(resolveRunner('apps/web/src/lib/format.test.ts', root), {
    command: 'pnpm',
    args: ['exec', 'jest', 'src/lib/format.test.ts'],
    cwd: join(root, 'apps/web'),
    env: { NODE_ENV: 'test' },
  });
  assert.deepEqual(resolveRunner('packages/worker-utils/src/membership.test.ts', root), {
    command: 'pnpm',
    args: ['exec', 'vitest', 'run', 'src/membership.test.ts'],
    cwd: join(root, 'packages/worker-utils'),
    env: {},
  });
});

test('plan mode writes selection count and install requirement without running tests', t => {
  const root = mkdtempSync(join(tmpdir(), 'stress-plan-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outputPath = join(root, 'github-output');
  const { output, stdout, stderr } = capture();
  const code = main(['--plan', '--base', 'a'.repeat(40), '--github-output', outputPath], {
    stdout,
    stderr,
    gitChangedFiles: () =>
      'README.md\nscripts/ci/a.test.mjs\nservices/sts/src/a.test.ts\napps/web/src/b.test.ts\n',
    spawn: () => {
      throw new Error('plan mode must not spawn');
    },
  });
  assert.equal(code, 0);
  assert.match(
    output.stdout,
    /^scripts\/ci\/a\.test\.mjs\nservices\/sts\/src\/a\.test\.ts\napps\/web\/src\/b\.test\.ts\n$/
  );
  assert.equal(readFileSync(outputPath, 'utf8'), 'count=3\nneeds_install=true\n');

  const scriptsOnly = join(root, 'github-output-scripts');
  const scriptsCode = main(['--plan', '--base', 'a'.repeat(40), '--github-output', scriptsOnly], {
    stdout,
    stderr,
    gitChangedFiles: () => 'scripts/ci/a.test.mjs\n',
  });
  assert.equal(scriptsCode, 0);
  assert.equal(readFileSync(scriptsOnly, 'utf8'), 'count=1\nneeds_install=false\n');
});

test('invalid base SHA fails closed', () => {
  const { output, stdout, stderr } = capture();
  const code = main(['--base', 'not-a-sha'], { stdout, stderr });
  assert.equal(code, 1);
  assert.match(output.stderr, /invalid base SHA/);
});
