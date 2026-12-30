import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildNativePlan } from './kwf-plan.mjs';
import {
  MAX_ANNOTATIONS,
  MAX_RESULT_BYTES,
  parseFailureAnnotations,
  resolveTaskCommand,
} from './kwf-task.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const taskScript = join(repoRoot, 'scripts/ci/kwf-task.mjs');

const TASK_FIXTURE_WORKSPACES = [
  ['apps/web', 'web', ['@kilocode/shared', '@kilocode/db']],
  ['apps/mobile', 'kilo-app', ['@kilocode/app-shared', '@kilocode/trpc']],
  ['apps/extension', 'kilo-extension', ['@kilocode/app-shared']],
  ['packages/shared', '@kilocode/shared', []],
  ['packages/db', '@kilocode/db', ['@kilocode/shared']],
  ['packages/app-shared', '@kilocode/app-shared', []],
  ['packages/worker-utils', '@kilocode/worker-utils', []],
  ['packages/trpc', '@kilocode/trpc', []],
  ['services/cloud-agent-next', 'cloud-agent-next', ['@kilocode/worker-utils']],
  ['services/container-usage-meter', 'container-usage-meter', ['@kilocode/worker-utils']],
  ['services/session-ingest', 'cloudflare-session-ingest', ['@kilocode/shared']],
  ['services/web-health-check', 'web-health-check', []],
  ['services/latency-ingest', 'cloudflare-latency-ingest', []],
  ['services/session-sync', 'cloudflare-session-sync', []],
  ['services/sts', 'cloudflare-sts', []],
  ['services/uts', 'cloudflare-uts', []],
  ['services/auto-routing', 'auto-routing', []],
];

function makeTaskFixture(root) {
  const dir = join(root, 'repo');
  mkdirSync(dir, { recursive: true });
  const write = (rel, body) => {
    const target = join(dir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
  };
  write('.gitignore', 'node_modules\n');
  write(
    'package.json',
    `${JSON.stringify({ name: 'kilocode-monorepo', private: true, scripts: {} }, null, 2)}\n`
  );
  write(
    'pnpm-workspace.yaml',
    `packages:\n${TASK_FIXTURE_WORKSPACES.map(([ws]) => `  - '${ws}'`).join('\n')}\n`
  );
  write('tsconfig.json', `${JSON.stringify({ files: [] })}\n`);
  for (const [wsDir, name, deps] of TASK_FIXTURE_WORKSPACES) {
    const manifest = {
      name,
      version: '0.0.0',
      scripts: { test: 'echo fixture-test' },
      ...(deps.length > 0
        ? { dependencies: Object.fromEntries(deps.map(dep => [dep, 'workspace:*'])) }
        : {}),
    };
    write(`${wsDir}/package.json`, `${JSON.stringify(manifest, null, 2)}\n`);
    write(`${wsDir}/src/index.ts`, `export const value = ${JSON.stringify(name)};\n`);
    write(`${wsDir}/src/index.test.ts`, `export const test = ${JSON.stringify(name)};\n`);
    write(`${wsDir}/tsconfig.json`, `${JSON.stringify({ files: [] })}\n`);
  }
  write('apps/web/src/main.ts', "export const main = 'main';\n");
  write('scripts/ci/kwf-plan.mjs', '// fixture planner\n');

  const git = args =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  git(['init', '--quiet', '-b', 'main']);
  git(['config', 'user.email', 'fixture@example.invalid']);
  git(['config', 'user.name', 'fixture']);
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'base']);
  const base = git(['rev-parse', 'HEAD']).trim();
  return { dir, base, git };
}

function resolvePlanTasks(plan) {
  assert.deepEqual(
    plan.tasks.map(task => task.input.kind).filter(kind => !kind),
    [],
    'every plan task has an input kind'
  );
  const resolved = new Map();
  for (const task of plan.tasks) {
    const command = resolveTaskCommand(task);
    assert.equal(command.taskKey, task.key);
    assert.equal(command.kind, task.input.kind);
    assert.equal(typeof command.supported, 'boolean');
    assert.ok(Array.isArray(command.steps), `task ${task.key} resolve steps`);
    for (const step of command.steps) {
      assert.equal(typeof step.command, 'string');
      assert.ok(step.command.length > 0);
      assert.ok(Array.isArray(step.args));
      assert.ok(step.args.every(arg => typeof arg === 'string'));
      assert.ok(!('shell' in step), 'steps never declare shell: true');
    }
    if (command.supported) {
      assert.ok(command.steps.length > 0, `supported task ${task.key} has commands`);
      assert.equal(command.unsupportedReason, null);
    } else {
      assert.equal(typeof command.unsupportedReason, 'string');
    }
    resolved.set(task.key, command);
  }
  return resolved;
}

let fixture;
let rootDir;

before(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'kwf-task-'));
  fixture = makeTaskFixture(rootDir);
});

after(() => {
  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
});

test('every emitted plan task input resolves through the fixed dispatcher allowlist', () => {
  const { dir, base, git } = fixture;

  // Full push plan: covers every planner-emitted task kind including build,
  // hosted/isolated obligations and catalog-main.
  writeFileSync(join(dir, 'scripts/ci/kwf-plan.mjs'), '// touched planner\n');
  const routerPath = join(dir, 'apps/web/src/routers/example.ts');
  mkdirSync(dirname(routerPath), { recursive: true });
  writeFileSync(routerPath, 'export const router = {};\n');
  git(['add', '-A']);
  git(['commit', '--quiet', '-m', 'full planner policy change']);
  const fullHead = git(['rev-parse', 'HEAD']).trim();
  const fullPlan = buildNativePlan(
    {
      version: 1,
      event: 'push',
      repo: 'Kilo-Org/cloud',
      testedSha: fullHead,
      baseSha: base,
      policySha: base,
      forceFull: true,
    },
    { cwd: dir, policyRoot: repoRoot }
  );
  const resolvedFull = resolvePlanTasks(fullPlan);
  const kinds = new Set([...resolvedFull.values()].map(command => command.kind));
  for (const kind of [
    'format-check',
    'repo-guards',
    'ci-wiring-shard',
    'typecheck-group',
    'lint-group',
    'web-test-shard',
    'test-scripts-shard',
    'test-scripts-db',
    'uts-postgres',
    'cloud-agent-row',
    'workspace-packed-bin',
    'mobile-typecheck',
    'mobile-lint',
    'mobile-test-shard',
    'mobile-i18n-leftover',
    'mobile-i18n-catalogs',
    'mobile-check-unused',
    'extension-verify',
    'extension-e2e-shard',
    'catalog-main',
  ]) {
    assert.ok(kinds.has(kind), `full plan emits ${kind}`);
  }
  const hosted = [...resolvedFull.values()].filter(command => !command.supported);
  assert.ok(hosted.length > 0, 'hosted/isolated obligations are explicit and unsupported');
  assert.ok(
    hosted.some(command => command.kind === 'extension-e2e-shard'),
    'extension e2e is unsupported on the native sandbox'
  );

  // Pull request catalog plan also emits catalog-pr and a related web shard.
  git(['reset', '--quiet', '--hard', base]);
  git(['clean', '--quiet', '-f']);
  mkdirSync(dirname(routerPath), { recursive: true });
  writeFileSync(routerPath, 'export const router = 2;\n');
  git(['add', '-A']);
  git(['commit', '--quiet', '-m', 'catalog PR']);
  const prHead = git(['rev-parse', 'HEAD']).trim();
  const prPlan = buildNativePlan(
    {
      version: 1,
      event: 'pull_request',
      repo: 'Kilo-Org/cloud',
      testedSha: prHead,
      baseSha: base,
      policySha: base,
      prNumber: 7,
    },
    { cwd: dir, policyRoot: repoRoot }
  );
  const resolvedPr = resolvePlanTasks(prPlan);
  const prKinds = new Set([...resolvedPr.values()].map(command => command.kind));
  assert.ok(prKinds.has('catalog-pr'));
  const catalogTask = prPlan.tasks.find(task => task.input.kind === 'catalog-pr');
  const catalogCommand = resolveTaskCommand(catalogTask);
  assert.equal(catalogCommand.supported, true);
  assert.ok(catalogCommand.steps.some(step => step.command === 'node'));
});

test('resolveTaskCommand rejects unknown kinds, shell strings and invalid shard indices', () => {
  const base = { version: 1, taskKey: 'k', suite: 'ci', profile: 'normal' };
  const rejects = (input, pattern, message) => {
    assert.throws(
      () => resolveTaskCommand({ ...base, input }),
      error => {
        assert.ok(error instanceof TypeError, `${message}: TypeError`);
        assert.match(error.message, pattern);
        return true;
      },
      message
    );
  };
  rejects({ kind: 'shell', command: 'rm -rf /' }, /unknown task kind/, 'unknown task kind');
  rejects({ kind: 'format-check', command: 'rm -rf /' }, /unexpected input field command/);
  rejects({ kind: 'typecheck-group', group: 'web; touch /tmp/x' }, /unknown typecheck group/);
  rejects({ kind: 'lint-group', group: 'trpc;id' }, /unknown lint group/);
  rejects({ kind: 'ci-wiring-shard', shard: '1; rm', total: 12 }, /positive integer/);
  rejects({ kind: 'ci-wiring-shard', shard: 13, total: 12 }, /out of range/);
  rejects({ kind: 'ci-wiring-shard', shard: 1, total: 11 }, /total must be 12/);
  rejects({ kind: 'mobile-test-shard', shard: 17, total: 16 }, /out of range/);
  rejects({ kind: 'mobile-test-shard', shard: 1, total: 15 }, /total must be 16/);
  rejects({ kind: 'extension-e2e-shard', shard: 5, total: 4 }, /out of range/);
  rejects({ kind: 'web-test-shard', mode: 'full', shard: 57, shardTotal: 56 }, /1\.\.56/);
  rejects(
    { kind: 'web-test-shard', mode: 'related', files: ['../etc/passwd'] },
    /safe relative path/
  );
  rejects({ kind: 'web-test-shard', mode: 'related', files: ['a;b'] }, /safe relative path/);
  rejects(
    {
      kind: 'workspace-packed-bin',
      bin: 1,
      members: [{ name: 'pkg', dir: '../escape' }],
    },
    /safe relative path/
  );
  rejects(
    {
      kind: 'workspace-packed-bin',
      bin: 1,
      members: [{ name: 'pkg', dir: 'packages/pkg', command: 'id' }],
    },
    /unexpected field command/
  );
  rejects(
    {
      kind: 'workspace-packed-bin',
      bin: 1,
      members: [{ name: 'pkg$(id)', dir: 'packages/pkg' }],
    },
    /name is invalid/
  );
  rejects(
    { kind: 'cloud-agent-row', row: 'unit-1; rm -rf /' },
    /invalid Cloud Agent row/
  );
  rejects(
    { kind: 'cloud-agent-row', row: 'unit-1', targetedFiles: ['scripts/evil.ts'] },
    /not a Cloud Agent test file/
  );
  rejects({ kind: 'uts-postgres', suite: 'evil' }, /unknown uts-postgres suite/);
  rejects({ kind: 'test-scripts-db', suite: 'evil' }, /unknown test-scripts-db suite/);
  rejects({ kind: 'catalog-pr', catalog: false, tooling: false }, /requires catalog or tooling/);
  rejects({ kind: 'catalog-pr', catalog: 'true', tooling: false }, /must be a boolean/);
  rejects({ kind: 'drizzle-check', env: { PATH: '/' } }, /unexpected input field env/);
  assert.throws(
    () =>
      resolveTaskCommand({
        ...base,
        profile: 'root',
        input: { kind: 'format-check' },
      }),
    /unknown profile/
  );
  assert.throws(
    () =>
      resolveTaskCommand({
        version: 2,
        taskKey: 'k',
        suite: 'ci',
        profile: 'fast',
        input: { kind: 'format-check' },
      }),
    /version must be 1/
  );
});

test('parseFailureAnnotations parses tsc and stack formats and drops unsafe paths', () => {
  const output = [
    'src/app.ts(12,5): error TS2322: Type string is not assignable to number',
    'src/other.ts:3:9: error: bad value',
    '    at Object.<anonymous> (/workspace/repo/src/jest.test.ts:7:2)',
    'FAIL src/failing.test.ts',
    '../escape.ts:1:1: error: must not surface',
    '/outside/path.ts:1:1: error: must not surface',
  ].join('\n');
  const annotations = parseFailureAnnotations(output, '/workspace/repo');
  assert.ok(annotations.length >= 4);
  assert.equal(annotations[0].path, 'src/app.ts');
  assert.equal(annotations[0].line, 12);
  assert.equal(annotations[0].column, 5);
  assert.match(annotations[0].message, /TS2322/);
  assert.equal(annotations[1].path, 'src/other.ts');
  assert.ok(annotations.some(annotation => annotation.path === 'src/jest.test.ts'));
  assert.ok(annotations.some(annotation => annotation.path === 'src/failing.test.ts'));
  assert.ok(annotations.every(annotation => !annotation.path.startsWith('..')));
  assert.ok(annotations.every(annotation => !annotation.path.startsWith('/')));
  assert.ok(annotations.length <= MAX_ANNOTATIONS);
});

test('kwf-task CLI executes a fast task and writes a bounded result', () => {
  const workDir = join(rootDir, 'format-ok');
  mkdirSync(workDir, { recursive: true });
  writeFileSync(
    join(workDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'format-fixture',
        private: true,
        scripts: { 'format:check': 'node ok.js' },
      },
      null,
      2
    )}\n`
  );
  writeFileSync(join(workDir, 'ok.js'), "console.log('formatted ok');\n");
  const resultPath = join(workDir, 'result.json');
  const task = {
    version: 1,
    taskKey: 'ci/dedicated/format-check',
    suite: 'ci',
    profile: 'fast',
    input: { kind: 'format-check' },
  };
  const run = spawnSync(process.execPath, [taskScript, '--result-out', resultPath], {
    cwd: workDir,
    encoding: 'utf8',
    input: JSON.stringify(task),
  });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(existsSync(resultPath), 'result file was written');
  const result = JSON.parse(readFileSync(resultPath, 'utf8'));
  assert.equal(result.version, 1);
  assert.equal(result.taskKey, task.taskKey);
  assert.equal(result.status, 'success');
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.annotations, []);
  assert.ok(Number.isInteger(result.durationMs) && result.durationMs >= 0);
  assert.ok(Buffer.byteLength(readFileSync(resultPath)) <= MAX_RESULT_BYTES);
});

test('kwf-task CLI bounds annotations and output for a failing task', () => {
  const workDir = join(rootDir, 'format-fail');
  mkdirSync(workDir, { recursive: true });
  writeFileSync(
    join(workDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'format-fail-fixture',
        private: true,
        scripts: { 'format:check': 'node fail.js' },
      },
      null,
      2
    )}\n`
  );
  writeFileSync(
    join(workDir, 'fail.js'),
    [
      "for (let i = 0; i < 120; i++) {",
      "  console.error(`src/file${i}.ts(2,3): error TS9999: bad thing ${i}`);",
      '}',
      "console.error('x'.repeat(120 * 1024));",
      'process.exitCode = 1;',
      '',
    ].join('\n')
  );
  const resultPath = join(workDir, 'result.json');
  const task = {
    version: 1,
    taskKey: 'ci/dedicated/format-check',
    suite: 'ci',
    profile: 'normal',
    input: { kind: 'format-check' },
  };
  const run = spawnSync(process.execPath, [taskScript, '--result-out', resultPath], {
    cwd: workDir,
    encoding: 'utf8',
    input: JSON.stringify(task),
  });
  assert.equal(run.status, 1);
  const raw = readFileSync(resultPath, 'utf8');
  assert.ok(Buffer.byteLength(raw) <= MAX_RESULT_BYTES, 'result stays at or below 64 KiB');
  const result = JSON.parse(raw);
  assert.equal(result.status, 'failure');
  assert.equal(result.exitCode, 1);
  assert.ok(result.annotations.length > 0);
  assert.ok(result.annotations.length <= MAX_ANNOTATIONS);
  assert.equal(result.annotations[0].path, 'src/file0.ts');
  assert.equal(result.annotations[0].line, 2);
  assert.match(result.annotations[0].message, /TS9999/);
  assert.ok(typeof result.summary === 'string' && result.summary.length > 0);
  assert.ok(result.summary.length <= 2048);
});

test('kwf-task CLI reports unsupported capabilities as non-green without spawning', () => {
  const workDir = join(rootDir, 'unsupported');
  mkdirSync(workDir, { recursive: true });
  const resultPath = join(workDir, 'result.json');
  const task = {
    version: 1,
    taskKey: 'extension-ci/extension/e2e-chrome-1/4',
    suite: 'extension-ci',
    profile: 'hosted',
    input: { kind: 'extension-e2e-shard', shard: 1, total: 4 },
  };
  const run = spawnSync(process.execPath, [taskScript, '--result-out', resultPath], {
    cwd: workDir,
    encoding: 'utf8',
    input: JSON.stringify(task),
  });
  assert.equal(run.status, 1);
  const result = JSON.parse(readFileSync(resultPath, 'utf8'));
  assert.equal(result.status, 'unsupported');
  assert.equal(result.exitCode, null);
  assert.deepEqual(result.annotations, []);
  assert.match(result.summary, /hosted|Chromium/i);
});

test('kwf-task CLI rejects invalid stdin envelopes', () => {
  const run = spawnSync(process.execPath, [taskScript], {
    cwd: rootDir,
    encoding: 'utf8',
    input: JSON.stringify({ version: 2, taskKey: 'k', suite: 'ci', profile: 'fast', input: {} }),
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /version must be 1/);
});
