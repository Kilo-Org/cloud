import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import test from 'node:test';

import { load } from 'js-yaml';

import {
  DEFAULT_BUDGET_MS,
  DEFAULT_LIMIT,
  DEFAULT_PER_RUN_TIMEOUT_MS,
  DEFAULT_RUNS,
  SKIP_MESSAGE,
  installFiltersFor,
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
  const spawn = (command, args, options = {}) => {
    const timeout = options.timeout ?? Infinity;
    calls.push({ command, args, env: options.env, timeout });
    if (stepMs > timeout) {
      elapsed += timeout;
      return {
        status: null,
        signal: 'SIGTERM',
        error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }),
        stdout: '',
        stderr: '',
      };
    }
    elapsed += stepMs;
    return { status: 0, signal: null, stdout: '', stderr: '' };
  };
  return { spawn, now };
}

test('selection keeps pure unit tests under verified runner roots', () => {
  const allowed = [
    'scripts/ci/stress-changed-tests.test.mjs',
    'scripts/validate.test.mjs',
    'packages/app-shared/src/agent-briefing.test.ts',
    'packages/worker-utils/src/membership.test.ts',
    'packages/sts-contracts/src/broker.test.ts',
    'packages/uts-contracts/src/account.test.ts',
    'services/sts/test/worker/mint-core.test.ts',
    'services/sts/test/repo/policy-files.test.ts',
    'services/internal-read-proxy/test/worker/handler.test.ts',
  ];
  for (const file of allowed) assert.equal(isPureUnitTestFile(file), true, file);
  assert.deepEqual(selectStressFiles(allowed, { limit: allowed.length }), allowed);
});

test('selection rejects infrastructure, unmapped, integration and out-of-scope tests', () => {
  const denied = [
    'apps/web/src/lib/format.test.ts',
    'apps/mobile/src/lib/session.test.tsx',
    'services/sts/test/repo/db-migration-lease-pg17.test.ts',
    'services/sts/test/runtime/runtime.test.ts',
    'services/unmapped/test/worker/a.test.ts',
    'packages/db/src/schema.test.ts',
    'packages/worker-utils/test/postgres/foo.test.ts',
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

test('selection skips pre-sharded wiring suites and still stresses fast scripts tests', () => {
  const sharded = [
    'scripts/ci/execution-record.test.mjs',
    'scripts/deployment-workflows.test.mjs',
    'scripts/ci/selected-obligations.test.mjs',
    'scripts/ci/scan-commit-range-trufflehog.test.mjs',
  ];
  for (const file of sharded) assert.equal(isPureUnitTestFile(file), false, file);
  const fast = [
    'scripts/ci/stress-changed-tests.test.mjs',
    'scripts/ci-wiring-inventory.test.mjs',
    'scripts/ci-wiring-shards.test.mjs',
  ];
  for (const file of fast) assert.equal(isPureUnitTestFile(file), true, file);
  const { output, stdout, stderr } = capture();
  const calls = [];
  const elapsed = 0;
  const spawn = (command, args, options = {}) => {
    calls.push({ command, args, timeout: options.timeout });
    return { status: 0, signal: null, stdout: '', stderr: '' };
  };
  const result = runStress({
    changedFiles: [...sharded, ...fast],
    root: '/tmp/repo',
    spawn,
    now: () => elapsed,
    stdout,
    stderr,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(calls.length, DEFAULT_RUNS * fast.length);
  for (const file of fast) {
    assert.match(output.stdout, new RegExp(`^PASS 10/10 ${file}$`, 'm'));
  }
  for (const file of sharded) assert.doesNotMatch(output.stdout, new RegExp(file));
});

test('selection caps changed files at the first five', () => {
  const files = Array.from({ length: 8 }, (_, index) => `scripts/ci/suite-${index}.test.mjs`);
  const selected = selectStressFiles(files);
  assert.equal(selected.length, DEFAULT_LIMIT);
  assert.deepEqual(selected, files.slice(0, 5));
});

test('install filters include workspace dependency closures needed by selected workspace tests', () => {
  const selected = [
    'services/sts/test/worker/a.test.ts',
    'services/sts/test/repo/b.test.ts',
    'services/internal-read-proxy/test/worker/c.test.ts',
    'packages/app-shared/src/d.test.ts',
    'packages/worker-utils/src/e.test.ts',
    'packages/sts-contracts/src/f.test.ts',
    'packages/uts-contracts/src/g.test.ts',
  ];
  assert.equal(
    installFiltersFor(selected),
    [
      '--filter {.}',
      '--filter cloudflare-sts...',
      '--filter cloudflare-git-token-service...',
      '--filter kilo-chat...',
      '--filter cloudflare-session-ingest...',
      '--filter cloud-agent-next...',
      '--filter cloudflare-ai-attribution...',
      '--filter auto-routing-benchmark...',
      '--filter auto-routing...',
      '--filter kilo-code-review-worker...',
      '--filter cloudflare-scim-sync...',
      '--filter cloudflare-session-sync...',
      '--filter user-data-export...',
      '--filter cloudflare-internal-read-proxy...',
      '--filter @kilocode/app-shared...',
      '--filter @kilocode/worker-utils...',
      '--filter @kilocode/sts-contracts...',
      '--filter @kilocode/uts-contracts...',
    ].join(' ')
  );
  assert.equal(
    installFiltersFor(['packages/uts-contracts/src/g.test.ts']),
    [
      '--filter {.}',
      '--filter @kilocode/uts-contracts...',
      '--filter @kilocode/app-shared...',
    ].join(' ')
  );
  assert.equal(installFiltersFor([]), '');
});

test('script tests fall back to a full workspace install', () => {
  assert.equal(installFiltersFor(['scripts/ci/a.test.mjs']), '');
  assert.equal(
    installFiltersFor(['scripts/eas-cli-config.test.mjs', 'services/sts/test/worker/a.test.ts']),
    ''
  );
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

test('a deterministic test passes ten of ten runs with child test selection disabled', () => {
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
  assert.equal(calls[0].command, process.execPath);
  assert.deepEqual(calls[0].args, ['--test', 'scripts/ci/stable.test.mjs']);
  assert.equal(calls[0].env.BLACKSMITH_TEST_SELECTION, '0');
  assert.equal(output.stdout, `PASS ${DEFAULT_RUNS}/${DEFAULT_RUNS} scripts/ci/stable.test.mjs\n`);
});

test('a flaky test fails fast on the first failing run with output', () => {
  const { output, stdout, stderr } = capture();
  const calls = [];
  let elapsed = 0;
  const spawn = (command, args, options = {}) => {
    calls.push({ command, args, env: options.env, timeout: options.timeout });
    elapsed += 10;
    if (calls.length === 5) {
      return { status: 1, signal: null, stdout: 'flaky stdout', stderr: 'flaky stderr' };
    }
    return { status: 0, signal: null, stdout: '', stderr: '' };
  };
  const result = runStress({
    changedFiles: ['services/sts/test/worker/a.test.ts', 'services/sts/test/worker/b.test.ts'],
    root: '/tmp/repo',
    spawn,
    now: () => elapsed,
    stdout,
    stderr,
    resolve: () => ({
      command: 'pnpm',
      args: ['--filter', 'cloudflare-sts', 'exec', 'vitest', 'run'],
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
    /FLAKE services\/sts\/test\/worker\/a\.test\.ts failed on run 5\/10 \(exit 1\):/
  );
  assert.match(output.stdout, /flaky stdout/);
  assert.match(output.stdout, /flaky stderr/);
  assert.doesNotMatch(output.stdout, /services\/sts\/test\/worker\/b\.test\.ts/);
});

test('a healthy ten-second test stops cleanly after three runs on the wall budget', () => {
  const { output, stdout, stderr } = capture();
  const calls = [];
  const { spawn, now } = okSpawn(calls, 10_000);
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
  assert.equal(calls.length, 3);
  assert.equal(result.results[0].completed, 3);
  assert.equal(result.results[0].budgetReached, true);
  assert.match(output.stdout, /^PASS 3\/10 \(budget reached\) scripts\/ci\/slow\.test\.mjs\n$/);
});

test('a started run that hangs past the per-run timeout reports FLAKE', () => {
  const { output, stdout, stderr } = capture();
  const calls = [];
  let elapsed = 0;
  const spawn = (_command, _args, options = {}) => {
    calls.push(options.timeout);
    if (calls.length === 1) {
      elapsed += 10_000;
      return { status: 0, signal: null, stdout: '', stderr: '' };
    }
    return {
      status: null,
      signal: 'SIGTERM',
      error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      stdout: '',
      stderr: '',
    };
  };
  const result = runStress({
    changedFiles: ['scripts/ci/slow.test.mjs'],
    root: '/tmp/repo',
    budgetMs: DEFAULT_BUDGET_MS,
    spawn,
    now: () => elapsed,
    stdout,
    stderr,
  });
  assert.equal(result.exitCode, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[1], DEFAULT_PER_RUN_TIMEOUT_MS);
  assert.match(
    output.stdout,
    /FLAKE scripts\/ci\/slow\.test\.mjs failed on run 2\/10 \(timed out, signal SIGTERM\):/
  );
});

test('runner selection maps each explicit root to its verified runner', () => {
  const root = '/tmp/repo';
  assert.deepEqual(resolveRunner('scripts/a.test.mjs', root), {
    command: process.execPath,
    args: ['--test', 'scripts/a.test.mjs'],
    cwd: root,
    env: {},
  });
  assert.deepEqual(resolveRunner('services/sts/test/repo/policy-files.test.ts', root), {
    command: 'pnpm',
    args: [
      '--filter',
      'cloudflare-sts',
      'exec',
      'vitest',
      'run',
      '--config',
      'vitest.node.config.ts',
      'test/repo/policy-files.test.ts',
    ],
    cwd: root,
    env: {},
  });
  assert.deepEqual(resolveRunner('services/sts/test/worker/mint-core.test.ts', root), {
    command: 'pnpm',
    args: ['--filter', 'cloudflare-sts', 'exec', 'vitest', 'run', 'test/worker/mint-core.test.ts'],
    cwd: root,
    env: {},
  });
  assert.deepEqual(
    resolveRunner('services/internal-read-proxy/test/worker/handler.test.ts', root),
    {
      command: 'pnpm',
      args: [
        '--filter',
        'cloudflare-internal-read-proxy',
        'exec',
        'vitest',
        'run',
        'test/worker/handler.test.ts',
      ],
      cwd: root,
      env: {},
    }
  );
  assert.deepEqual(resolveRunner('packages/app-shared/src/agent-briefing.test.ts', root), {
    command: 'pnpm',
    args: [
      '--filter',
      '@kilocode/app-shared',
      'exec',
      'vitest',
      'run',
      'src/agent-briefing.test.ts',
    ],
    cwd: root,
    env: {},
  });
  assert.deepEqual(resolveRunner('packages/worker-utils/src/membership.test.ts', root), {
    command: 'pnpm',
    args: ['--filter', '@kilocode/worker-utils', 'exec', 'vitest', 'run', 'src/membership.test.ts'],
    cwd: root,
    env: {},
  });
  assert.deepEqual(resolveRunner('packages/sts-contracts/src/broker.test.ts', root), {
    command: 'pnpm',
    args: ['--filter', '@kilocode/sts-contracts', 'exec', 'vitest', 'run', 'src/broker.test.ts'],
    cwd: root,
    env: {},
  });
  assert.deepEqual(resolveRunner('packages/uts-contracts/src/account.test.ts', root), {
    command: 'pnpm',
    args: ['--filter', '@kilocode/uts-contracts', 'exec', 'vitest', 'run', 'src/account.test.ts'],
    cwd: root,
    env: {},
  });
  assert.throws(() => resolveRunner('services/unmapped/test/worker/a.test.ts', root));
  assert.throws(() => resolveRunner('apps/mobile/src/lib/session.test.tsx', root));
});

test('renamed test files are part of the changed-file selection', t => {
  const repo = mkdtempSync(join(tmpdir(), 'stress-rename-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('config', 'user.email', 'fixture@example.com');
  git('config', 'user.name', 'Fixture');
  mkdirSync(join(repo, 'scripts/ci'), { recursive: true });
  writeFileSync(join(repo, 'scripts/ci/old.test.mjs'), "import test from 'node:test';\n");
  git('add', 'scripts/ci/old.test.mjs');
  git('commit', '-qm', 'add old test');
  const base = git('rev-parse', 'HEAD').trim();
  git('mv', 'scripts/ci/old.test.mjs', 'scripts/ci/renamed.test.mjs');
  git('commit', '-qm', 'rename test');
  const { output, stdout, stderr } = capture();
  const code = main(['--plan', '--root', repo, '--base', base], { stdout, stderr });
  assert.equal(code, 0);
  assert.equal(output.stderr, '');
  assert.match(output.stdout, /^scripts\/ci\/renamed\.test\.mjs\n$/);
});

test('plan mode writes selection count and install filters without running tests', t => {
  const root = mkdtempSync(join(tmpdir(), 'stress-plan-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outputPath = join(root, 'github-output');
  const { output, stdout, stderr } = capture();
  const code = main(['--plan', '--base', 'a'.repeat(40), '--github-output', outputPath], {
    stdout,
    stderr,
    gitChangedFiles: () =>
      'README.md\nscripts/ci/a.test.mjs\nservices/sts/test/worker/a.test.ts\npackages/app-shared/src/b.test.ts\n',
    spawn: () => {
      throw new Error('plan mode must not spawn');
    },
  });
  assert.equal(code, 0);
  assert.match(
    output.stdout,
    /^scripts\/ci\/a\.test\.mjs\nservices\/sts\/test\/worker\/a\.test\.ts\npackages\/app-shared\/src\/b\.test\.ts\n$/
  );
  assert.equal(readFileSync(outputPath, 'utf8'), 'count=3\ninstall_filters=\n');

  const scriptsOnly = join(root, 'github-output-scripts');
  const scriptsCode = main(['--plan', '--base', 'a'.repeat(40), '--github-output', scriptsOnly], {
    stdout,
    stderr,
    gitChangedFiles: () => 'scripts/ci/a.test.mjs\n',
  });
  assert.equal(scriptsCode, 0);
  assert.equal(readFileSync(scriptsOnly, 'utf8'), 'count=1\ninstall_filters=\n');

  const none = join(root, 'github-output-none');
  const noneCode = main(['--plan', '--base', 'a'.repeat(40), '--github-output', none], {
    stdout,
    stderr,
    gitChangedFiles: () => 'README.md\napps/web/src/a.test.ts\n',
  });
  assert.equal(noneCode, 0);
  assert.equal(readFileSync(none, 'utf8'), 'count=0\ninstall_filters=\n');
});

test('invalid base SHA fails closed', () => {
  const { output, stdout, stderr } = capture();
  const code = main(['--base', 'not-a-sha'], { stdout, stderr });
  assert.equal(code, 1);
  assert.match(output.stderr, /invalid base SHA/);
});

test('pr-test-flake-gate path filters cover every stress runner entry', () => {
  const source = readFileSync(new URL('./stress-changed-tests.mjs', import.meta.url), 'utf8');
  const patterns = Array.from(
    source.matchAll(/^\s*pattern:\s*\/(.+)\/,\s*$/gm),
    match => new RegExp(match[1].replaceAll('\\/', '/'))
  );
  assert.ok(patterns.length > 0, 'stress runner entries declare path patterns');
  const workflow = load(
    readFileSync(new URL('../../.github/workflows/pr-test-flake-gate.yml', import.meta.url), 'utf8')
  );
  const paths = workflow.on?.pull_request?.paths;
  assert.ok(Array.isArray(paths) && paths.length > 0, 'flake gate filters pull_request paths');
  // The dependency-closure policy the stress runner consumes must live in a
  // module whose edits trigger this workflow; otherwise policy changes bypass
  // the gate entirely.
  const closureOwnerFiles = [
    'scripts/ci/run-packed-tests.mjs',
    'scripts/ci/pack-selected-tests.mjs',
  ];
  const closurePolicySymbols = ['EXTRA_CLOSURES', 'installFiltersFor'];
  const owners = [];
  for (const symbol of closurePolicySymbols) {
    const definitionPattern = new RegExp(`^export\\s+(?:const|function)\\s+${symbol}\\b`, 'm');
    const symbolOwners = closureOwnerFiles.filter(file =>
      definitionPattern.test(
        readFileSync(new URL(`./${posix.basename(file)}`, import.meta.url), 'utf8')
      )
    );
    assert.ok(
      symbolOwners.length > 0,
      `dependency closure policy symbol ${symbol} is defined in an owned CI module`
    );
    for (const owner of symbolOwners) {
      assert.ok(
        paths.some(pattern => posix.matchesGlob(owner, pattern)),
        `${owner} defining ${symbol} triggers the flake gate`
      );
      if (!owners.includes(owner)) owners.push(owner);
    }
  }
  for (const required of [
    '.github/workflows/pr-test-flake-gate.yml',
    '.github/actions/ci-tools/action.yml',
    '.github/actions/pnpm-store/action.yml',
    'scripts/ci/stress-changed-tests.mjs',
    'scripts/ci/resolve-base-sha.mjs',
    'scripts/ci/run-packed-tests.mjs',
    'scripts/ci/pack-selected-tests.mjs',
    'scripts/ci-wiring-suites.mjs',
    'scripts/validate.mjs',
    ...owners,
  ]) {
    assert.ok(
      paths.some(pattern => posix.matchesGlob(required, pattern)),
      `${required} triggers the flake gate`
    );
  }
  const samples = [
    'scripts/example.test.mjs',
    'scripts/ci/nested/example.test.mjs',
    'services/sts/test/worker/example.test.ts',
    'services/sts/test/worker/nested/example.test.ts',
    'services/sts/test/repo/example.test.ts',
    'services/sts/test/repo/nested/example.test.ts',
    'services/internal-read-proxy/test/worker/example.test.ts',
    'services/internal-read-proxy/test/worker/nested/example.test.ts',
    'packages/app-shared/src/example.test.ts',
    'packages/app-shared/src/nested/example.test.ts',
    'packages/app-shared/src/example.test.tsx',
    'packages/app-shared/src/nested/example.test.tsx',
    'packages/worker-utils/src/example.test.ts',
    'packages/worker-utils/src/nested/example.test.ts',
    'packages/sts-contracts/src/example.test.ts',
    'packages/sts-contracts/src/nested/example.test.ts',
    'packages/uts-contracts/src/example.test.ts',
    'packages/uts-contracts/src/nested/example.test.ts',
  ];
  for (const sample of samples) {
    assert.equal(isPureUnitTestFile(sample), true, `${sample} is a stress-gated unit test`);
    assert.ok(
      paths.some(pattern => posix.matchesGlob(sample, pattern)),
      `${sample} is covered by pr-test-flake-gate paths`
    );
  }
  for (const pattern of patterns) {
    assert.ok(
      samples.some(sample => pattern.test(sample)),
      `sample path covers runner entry ${pattern.source}`
    );
  }
});
