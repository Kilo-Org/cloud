import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

import { isLiveProcess } from './process-liveness.mjs';
import { buildNativePlan } from './kwf-plan.mjs';
import { MAX_RELATED_WEB_FILES } from './match-path-filters.mjs';
import {
  procsForCpus,
  runOxlintParallel,
  splitFilesRoundRobin,
  threadsForCpus,
} from './kwf-oxlint-parallel.mjs';
import {
  MAX_ANNOTATIONS,
  MAX_RESULT_BYTES,
  TRANSFORM_CACHE_FAMILIES,
  computeDistCacheKey,
  computeTtscPluginKey,
  computeTtscPluginKeys,
  executeTask,
  parseFailureAnnotations,
  resolveTaskCommand,
  sessionMemberPids,
  transformCacheInstallArgs,
  transformCacheInstallPlan,
  tryRestorePrewarmedDist,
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
  ['services/kilo-mcp', 'kilo-mcp', []],
  ['services/auto-routing', 'auto-routing', []],
  ['services/auto-routing-benchmark', 'auto-routing-benchmark', []],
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
    assert.match(
      task.key,
      /^[a-zA-Z0-9._:/-]{1,256}$/,
      `task key ${task.key} fits the wire contract`
    );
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
let savedPath;
let savedSeedEnv;
let fakePnpmBinDir;

const FAKE_PNPM_SOURCE = `#!${process.execPath}
const { readFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === 'install') process.exit(0);
const runIndex = args.indexOf('run');
if (runIndex !== -1) {
  const scriptName = args[runIndex + 1];
  let manifest;
  try {
    manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  } catch {
    process.exit(1);
  }
  const script = manifest.scripts?.[scriptName];
  if (!script) process.exit(1);
  const result = spawnSync(script, {
    shell: true,
    stdio: 'inherit',
    env: { ...process.env, FAKE_PNPM_ARGS: JSON.stringify(args) },
  });
  process.exit(result.status ?? 1);
}
process.exit(0);
`;

function writeExecutable(path, body) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function writeValidSeed(dir) {
  const storeDir = join(dir, 'store');
  const versionDir = join(storeDir, 'v11');
  mkdirSync(join(versionDir, 'files'), { recursive: true });
  writeFileSync(join(versionDir, 'index.db'), '');
  const manifestPath = join(dir, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify({ available: true, storeVersion: 'v11' }));
  return { manifestPath, storeDir, versionDir };
}

function writePluginCacheFixtureFiles(workDir) {
  const write = (rel, body) => {
    const target = join(workDir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
  };
  write('.github/actions/ttsc-plugin-cache/action.yml', 'name: fixture\n');
  write('scripts/ttsc-plugin-key.mjs', '// fixture\n');
  write('scripts/build-key-inputs.mjs', '// fixture\n');
  write('pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n");
  write(
    'pnpm-lock.yaml',
    [
      "lockfileVersion: '9.0'",
      'importers:',
      '  packages/harness-sdk:',
      '    dependencies:',
      '      ttsc: 1.0.0',
      '      typia: 1.0.0',
      "      '@ttsc/unplugin': 1.0.0",
      '      typescript: 1.0.0',
      'snapshots:',
      '  ttsc@1.0.0: {}',
      '  typia@1.0.0: {}',
      "  '@ttsc/unplugin@1.0.0': {}",
      '  typescript@1.0.0: {}',
      'packages:',
      '  ttsc@1.0.0: {}',
      '  typia@1.0.0: {}',
      "  '@ttsc/unplugin@1.0.0': {}",
      '  typescript@1.0.0: {}',
      '',
    ].join('\n')
  );
}

function makePluginCacheWorkDir(name, body) {
  const workDir = join(rootDir, name);
  mkdirSync(workDir, { recursive: true });
  writePluginCacheFixtureFiles(workDir);
  writeFileSync(
    join(workDir, 'package.json'),
    `${JSON.stringify(
      {
        name: `${name}-fixture`,
        private: true,
        scripts: { 'format:check': 'node plugins.js' },
      },
      null,
      2
    )}\n`
  );
  writeFileSync(join(workDir, 'plugins.js'), body);
  return workDir;
}

function withPluginCacheEnv(cacheDir, callback) {
  const previous = process.env.KWF_TTSC_PLUGIN_CACHE_DIR;
  process.env.KWF_TTSC_PLUGIN_CACHE_DIR = cacheDir;
  const restore = () => {
    if (previous === undefined) delete process.env.KWF_TTSC_PLUGIN_CACHE_DIR;
    else process.env.KWF_TTSC_PLUGIN_CACHE_DIR = previous;
  };
  try {
    const result = callback();
    if (result && typeof result.then === 'function') return result.finally(restore);
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}
function withSeedEnv(manifestPath, storeDir, callback) {
  const previousManifest = process.env.KWF_SEED_MANIFEST_PATH;
  const previousStore = process.env.KWF_SEED_STORE_DIR;
  process.env.KWF_SEED_MANIFEST_PATH = manifestPath;
  process.env.KWF_SEED_STORE_DIR = storeDir;
  const restore = () => {
    if (previousManifest === undefined) delete process.env.KWF_SEED_MANIFEST_PATH;
    else process.env.KWF_SEED_MANIFEST_PATH = previousManifest;
    if (previousStore === undefined) delete process.env.KWF_SEED_STORE_DIR;
    else process.env.KWF_SEED_STORE_DIR = previousStore;
  };
  try {
    const result = callback();
    if (result && typeof result.then === 'function') return result.finally(restore);
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

before(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'kwf-task-'));
  fixture = makeTaskFixture(rootDir);
  fakePnpmBinDir = join(rootDir, 'fake-pnpm-bin');
  writeExecutable(join(fakePnpmBinDir, 'pnpm'), FAKE_PNPM_SOURCE);
  savedPath = process.env.PATH;
  process.env.PATH = `${fakePnpmBinDir}:${savedPath ?? ''}`;
  savedSeedEnv = {
    manifest: process.env.KWF_SEED_MANIFEST_PATH,
    store: process.env.KWF_SEED_STORE_DIR,
  };
  process.env.KWF_SEED_MANIFEST_PATH = join(rootDir, 'absent-seed', 'manifest.json');
  process.env.KWF_SEED_STORE_DIR = join(rootDir, 'absent-seed', 'store');
});

after(() => {
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  if (savedSeedEnv.manifest === undefined) delete process.env.KWF_SEED_MANIFEST_PATH;
  else process.env.KWF_SEED_MANIFEST_PATH = savedSeedEnv.manifest;
  if (savedSeedEnv.store === undefined) delete process.env.KWF_SEED_STORE_DIR;
  else process.env.KWF_SEED_STORE_DIR = savedSeedEnv.store;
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
    'extension-build-firefox',
    'extension-e2e-shard',
  ]) {
    assert.ok(kinds.has(kind), `full plan emits ${kind}`);
  }
  assert.ok(!kinds.has('catalog-main'), 'catalog-main is delegated to GHA kilo-mcp-catalog.yml');
  const hosted = [...resolvedFull.values()].filter(command => !command.supported);
  assert.ok(hosted.length > 0, 'hosted/isolated obligations are explicit and unsupported');
  assert.ok(
    hosted.some(command => command.kind === 'extension-e2e-shard'),
    'extension e2e is unsupported on the native sandbox'
  );
  const pythonTask = fullPlan.tasks.find(task =>
    task.input.members?.some(
      member => member.name === 'auto-routing-benchmark' && member.suite === 'python'
    )
  );
  assert.ok(pythonTask, 'full plan includes the auto-routing-benchmark python suite');
  assert.equal(pythonTask.profile, 'normal');
  assert.equal(resolvedFull.get(pythonTask.key).supported, true);
  const mcpTask = fullPlan.tasks.find(task =>
    task.input.members?.some(member => member.name === 'kilo-mcp')
  );
  assert.ok(mcpTask, 'full plan includes the kilo-mcp workspace');
  assert.equal(mcpTask.profile, 'normal');
  assert.equal(resolvedFull.get(mcpTask.key).supported, true);
  const utsRepoTasks = fullPlan.tasks.filter(task =>
    task.input.members?.some(
      member => member.name === 'cloudflare-uts' && member.suite?.startsWith('repo-script-')
    )
  );
  assert.equal(utsRepoTasks.length, 8, 'full plan includes all cloudflare-uts repo-script shards');
  for (let shard = 1; shard <= 8; shard++) {
    const suite = `repo-script-${shard}`;
    const task = utsRepoTasks.find(entry =>
      entry.input.members.some(member => member.name === 'cloudflare-uts' && member.suite === suite)
    );
    assert.ok(task, `full plan includes the cloudflare-uts ${suite} shard`);
    assert.equal(task.profile, 'normal');
    assert.equal(resolvedFull.get(task.key).supported, true);
  }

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

  // Merge-group extension change emits both kilo-extension special suites.
  git(['reset', '--quiet', '--hard', base]);
  git(['clean', '--quiet', '-f']);
  writeFileSync(join(dir, 'apps/extension/src/index.ts'), 'export const ext = 2;\n');
  git(['add', '-A']);
  git(['commit', '--quiet', '-m', 'extension change']);
  const extHead = git(['rev-parse', 'HEAD']).trim();
  const extPlan = buildNativePlan(
    {
      version: 1,
      event: 'merge_group',
      repo: 'Kilo-Org/cloud',
      testedSha: extHead,
      baseSha: base,
      policySha: base,
      mergeGroupBaseSha: base,
    },
    { cwd: dir, policyRoot: repoRoot }
  );
  const resolvedExt = resolvePlanTasks(extPlan);
  const extensionMembers = extPlan.tasks.flatMap(task => task.input.members ?? []);
  assert.ok(
    extensionMembers.some(member => member.name === 'kilo-extension' && member.suite === 'shard-1')
  );
  assert.ok(
    extensionMembers.some(member => member.name === 'kilo-extension' && member.suite === 'shard-2')
  );
  for (const task of extPlan.tasks.filter(entry =>
    entry.input.members?.some(member => member.name === 'kilo-extension')
  )) {
    assert.equal(task.profile, 'normal');
    assert.equal(resolvedExt.get(task.key).supported, true);
  }
  const extensionShard = resolveTaskCommand(
    {
      version: 1,
      taskKey: 'ci/workspace-tests/kilo-extension--shard-1',
      suite: 'ci',
      profile: 'normal',
      input: {
        kind: 'workspace-packed-bin',
        bin: null,
        members: [{ name: 'kilo-extension', dir: 'apps/extension', suite: 'shard-1' }],
      },
    },
    { cwd: '/workspace/repo', runnerTemp: '/tmp' }
  );
  assert.equal(extensionShard.supported, true);
  assert.equal(extensionShard.steps[0].command, 'pnpm');
  assert.deepEqual(extensionShard.steps[0].args.slice(0, 2), ['install', '--frozen-lockfile']);
  assert.deepEqual(extensionShard.steps[1], {
    command: 'pnpm',
    args: ['--filter', 'kilo-extension', 'exec', 'vitest', 'run', '--shard=1/2'],
    env: { VITEST_MAX_WORKERS: '4', BLACKSMITH_TEST_SELECTION: '0' },
  });
});

test('workspace-packed-bin preserves the extra workflow steps for standalone workspaces', () => {
  const resolveMembers = members =>
    resolveTaskCommand({
      version: 1,
      taskKey: 'ci/workspace-tests/extra-steps',
      suite: 'ci',
      profile: 'normal',
      input: { kind: 'workspace-packed-bin', bin: null, members },
    });
  const stepsAfterInstall = command => command.steps.slice(1);
  const workerEnv = { VITEST_MAX_WORKERS: '4', BLACKSMITH_TEST_SELECTION: '0' };
  assert.deepEqual(
    stepsAfterInstall(resolveMembers([{ name: 'kilo-mcp', dir: 'services/kilo-mcp' }])),
    [
      { command: 'pnpm', args: ['--filter', 'kilo-mcp', 'test'], env: workerEnv },
      { command: 'pnpm', args: ['--filter', 'kilo-mcp', 'conformance'], env: workerEnv },
    ]
  );
  assert.deepEqual(
    stepsAfterInstall(
      resolveMembers([{ name: '@kilocode/github-egress', dir: 'services/github-egress' }])
    ),
    [
      { command: 'pnpm', args: ['--filter', '@kilocode/github-egress', 'test'], env: workerEnv },
      {
        command: 'pnpm',
        args: ['--filter', '@kilocode/github-egress', 'test:aws-templates'],
        env: workerEnv,
      },
    ]
  );
  assert.deepEqual(
    stepsAfterInstall(
      resolveMembers([
        {
          name: 'cloudflare-session-ingest',
          dir: 'services/session-ingest',
          heartbeatResponsible: true,
        },
      ])
    ),
    [
      {
        command: 'pnpm',
        args: ['--filter', 'cloudflare-session-ingest', 'test'],
        env: workerEnv,
      },
      {
        command: 'pnpm',
        args: [
          '--filter',
          'cloudflare-session-ingest',
          'run',
          'test:integration',
          'test/integration/user-connection-attachment.test.ts',
        ],
        env: workerEnv,
      },
    ]
  );
  for (const member of [
    {
      name: 'cloudflare-session-ingest',
      dir: 'services/session-ingest',
      heartbeatResponsible: false,
    },
    { name: 'cloudflare-session-ingest', dir: 'services/session-ingest' },
  ]) {
    assert.deepEqual(stepsAfterInstall(resolveMembers([member])), [
      {
        command: 'pnpm',
        args: ['--filter', 'cloudflare-session-ingest', 'test'],
        env: workerEnv,
      },
    ]);
  }
  assert.throws(
    () =>
      resolveMembers([
        {
          name: 'cloudflare-session-ingest',
          dir: 'services/session-ingest',
          heartbeatResponsible: 'yes',
        },
      ]),
    /heartbeatResponsible must be a boolean/
  );
});

test('related mobile-test-shard runs vitest related with assert:all on shard 1', () => {
  const guardFiles = [
    'apps/mobile/scripts/babel-plugin-lucide-icons.test.ts',
    'apps/mobile/src/lib/case-guard.test.ts',
    'apps/mobile/src/lib/form-sheet-contract.test.ts',
    'apps/mobile/src/lib/vitest-project-coverage.test.ts',
  ];
  const makeTask = shard => ({
    version: 1,
    taskKey: `kilo-app-ci/mobile/mobile-test-related-${shard}/4`,
    suite: 'kilo-app-ci',
    profile: 'normal',
    input: {
      kind: 'mobile-test-shard',
      mode: 'related',
      files: [
        'apps/mobile/src/components/agents/session-list.test.tsx',
        'apps/mobile/src/components/agents/session-list.tsx',
      ],
      guardFiles,
      shard,
      total: 4,
    },
  });
  const options = { cwd: '/workspace/repo', runnerTemp: '/tmp' };
  const savedVitestWorkers = process.env.VITEST_MAX_WORKERS;
  let first;
  let second;
  try {
    delete process.env.VITEST_MAX_WORKERS;
    first = resolveTaskCommand(makeTask(1), options);
    second = resolveTaskCommand(makeTask(2), options);
  } finally {
    if (savedVitestWorkers === undefined) delete process.env.VITEST_MAX_WORKERS;
    else process.env.VITEST_MAX_WORKERS = savedVitestWorkers;
  }
  assert.equal(first.supported, true);
  assert.ok(
    first.steps.some(
      step => step.command === 'pnpm' && step.args.join(' ') === '--filter kilo-app run assert:all'
    ),
    'shard 1 runs assert:all'
  );
  assert.deepEqual(first.steps.at(-1).args, [
    'scripts/ci/run-with-flake-telemetry.mjs',
    '--runner',
    'vitest',
    '--root',
    'apps/mobile',
    '--',
    'pnpm',
    '--filter',
    'kilo-app',
    'exec',
    'vitest',
    'related',
    '/workspace/repo/apps/mobile/src/components/agents/session-list.test.tsx',
    '/workspace/repo/apps/mobile/src/components/agents/session-list.tsx',
    ...guardFiles.map(file => `/workspace/repo/${file}`),
    '--passWithNoTests',
    '--shard=1/4',
  ]);
  assert.equal(first.steps.at(-1).env.BLACKSMITH_TEST_SELECTION, '0');
  assert.equal(first.steps.at(-1).env.VITEST_MAX_WORKERS, '4');
  assert.equal(second.supported, true);
  assert.ok(
    !second.steps.some(step => step.args.includes('assert:all')),
    'shards other than 1 skip assert:all'
  );
  assert.ok(second.steps.at(-1).args.includes('--shard=2/4'));
});

test('related mobile-test-shard fails closed when fallback guard discovery cannot run', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'kwf-task-guard-discovery-'));
  try {
    assert.throws(
      () =>
        resolveTaskCommand(
          {
            version: 1,
            taskKey: 'kilo-app-ci/mobile/mobile-test-related-1/4',
            suite: 'kilo-app-ci',
            profile: 'normal',
            input: {
              kind: 'mobile-test-shard',
              mode: 'related',
              files: ['apps/mobile/src/components/agents/session-list.tsx'],
              shard: 1,
              total: 4,
            },
          },
          { cwd: workDir, runnerTemp: '/tmp' }
        ),
      /guard discovery failed/
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('resolveTaskCommand rejects unknown kinds, shell strings and invalid shard indices', () => {
  const base = { version: 1, taskKey: 'k', suite: 'ci', profile: 'normal' };
  const affected = {
    base: 'a'.repeat(40),
    base_valid: true,
    full: false,
    reasons: [],
    full_checks: [],
    dirs: ['apps/web'],
    deploy_dirs: ['apps/web'],
    packages: ['web'],
    test_only_dirs: [],
    test_only_packages: [],
    test_only_files: [],
    own_test_only_dirs: [],
    config_test_dirs: [],
  };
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
  rejects(
    { kind: 'typecheck-group', group: 'web; touch /tmp/x', affected },
    /unknown typecheck group/
  );
  rejects({ kind: 'lint-group', group: 'trpc;id', affected }, /unknown lint group/);
  rejects(
    { kind: 'typecheck-group', group: 'web' },
    /affected must be an object/,
    'missing affected selection'
  );
  rejects(
    { kind: 'typecheck-group', group: 'web', affected: { ...affected, extra: [] } },
    /unexpected field extra/
  );
  rejects({ kind: 'ci-wiring-shard', shard: '1; rm', total: 12 }, /positive integer/);
  rejects({ kind: 'ci-wiring-shard', shard: 13, total: 12 }, /out of range/);
  rejects({ kind: 'ci-wiring-shard', shard: 1, total: 11 }, /total must be 12/);
  rejects({ kind: 'mobile-test-shard', shard: 25, total: 24 }, /out of range/);
  rejects({ kind: 'mobile-test-shard', shard: 1, total: 23 }, /total must be 24/);
  rejects(
    { kind: 'mobile-test-shard', mode: 'related', files: ['../etc/passwd'], shard: 1, total: 4 },
    /safe relative path/
  );
  rejects(
    {
      kind: 'mobile-test-shard',
      mode: 'related',
      files: ['packages/trpc/src/index.ts'],
      shard: 1,
      total: 4,
    },
    /under apps\/mobile\/src\//
  );
  rejects(
    {
      kind: 'mobile-test-shard',
      mode: 'related',
      files: ['apps/mobile/src/components/a.tsx'],
      shard: 1,
      total: 24,
    },
    /total must be 4/
  );
  rejects(
    { kind: 'mobile-test-shard', mode: 'related', files: [], shard: 1, total: 4 },
    /needs 1\.\.20 files/
  );
  rejects(
    {
      kind: 'mobile-test-shard',
      mode: 'related',
      files: Array.from({ length: 21 }, (_, index) => `apps/mobile/src/file-${index}.ts`),
      shard: 1,
      total: 4,
    },
    /needs 1\.\.20 files/
  );
  rejects(
    {
      kind: 'mobile-test-shard',
      mode: 'full',
      files: ['apps/mobile/src/components/a.tsx'],
      shard: 1,
      total: 24,
    },
    /must not carry files/
  );
  rejects(
    {
      kind: 'mobile-test-shard',
      mode: 'full',
      guardFiles: ['apps/mobile/src/lib/case-guard.test.ts'],
      shard: 1,
      total: 24,
    },
    /must not carry guardFiles/
  );
  rejects(
    {
      kind: 'mobile-test-shard',
      mode: 'related',
      files: ['apps/mobile/src/components/a.tsx'],
      guardFiles: ['../etc/passwd'],
      shard: 1,
      total: 4,
    },
    /safe relative path/
  );
  rejects(
    {
      kind: 'mobile-test-shard',
      mode: 'related',
      files: ['apps/mobile/src/components/a.tsx'],
      guardFiles: ['apps/mobile/package.json'],
      shard: 1,
      total: 4,
    },
    /must be mobile test files/
  );
  rejects({ kind: 'extension-e2e-shard', shard: 5, total: 4 }, /out of range/);
  rejects({ kind: 'web-test-shard', mode: 'full', shard: 97, shardTotal: 96 }, /1\.\.96/);
  rejects(
    { kind: 'web-test-shard', mode: 'related', files: ['../etc/passwd'] },
    /safe relative path/
  );
  rejects({ kind: 'web-test-shard', mode: 'related', files: ['a;b'] }, /safe relative path/);
  assert.doesNotThrow(() =>
    resolveTaskCommand({
      ...base,
      input: {
        kind: 'web-test-shard',
        mode: 'related',
        files: Array.from(
          { length: MAX_RELATED_WEB_FILES },
          (_, index) => `apps/web/src/file-${index}.ts`
        ),
      },
    })
  );
  rejects(
    {
      kind: 'web-test-shard',
      mode: 'related',
      files: Array.from(
        { length: MAX_RELATED_WEB_FILES + 1 },
        (_, index) => `apps/web/src/file-${index}.ts`
      ),
    },
    new RegExp(`1\\.\\.${MAX_RELATED_WEB_FILES} files`)
  );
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
  for (const badName of ['../etc', '/abs/pkg', '--flag']) {
    rejects(
      {
        kind: 'workspace-packed-bin',
        bin: 1,
        members: [{ name: badName, dir: 'packages/pkg' }],
      },
      /name is invalid/,
      `unsafe member name ${badName}`
    );
  }
  rejects({ kind: 'cloud-agent-row', row: 'unit-1; rm -rf /' }, /invalid Cloud Agent row/);
  rejects(
    { kind: 'cloud-agent-row', row: 'unit-1', targetedFiles: ['scripts/evil.ts'] },
    /not a Cloud Agent test file/
  );
  rejects({ kind: 'uts-postgres', suite: 'evil' }, /unknown uts-postgres suite/);
  rejects(
    {
      kind: 'workspace-packed-bin',
      bin: 1,
      members: [{ name: 'pkg', dir: 'packages/pkg', lane: 2 }],
    },
    /lane must be 0 or 1/
  );
  rejects(
    {
      kind: 'workspace-packed-bin',
      bin: 1,
      members: [
        { name: 'pkg', dir: 'packages/pkg', lane: 0 },
        { name: 'pkg', dir: 'packages/pkg', lane: 1 },
      ],
    },
    /appears in multiple lanes/
  );
  rejects(
    {
      kind: 'workspace-packed-bin',
      bin: 1,
      members: [
        { name: 'pkg', dir: 'packages/pkg', lane: 0 },
        { name: 'other', dir: 'packages/pkg', lane: 1 },
      ],
    },
    /appears in multiple lanes/
  );
  rejects({ kind: 'test-scripts-db', suite: 'evil' }, /unknown test-scripts-db suite/);
  rejects({ kind: 'catalog-pr', catalog: false, tooling: false }, /requires catalog or tooling/);
  rejects({ kind: 'catalog-pr', catalog: 'true', tooling: false }, /must be a boolean/);
  rejects({ kind: 'drizzle-check', env: { PATH: '/' } }, /unexpected input field env/);
  assert.throws(
    () =>
      resolveTaskCommand({
        ...base,
        taskKey: 'bad#key',
        input: { kind: 'format-check' },
      }),
    /taskKey must match/
  );
  assert.throws(
    () =>
      resolveTaskCommand({
        ...base,
        taskKey: 'x'.repeat(257),
        input: { kind: 'format-check' },
      }),
    /taskKey must match/
  );
  assert.throws(
    () =>
      resolveTaskCommand({
        ...base,
        input: { kind: 'typecheck-group', group: 'web', affected: { ...affected, full: 'yes' } },
      }),
    /affected\.full must be a boolean/
  );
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
    '    at async /workspace/repo/apps/web/src/async.test.ts:12:3',
    'FAIL src/failing.test.ts',
    '../escape.ts:1:1: error: must not surface',
    '/outside/path.ts:1:1: error: must not surface',
  ].join('\n');
  const annotations = parseFailureAnnotations(output, '/workspace/repo');
  assert.ok(annotations.length >= 5);
  assert.equal(annotations[0].path, 'src/app.ts');
  assert.equal(annotations[0].line, 12);
  assert.equal(annotations[0].column, 5);
  assert.match(annotations[0].message, /TS2322/);
  assert.equal(annotations[1].path, 'src/other.ts');
  assert.ok(annotations.some(annotation => annotation.path === 'src/jest.test.ts'));
  assert.ok(annotations.some(annotation => annotation.path === 'apps/web/src/async.test.ts'));
  assert.ok(annotations.some(annotation => annotation.path === 'src/failing.test.ts'));
  assert.ok(annotations.every(annotation => !annotation.path.startsWith('..')));
  assert.ok(annotations.every(annotation => !annotation.path.startsWith('/')));
  assert.ok(annotations.length <= MAX_ANNOTATIONS);
});

function writeFakeMobileOxlint(workDir, options = {}) {
  const {
    files = [],
    failDiscovery = false,
    failDiscoveryAfterFiles = false,
    emptyDiscovery = false,
    failFile = null,
    killFile = null,
    barrier = 0,
  } = options;
  const binPath = join(workDir, 'node_modules', '.bin', 'oxlint');
  const logPath = join(workDir, 'oxlint-log.jsonl');
  const markerDir = join(workDir, 'oxlint-markers');
  mkdirSync(markerDir, { recursive: true });
  const source = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const files = ${JSON.stringify(files)};
const failFile = ${JSON.stringify(failFile)};
const killFile = ${JSON.stringify(killFile)};
const logPath = ${JSON.stringify(logPath)};
const markerDir = ${JSON.stringify(markerDir)};
const barrier = ${JSON.stringify(barrier)};
const record = entry => fs.appendFileSync(logPath, JSON.stringify(entry) + '\\n');
if (args.includes('--debug=files')) {
  record({ kind: 'discovery', args });
  if (${JSON.stringify(failDiscovery)}) {
    process.stderr.write('discovery exploded\\n');
    process.exit(1);
  }
  if (!${JSON.stringify(emptyDiscovery)}) {
    for (const file of files) process.stdout.write(file + '\\n');
  }
  if (${JSON.stringify(failDiscoveryAfterFiles)}) {
    process.stderr.write('discovery failed after listing\\n');
    process.exit(1);
  }
  process.exit(0);
}
let config = null;
let threads = null;
const lintFiles = [];
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === '--config') {
    config = args[index + 1] ?? null;
    index += 1;
  } else if (arg.startsWith('--threads=')) {
    threads = Number(arg.slice('--threads='.length));
  } else {
    lintFiles.push(arg);
  }
}
fs.writeFileSync(path.join(markerDir, 'chunk-' + process.pid), '1');
const deadline = Date.now() + 5000;
let concurrent = barrier === 0;
while (!concurrent && Date.now() < deadline) {
  const started = fs.readdirSync(markerDir).filter(name => name.startsWith('chunk-')).length;
  if (started >= barrier) {
    concurrent = true;
    break;
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
}
record({ kind: 'chunk', config, threads, files: lintFiles, concurrent, pid: process.pid });
if (killFile !== null && lintFiles.includes(killFile)) {
  process.kill(process.pid, 'SIGKILL');
}
const failed = failFile !== null && lintFiles.includes(failFile);
const target = lintFiles[0];
if (target) {
  if (failed) {
    process.stdout.write("  x eslint(no-undef): 'boom' is not defined\\n");
    process.stdout.write("   ,-[" + failFile + ":3:4]\\n");
  } else {
    process.stdout.write("  ! eslint(no-unused-vars): 'unused' is declared but never used.\\n");
    process.stdout.write("   ,-[" + target + ":1:2]\\n");
  }
}
process.stdout.write('chunk ' + process.pid + ' files=' + lintFiles.length + '\\n');
process.exit(failed ? 1 : 0);
`;
  writeExecutable(binPath, source);
  return {
    readLog: () =>
      existsSync(logPath)
        ? readFileSync(logPath, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map(line => JSON.parse(line))
        : [],
  };
}

test('parseFailureAnnotations parses oxlint default diagnostics', () => {
  const output = [
    "  x eslint(no-undef): 'boom' is not defined",
    '   ,-[apps/mobile/src/fail.ts:3:4]',
    "  ! eslint(no-unused-vars): 'unused' is declared but never used.",
    '   ,-[apps/mobile/src/warn.ts:1:2]',
    '  x Unexpected token',
    '   ,-[apps/mobile/src/syntax.ts:5:1]',
    '../escape.ts:1:1: error: must not surface',
  ].join('\n');
  const annotations = parseFailureAnnotations(output, '/workspace/repo');
  assert.deepEqual(
    annotations.map(annotation => ({
      path: annotation.path,
      line: annotation.line,
      column: annotation.column,
      level: annotation.level,
    })),
    [
      { path: 'apps/mobile/src/fail.ts', line: 3, column: 4, level: 'error' },
      { path: 'apps/mobile/src/warn.ts', line: 1, column: 2, level: 'warning' },
      { path: 'apps/mobile/src/syntax.ts', line: 5, column: 1, level: 'error' },
    ]
  );
  assert.match(annotations[0].message, /no-undef/);
  assert.match(annotations[2].message, /Unexpected token/);
});

test('parseFailureAnnotations parses CI=true Unicode oxlint diagnostics', () => {
  const output = [
    "  \u001b[38;2;225;80;80;1m×\u001b[0m eslint(no-unused-vars): Variable 'unused' is declared but never used.",
    '   ╭─[\u001b[38;2;92;157;255;1mapps/mobile/src/foo.ts\u001b[0m:12:5]',
    "  ⚠ eslint(no-unused-vars): Variable 'unused' is declared but never used.",
    '   ╭─[apps/mobile/src/warn.ts:3:9]',
    '  × Unexpected token',
    '   ╭─[apps/mobile/src/syntax.ts:5:1]',
  ].join('\n');
  const annotations = parseFailureAnnotations(output, '/workspace/repo');
  assert.deepEqual(
    annotations.map(annotation => ({
      path: annotation.path,
      line: annotation.line,
      column: annotation.column,
      level: annotation.level,
    })),
    [
      { path: 'apps/mobile/src/foo.ts', line: 12, column: 5, level: 'error' },
      { path: 'apps/mobile/src/warn.ts', line: 3, column: 9, level: 'warning' },
      { path: 'apps/mobile/src/syntax.ts', line: 5, column: 1, level: 'error' },
    ]
  );
  assert.match(annotations[0].message, /no-unused-vars/);
  assert.match(annotations[2].message, /Unexpected token/);
});

test('oxlint parallel split mirrors workflow round-robin and thread rules', () => {
  assert.equal(procsForCpus(8), 4);
  assert.equal(procsForCpus(16), 4);
  assert.equal(procsForCpus(7), 2);
  assert.equal(procsForCpus(2), 2);
  assert.equal(threadsForCpus(8, 4), 2);
  assert.equal(threadsForCpus(16, 4), 4);
  assert.equal(threadsForCpus(2, 4), 1);
  assert.deepEqual(splitFilesRoundRobin(['a', 'b', 'c', 'd', 'e'], 2), [
    ['b', 'd'],
    ['a', 'c', 'e'],
  ]);
  assert.deepEqual(splitFilesRoundRobin([], 4), [[], [], [], []]);
});

test('mobile lint parallel oxlint splits files, runs concurrently and merges logs', async () => {
  const workDir = join(rootDir, 'oxlint-parallel-ok');
  mkdirSync(join(workDir, 'apps/mobile/src'), { recursive: true });
  const files = Array.from({ length: 12 }, (_, index) =>
    index % 2 === 0 ? `apps/mobile/src/file-${index}.ts` : `apps/mobile/modules/file-${index}.ts`
  );
  const fake = writeFakeMobileOxlint(workDir, { files, barrier: 4 });
  let captured = '';
  const result = await runOxlintParallel({
    cwd: workDir,
    configPath: 'apps/mobile/.oxlintrc.json',
    targets: ['apps/mobile/src', 'apps/mobile/modules'],
    cpus: 8,
    writeOut: text => {
      captured += text;
    },
  });
  assert.equal(result.status, 0);
  assert.equal(result.exitCode, 0);
  assert.equal(result.procs, 4);
  assert.equal(result.threads, 2);
  const log = fake.readLog();
  const discovery = log.filter(entry => entry.kind === 'discovery');
  assert.equal(discovery.length, 1);
  assert.deepEqual(discovery[0].args, [
    '--config',
    'apps/mobile/.oxlintrc.json',
    '--debug=files',
    'apps/mobile/src',
    'apps/mobile/modules',
  ]);
  const chunks = log.filter(entry => entry.kind === 'chunk');
  assert.equal(chunks.length, 4);
  assert.ok(chunks.every(entry => entry.threads === 2));
  assert.ok(chunks.every(entry => entry.config === 'apps/mobile/.oxlintrc.json'));
  assert.ok(
    chunks.every(entry => entry.concurrent),
    'all oxlint chunks run concurrently'
  );
  const expected = splitFilesRoundRobin(files, 4);
  const recorded = chunks
    .map(entry => [...entry.files].sort())
    .sort((left, right) => left[0].localeCompare(right[0]));
  const planned = expected
    .map(chunk => [...chunk].sort())
    .sort((left, right) => left[0].localeCompare(right[0]));
  assert.deepEqual(recorded, planned);
  for (let index = 0; index < 4; index += 1) {
    assert.ok(captured.includes(`::group::oxlint chunk ${index}\n`));
  }
  const positions = expected.map(chunk => captured.indexOf(`,-[${chunk[0]}:1:2]`));
  assert.ok(
    positions.every(position => position >= 0),
    'every chunk log is merged'
  );
  for (let index = 1; index < positions.length; index += 1) {
    assert.ok(positions[index] > positions[index - 1], 'chunk logs print in chunk order');
  }
});

test('mobile lint fails when any oxlint chunk fails and keeps chunk diagnostics', async () => {
  const workDir = join(rootDir, 'oxlint-parallel-fail');
  mkdirSync(join(workDir, 'scripts/ci'), { recursive: true });
  writeFileSync(
    join(workDir, 'scripts/ci/kwf-oxlint-parallel.mjs'),
    readFileSync(join(repoRoot, 'scripts/ci/kwf-oxlint-parallel.mjs'), 'utf8')
  );
  writeFileSync(
    join(workDir, 'package.json'),
    `${JSON.stringify(
      { name: 'mobile-lint-fixture', private: true, scripts: { build: 'node -e ""' } },
      null,
      2
    )}\n`
  );
  const files = Array.from({ length: 8 }, (_, index) => `apps/mobile/src/file-${index}.ts`);
  const failFile = 'apps/mobile/src/file-5.ts';
  writeFakeMobileOxlint(workDir, { files, failFile });
  const result = await executeTask(
    {
      version: 1,
      taskKey: 'kilo-app-ci/mobile-lint',
      suite: 'kilo-app-ci',
      profile: 'normal',
      input: { kind: 'mobile-lint' },
    },
    { cwd: workDir, stream: false }
  );
  assert.equal(result.status, 'failure');
  assert.equal(result.exitCode, 1);
  const failing = result.annotations.find(annotation => annotation.path === failFile);
  assert.ok(failing, 'failing chunk diagnostic is annotated');
  assert.equal(failing.line, 3);
  assert.equal(failing.column, 4);
  assert.equal(failing.level, 'error');
  assert.match(failing.message, /no-undef/);
  const warnings = result.annotations.filter(annotation => annotation.level === 'warning');
  assert.ok(warnings.length > 0, 'passing chunk diagnostics are kept in merged output');
  assert.ok(warnings.every(annotation => annotation.path.startsWith('apps/mobile/src/file-')));
});

test('mobile lint parallel oxlint fails closed on discovery failure or empty file list', async () => {
  for (const variant of ['failure', 'empty']) {
    const workDir = join(rootDir, `oxlint-discovery-${variant}`);
    mkdirSync(workDir, { recursive: true });
    const fake = writeFakeMobileOxlint(workDir, {
      files: ['apps/mobile/src/file-0.ts'],
      failDiscovery: variant === 'failure',
      emptyDiscovery: variant === 'empty',
    });
    let captured = '';
    const result = await runOxlintParallel({
      cwd: workDir,
      configPath: 'apps/mobile/.oxlintrc.json',
      targets: ['apps/mobile/src', 'apps/mobile/modules'],
      cpus: 8,
      writeOut: text => {
        captured += text;
      },
    });
    assert.equal(result.status, 1, `${variant} discovery fails closed`);
    assert.equal(result.exitCode, 1);
    assert.ok(captured.includes('oxlint file discovery failed'));
    if (variant === 'failure') assert.ok(captured.includes('discovery exploded'));
    assert.equal(
      fake.readLog().filter(entry => entry.kind === 'chunk').length,
      0,
      `${variant} discovery never lints chunks`
    );
  }
});

test('mobile lint parallel oxlint skips empty chunks when fewer files than procs', async () => {
  const workDir = join(rootDir, 'oxlint-parallel-sparse');
  mkdirSync(join(workDir, 'apps/mobile/src'), { recursive: true });
  const files = ['apps/mobile/src/alpha.ts', 'apps/mobile/src/beta.ts'];
  const fake = writeFakeMobileOxlint(workDir, { files });
  let captured = '';
  const result = await runOxlintParallel({
    cwd: workDir,
    configPath: 'apps/mobile/.oxlintrc.json',
    targets: ['apps/mobile/src'],
    cpus: 8,
    writeOut: text => {
      captured += text;
    },
  });
  assert.equal(result.status, 0);
  assert.equal(result.procs, 4);
  assert.equal(result.threads, 2);
  const chunkInvocations = fake.readLog().filter(entry => entry.kind === 'chunk');
  assert.equal(chunkInvocations.length, 2, 'only non-empty chunks spawn oxlint');
  assert.ok(chunkInvocations.every(entry => entry.files.length === 1));
  assert.deepEqual(
    chunkInvocations
      .map(entry => entry.files)
      .flat()
      .sort(),
    [...files].sort()
  );
  assert.equal(result.chunks.filter(chunk => chunk.spawned).length, 2);
  assert.ok(captured.includes('::group::oxlint chunk 1\n'));
  assert.ok(captured.includes('::group::oxlint chunk 2\n'));
  assert.ok(!captured.includes('::group::oxlint chunk 0\n'));
  assert.ok(!captured.includes('::group::oxlint chunk 3\n'));
});

test('mobile lint parallel oxlint fails when discovery lists files and exits non-zero', async () => {
  const workDir = join(rootDir, 'oxlint-discovery-nonzero');
  mkdirSync(workDir, { recursive: true });
  const fake = writeFakeMobileOxlint(workDir, {
    files: ['apps/mobile/src/file-0.ts'],
    failDiscoveryAfterFiles: true,
  });
  let captured = '';
  const result = await runOxlintParallel({
    cwd: workDir,
    configPath: 'apps/mobile/.oxlintrc.json',
    targets: ['apps/mobile/src'],
    cpus: 8,
    writeOut: text => {
      captured += text;
    },
  });
  assert.equal(result.status, 1);
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.files, ['apps/mobile/src/file-0.ts']);
  assert.ok(captured.includes('oxlint file discovery failed'));
  assert.ok(captured.includes('discovery failed after listing'));
  assert.equal(fake.readLog().filter(entry => entry.kind === 'chunk').length, 0);
});

test('mobile lint parallel oxlint reports signal when a chunk is killed', async () => {
  const workDir = join(rootDir, 'oxlint-parallel-signal');
  mkdirSync(workDir, { recursive: true });
  const files = [
    'apps/mobile/src/a.ts',
    'apps/mobile/src/b.ts',
    'apps/mobile/src/c.ts',
    'apps/mobile/src/d.ts',
  ];
  const killFile = 'apps/mobile/src/c.ts';
  writeFakeMobileOxlint(workDir, { files, killFile });
  let captured = '';
  const result = await runOxlintParallel({
    cwd: workDir,
    configPath: 'apps/mobile/.oxlintrc.json',
    targets: ['apps/mobile/src'],
    cpus: 8,
    writeOut: text => {
      captured += text;
    },
  });
  assert.equal(result.status, 1);
  assert.equal(result.exitCode, 1);
  const killed = result.chunks.find(chunk => chunk.files.includes(killFile));
  assert.ok(killed);
  assert.equal(killed.signal, 'SIGKILL');
  assert.match(captured, /::error::oxlint chunk \d+ failed: signal SIGKILL\n/);
  assert.ok(!captured.includes('failed: exit code 1'));
});

test('parseFailureAnnotations resolves frame paths against repoRoot', () => {
  const annotations = parseFailureAnnotations(
    [
      '    at async /repo/apps/web/src/x.ts:12:3',
      '    at Object.<anonymous> (/repo/services/webhook-agent-ingest/src/(group)/x.test.ts:7:2)',
      '    at Object.<anonymous> (/repo/packages/db/src/schema.test.ts:4:5)',
      'src/relative.ts(2,3): error TS9999: relative',
      '/repo/../outside.ts:1:1: error: escape',
    ].join('\n'),
    '/repo/services/webhook-agent-ingest',
    '/repo'
  );
  assert.deepEqual(
    annotations.map(annotation => annotation.path),
    [
      'apps/web/src/x.ts',
      'services/webhook-agent-ingest/src/(group)/x.test.ts',
      'packages/db/src/schema.test.ts',
      'services/webhook-agent-ingest/src/relative.ts',
    ]
  );
});

test('parseFailureAnnotations normalizes parent-relative Jest paths against the workspace root', () => {
  const annotations = parseFailureAnnotations(
    [
      'FAIL ../../packages/web-shared/src/foo.test.ts',
      '../../packages/web-shared/src/foo.test.ts:12:4: error: exploded',
      'FAIL ..\\\\..\\\\packages\\\\web-shared\\\\src\\\\bar.test.ts',
    ].join('\n'),
    '/workspace/repo/apps/web',
    '/workspace/repo'
  );
  assert.ok(
    annotations.some(annotation => annotation.path === 'packages/web-shared/src/foo.test.ts'),
    'Jest path from apps/web resolves to repo-relative path'
  );
  assert.ok(
    annotations.some(annotation => annotation.path === 'packages/web-shared/src/bar.test.ts'),
    'backslash paths normalize to posix separators'
  );
  assert.ok(
    annotations.every(annotation => !annotation.path.includes('..')),
    'no annotation path contains parent segments'
  );
});

test('executeTask emits repo-relative annotations for web-test-shard failures from apps/web', async () => {
  const workDir = join(rootDir, 'web-annotation-root');
  mkdirSync(join(workDir, 'scripts/ci'), { recursive: true });
  writeFileSync(
    join(workDir, 'package.json'),
    `${JSON.stringify({ name: 'web-annotation-fixture', private: true, scripts: {} }, null, 2)}\n`
  );
  writeFileSync(
    join(workDir, 'scripts/ci/run-with-flake-telemetry.mjs'),
    [
      "console.log('FAIL ../../packages/web-shared/src/foo.test.ts');",
      "console.warn('../../packages/web-shared/src/foo.test.ts:8:3: error: exploded');",
      'process.exit(1);',
      '',
    ].join('\n')
  );
  writeExecutable(
    join(workDir, 'node_modules/.bin/pnpm'),
    `#!${process.execPath}
if (process.argv[2] === 'install') process.exit(0);
process.exit(0);
`
  );
  const result = await executeTask(
    {
      version: 1,
      taskKey: 'ci/web-test-shard',
      suite: 'ci',
      profile: 'postgres',
      input: { kind: 'web-test-shard', mode: 'full', shard: 1, shardTotal: 96 },
    },
    { cwd: workDir, stream: false }
  );
  assert.equal(result.status, 'failure');
  assert.ok(
    result.annotations.some(
      annotation => annotation.path === 'packages/web-shared/src/foo.test.ts'
    ),
    'annotation path is repo-relative'
  );
  assert.ok(
    result.annotations.every(annotation => !annotation.path.includes('..')),
    'no annotation contains parent segments'
  );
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
  assert.equal(result.outputTail.split('formatted ok').length - 1, 1);
  assert.ok(result.outputTail.endsWith('formatted ok\n'));
});

test('kwf-task CLI enforces timeoutSeconds and terminates the child', () => {
  const workDir = join(rootDir, 'timeout-fixture');
  mkdirSync(workDir, { recursive: true });
  writeFileSync(
    join(workDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'timeout-fixture',
        private: true,
        scripts: { 'format:check': 'node hang.js' },
      },
      null,
      2
    )}\n`
  );
  writeFileSync(
    join(workDir, 'hang.js'),
    ["console.log('started');", 'setInterval(() => {}, 1000);', ''].join('\n')
  );
  const resultPath = join(workDir, 'result.json');
  const task = {
    version: 1,
    taskKey: 'ci/dedicated/format-check',
    suite: 'ci',
    profile: 'normal',
    timeoutSeconds: 1,
    input: { kind: 'format-check' },
  };
  const run = spawnSync(process.execPath, [taskScript, '--result-out', resultPath], {
    cwd: workDir,
    encoding: 'utf8',
    input: JSON.stringify(task),
    timeout: 15000,
  });
  assert.equal(run.status, 1);
  const result = JSON.parse(readFileSync(resultPath, 'utf8'));
  assert.equal(result.status, 'timed_out');
  assert.equal(result.exitCode, 124);
  assert.match(result.summary, /timed out/);
  assert.ok(result.durationMs < 10000);
  assert.equal(result.annotations.length, 0);
});

test('executeTask parses annotations with the failing step cwd and paren paths', async () => {
  const beforeListeners = ['SIGTERM', 'SIGINT', 'SIGHUP'].map(signal =>
    process.listenerCount(signal)
  );
  const workDir = join(rootDir, 'cwd-annotation');
  const stepDir = join(workDir, 'services/webhook-agent-ingest');
  mkdirSync(join(stepDir, 'node_modules/.bin'), { recursive: true });
  const vitest = join(stepDir, 'node_modules/.bin/vitest');
  writeFileSync(
    vitest,
    [
      '#!/usr/bin/env node',
      `console.error('    at Object.<anonymous> (${stepDir}/src/(group)/broken.test.ts:7:2)');`,
      'process.exit(1);',
      '',
    ].join('\n')
  );
  chmodSync(vitest, 0o755);
  const result = await executeTask(
    {
      version: 1,
      taskKey: 'ci/dedicated/webhook-execution-callbacks',
      suite: 'ci',
      profile: 'normal',
      input: { kind: 'webhook-execution-callbacks' },
    },
    { cwd: workDir, stream: false }
  );
  assert.equal(result.status, 'failure');
  assert.equal(result.annotations.length, 1);
  assert.equal(
    result.annotations[0].path,
    'services/webhook-agent-ingest/src/(group)/broken.test.ts'
  );
  assert.equal(result.annotations[0].line, 7);
  assert.equal(result.annotations[0].column, 2);
  assert.deepEqual(
    ['SIGTERM', 'SIGINT', 'SIGHUP'].map(signal => process.listenerCount(signal)),
    beforeListeners,
    'signal listeners are removed after the step'
  );
});

test('executeTask settles timed_out when a detached grandchild keeps pipes open', async () => {
  const workDir = join(rootDir, 'timeout-grandchild');
  mkdirSync(workDir, { recursive: true });
  writeFileSync(
    join(workDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'timeout-grandchild-fixture',
        private: true,
        scripts: { 'format:check': 'node hang.js' },
      },
      null,
      2
    )}\n`
  );
  writeFileSync(
    join(workDir, 'hang.js'),
    [
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      "const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {",
      '  detached: true,',
      "  stdio: ['ignore', 'inherit', 'inherit'],",
      '});',
      "writeFileSync('grandchild.pid', String(grandchild.pid));",
      "process.on('SIGTERM', () => {});",
      "console.log('grandchild started');",
      'setInterval(() => {}, 1000);',
      '',
    ].join('\n')
  );
  const pidPath = join(workDir, 'grandchild.pid');
  try {
    const result = await executeTask(
      {
        version: 1,
        taskKey: 'ci/dedicated/format-check',
        suite: 'ci',
        profile: 'normal',
        timeoutSeconds: 3,
        input: { kind: 'format-check' },
      },
      { cwd: workDir, stream: false, timeoutGraceMs: 50 }
    );
    assert.equal(result.status, 'timed_out');
    assert.equal(result.exitCode, 124);
    assert.ok(result.durationMs < 7000, `settled in bounded time: ${result.durationMs}ms`);
    assert.ok(existsSync(pidPath), 'detached grandchild was spawned');
  } finally {
    if (existsSync(pidPath)) {
      try {
        process.kill(Number(readFileSync(pidPath, 'utf8')), 'SIGKILL');
      } catch {
        // The grandchild may already be gone.
      }
    }
  }
});

test('executeTask settles success fast when a detached grandchild holds pipes after exit', async () => {
  const workDir = join(rootDir, 'exit-grandchild');
  mkdirSync(workDir, { recursive: true });
  writeFileSync(
    join(workDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'exit-grandchild-fixture',
        private: true,
        scripts: { 'format:check': 'node ok-exit.js' },
      },
      null,
      2
    )}\n`
  );
  writeFileSync(
    join(workDir, 'ok-exit.js'),
    [
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      "const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {",
      '  detached: true,',
      "  stdio: ['ignore', 'inherit', 'inherit'],",
      '});',
      "writeFileSync('grandchild.pid', String(grandchild.pid));",
      'grandchild.unref();',
      "console.log('clean exit');",
      '',
    ].join('\n')
  );
  const pidPath = join(workDir, 'grandchild.pid');
  try {
    const result = await executeTask(
      {
        version: 1,
        taskKey: 'ci/dedicated/format-check',
        suite: 'ci',
        profile: 'normal',
        timeoutSeconds: 5,
        input: { kind: 'format-check' },
      },
      { cwd: workDir, stream: false }
    );
    assert.equal(result.status, 'success');
    assert.equal(result.exitCode, 0);
    assert.ok(result.durationMs < 3500, `settled fast: ${result.durationMs}ms`);
    assert.ok(existsSync(pidPath), 'detached grandchild was spawned');
  } finally {
    if (existsSync(pidPath)) {
      try {
        process.kill(Number(readFileSync(pidPath, 'utf8')), 'SIGKILL');
      } catch {
        // The grandchild may already be gone.
      }
    }
  }
});

test('executeTask preserves the tail and final annotation when output exceeds capture budget', async () => {
  const workDir = join(rootDir, 'format-overflow-tail');
  mkdirSync(workDir, { recursive: true });
  writeFileSync(
    join(workDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'format-overflow-fixture',
        private: true,
        scripts: { 'format:check': 'node noisy.js' },
      },
      null,
      2
    )}\n`
  );
  writeFileSync(
    join(workDir, 'noisy.js'),
    [
      "const noise = `${'noise line '.repeat(5000)}\\n`;",
      'for (let i = 0; i < 5; i++) process.stdout.write(noise);',
      "process.stdout.write('src/final.ts(11,6): error TS9999: final visible error\\n');",
      'process.exitCode = 1;',
      '',
    ].join('\n')
  );
  const result = await executeTask(
    {
      version: 1,
      taskKey: 'ci/dedicated/format-check',
      suite: 'ci',
      profile: 'normal',
      input: { kind: 'format-check' },
    },
    { cwd: workDir, stream: false }
  );
  assert.equal(result.status, 'failure');
  assert.ok(Buffer.byteLength(result.outputTail, 'utf8') <= 8192);
  assert.match(result.outputTail, /final visible error/);
  assert.ok(
    result.annotations.some(
      annotation => annotation.path === 'src/final.ts' && annotation.line === 11
    ),
    'final error annotation survives overflow'
  );
});

test('paused downstream output drains cleanly on exit without losing bytes', async () => {
  const workDir = join(rootDir, 'paused-exit');
  mkdirSync(workDir, { recursive: true });
  writeFileSync(
    join(workDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'paused-exit-fixture',
        private: true,
        scripts: { 'format:check': 'node paused.js' },
      },
      null,
      2
    )}\n`
  );
  writeFileSync(
    join(workDir, 'paused.js'),
    [
      "const { writeFileSync } = require('node:fs');",
      "process.stdout.write('A'.repeat(16 * 1024));",
      'setTimeout(() => {',
      "  process.stdout.write('B'.repeat(16 * 1024));",
      "  writeFileSync('written', '');",
      '}, 150);',
      '',
    ].join('\n')
  );
  let release;
  const gate = new Promise(resolveGate => {
    release = resolveGate;
  });
  const received = [];
  let held = false;
  const target = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, callback) {
      received.push(Buffer.from(chunk));
      if (!held) {
        held = true;
        gate.then(callback);
        return;
      }
      callback();
    },
  });
  const pending = executeTask(
    {
      version: 1,
      taskKey: 'ci/dedicated/format-check',
      suite: 'ci',
      profile: 'normal',
      timeoutSeconds: 5,
      input: { kind: 'format-check' },
    },
    { cwd: workDir, stream: true, streamOut: target, streamErr: null }
  );
  const marker = join(workDir, 'written');
  const started = Date.now();
  while (!existsSync(marker)) {
    if (Date.now() - started > 4000) throw new Error('fixture did not write marker');
    await new Promise(resolveWait => setTimeout(resolveWait, 20));
  }
  await new Promise(resolveWait => setTimeout(resolveWait, 450));
  release();
  const result = await pending;
  assert.equal(result.status, 'success');
  const output = Buffer.concat(received).toString('utf8');
  assert.ok(output.includes('A'.repeat(16 * 1024)), 'first chunk survived');
  assert.ok(output.includes('B'.repeat(16 * 1024)), 'paused chunk drained after exit');
});

test('SIGTERM cancels a one-step task and repeated signals still clean the group', async () => {
  const waitFor = async (predicate, timeoutMs, label) => {
    const started = Date.now();
    while (Date.now() - started <= timeoutMs) {
      if (predicate()) return;
      await new Promise(resolveWait => setTimeout(resolveWait, 20));
    }
    throw new Error(`timed out waiting for ${label}`);
  };
  const withTimeout = (promise, timeoutMs, label) =>
    Promise.race([
      promise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), timeoutMs)
      ),
    ]);
  const makeFixture = (name, ignoreTerm) => {
    const workDir = join(rootDir, name);
    mkdirSync(workDir, { recursive: true });
    writeFileSync(
      join(workDir, 'package.json'),
      `${JSON.stringify(
        {
          name,
          private: true,
          scripts: { 'format:check': 'node run.js' },
        },
        null,
        2
      )}\n`
    );
    writeFileSync(
      join(workDir, 'run.js'),
      [
        "const { writeFileSync } = require('node:fs');",
        "writeFileSync('child.pid', String(process.pid));",
        "writeFileSync('ready', '');",
        ignoreTerm
          ? "process.on('SIGTERM', () => {});"
          : "process.on('SIGTERM', () => process.exit(0));",
        'setInterval(() => {}, 1000);',
        '',
      ].join('\n')
    );
    return workDir;
  };
  const spawnCli = (workDir, resultPath) => {
    const child = spawn(process.execPath, [taskScript, '--result-out', resultPath], {
      cwd: workDir,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin.end(
      JSON.stringify({
        version: 1,
        taskKey: 'ci/dedicated/format-check',
        suite: 'ci',
        profile: 'normal',
        input: { kind: 'format-check' },
      })
    );
    const exit = new Promise(resolveExit =>
      child.on('exit', (code, signal) => resolveExit({ code, signal }))
    );
    return { child, exit };
  };
  const killPid = pid => {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // The process may already be gone.
    }
  };

  const singleDir = makeFixture('signal-single', false);
  const singleResult = join(singleDir, 'result.json');
  const single = spawnCli(singleDir, singleResult);
  try {
    await waitFor(() => existsSync(join(singleDir, 'ready')), 4000, 'single ready');
    const started = Date.now();
    single.child.kill('SIGTERM');
    const exit = await withTimeout(single.exit, 4000, 'single exit');
    assert.equal(exit.code, 143);
    assert.ok(Date.now() - started < 2500, 'single SIGTERM exits bounded');
    const result = JSON.parse(readFileSync(singleResult, 'utf8'));
    assert.equal(result.status, 'error');
    assert.match(result.summary, /terminated by SIGTERM/);
  } finally {
    if (single.child.exitCode === null) single.child.kill('SIGKILL');
    if (existsSync(join(singleDir, 'child.pid'))) {
      killPid(Number(readFileSync(join(singleDir, 'child.pid'), 'utf8')));
    }
  }

  const repeatDir = makeFixture('signal-repeat', true);
  const repeatResult = join(repeatDir, 'result.json');
  const repeat = spawnCli(repeatDir, repeatResult);
  let repeatPid = null;
  try {
    await waitFor(() => existsSync(join(repeatDir, 'ready')), 4000, 'repeat ready');
    repeatPid = Number(readFileSync(join(repeatDir, 'child.pid'), 'utf8'));
    const started = Date.now();
    repeat.child.kill('SIGTERM');
    await new Promise(resolveWait => setTimeout(resolveWait, 25));
    repeat.child.kill('SIGTERM');
    const exit = await withTimeout(repeat.exit, 4000, 'repeat exit');
    assert.equal(exit.code, 143);
    assert.ok(Date.now() - started < 2000, 'repeated SIGTERM escalates bounded');
    await waitFor(() => !isLiveProcess(repeatPid), 3000, 'repeat group child killed');
  } finally {
    if (repeat.child.exitCode === null) repeat.child.kill('SIGKILL');
    if (repeatPid !== null) killPid(repeatPid);
  }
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
      'for (let i = 0; i < 120; i++) {',
      '  console.error(`src/file${i}.ts(2,3): error TS9999: bad thing ${i}`);',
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

test('kwf-task argv, cwd and env contracts mirror the real workflow steps', () => {
  const ci = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
  const mobile = readFileSync(join(repoRoot, '.github/workflows/kilo-app-ci.yml'), 'utf8');
  const cloudAgentRunner = readFileSync(
    join(repoRoot, 'scripts/ci/run-cloud-agent-parts.sh'),
    'utf8'
  );
  const harnessAction = readFileSync(
    join(repoRoot, '.github/actions/harness-sdk-build/action.yml'),
    'utf8'
  );
  const affected = {
    base: 'a'.repeat(40),
    base_valid: true,
    full: false,
    reasons: ['changed-file'],
    full_checks: [],
    dirs: ['apps/web'],
    deploy_dirs: ['apps/web'],
    packages: ['web'],
    test_only_dirs: [],
    test_only_packages: [],
    test_only_files: [],
    own_test_only_dirs: [],
    config_test_dirs: [],
  };
  const task = (overrides = {}) => ({
    version: 1,
    taskKey: 'ci/contract',
    suite: 'ci',
    profile: 'normal',
    ...overrides,
  });
  const options = { cwd: '/workspace/repo', runnerTemp: '/tmp' };

  for (const group of ['web', 'trpc']) {
    const resolved = resolveTaskCommand(
      task({ input: { kind: 'typecheck-group', group, affected } }),
      options
    );
    const drive = resolved.steps.at(-1);
    assert.equal(drive.command, 'scripts/typecheck-all.sh');
    assert.deepEqual(drive.args, ['--group', group]);
    assert.equal(drive.env.KILO_AFFECTED, JSON.stringify(affected));
  }
  for (const group of ['web-1', 'trpc']) {
    const resolved = resolveTaskCommand(
      task({ input: { kind: 'lint-group', group, affected } }),
      options
    );
    const drive = resolved.steps.at(-1);
    assert.equal(drive.command, 'scripts/lint-all.sh');
    assert.deepEqual(drive.args, ['--group', group]);
    assert.equal(drive.env.KILO_AFFECTED, JSON.stringify(affected));
  }
  const trpcLint = resolveTaskCommand(
    task({ input: { kind: 'lint-group', group: 'trpc', affected } })
  );
  assert.deepEqual(trpcLint.steps[0].args.slice(0, 2), ['install', '--frozen-lockfile']);
  assert.deepEqual(trpcLint.steps[1].args, ['--filter', '@kilocode/trpc', 'run', 'build']);
  assert.deepEqual(trpcLint.steps[2].args, ['--filter', '@kilocode/harness-sdk', 'run', 'build']);
  for (const snippet of [
    'KILO_AFFECTED: ${{ needs.changes.outputs.affected }}',
    'scripts/typecheck-all.sh --group',
    'scripts/lint-all.sh --group',
  ]) {
    assert.ok(ci.includes(snippet), `ci.yml carries ${snippet}`);
  }
  assert.ok(harnessAction.includes('pnpm --filter @kilocode/harness-sdk run build'));

  const webhook = resolveTaskCommand(
    task({ input: { kind: 'webhook-execution-callbacks' } }),
    options
  );
  assert.equal(webhook.steps.length, 2);
  assert.deepEqual(webhook.steps[0].args.slice(0, 2), ['install', '--frozen-lockfile']);
  const webhookStep = webhook.steps.at(-1);
  assert.equal(webhookStep.command, 'timeout');
  assert.deepEqual(webhookStep.args.slice(0, 3), ['--signal=TERM', '--kill-after=15s', '300s']);
  assert.equal(webhookStep.cwd, 'services/webhook-agent-ingest');
  assert.equal(webhookStep.env.WRANGLER_SEND_METRICS, 'false');
  for (const snippet of [
    'working-directory: services/webhook-agent-ingest',
    "WRANGLER_SEND_METRICS: 'false'",
    'timeout --signal=TERM --kill-after=15s 300s',
  ]) {
    assert.ok(ci.includes(snippet), `ci.yml carries ${snippet}`);
  }

  const both = resolveTaskCommand(
    task({
      input: {
        kind: 'session-sync-postgres',
        sessionSync: true,
        autoRoutingPostgres: true,
      },
    })
  );
  const describe = resolved =>
    resolved.steps.map(entry => ({
      command: entry.command,
      args: entry.args,
      env: entry.env,
    }));
  const baseUrl = 'postgresql://postgres:postgres@localhost:5432/postgres';
  const labelUrl = 'postgresql://postgres:postgres@localhost:5432/manual_request_labels_test';
  const sessionSyncInstall = {
    command: 'pnpm',
    args: [
      'install',
      '--frozen-lockfile',
      '--filter',
      'cloudflare-session-sync...',
      '--filter',
      'auto-routing...',
      '--filter',
      '@kilocode/db...',
      '--filter',
      'kilocode-monorepo',
      '--prefer-offline',
    ],
    env: undefined,
  };
  assert.deepEqual(describe(both), [
    sessionSyncInstall,
    {
      command: 'node',
      args: ['scripts/ci/prepare-postgres-test-db.mjs', 'reset', 'postgres'],
      env: { POSTGRES_URL: baseUrl },
    },
    {
      command: 'pnpm',
      args: ['drizzle', 'migrate'],
      env: { POSTGRES_URL: baseUrl, NODE_ENV: 'development' },
    },
    {
      command: 'node',
      args: [
        'scripts/ci/prepare-postgres-test-db.mjs',
        'clone',
        'postgres',
        'manual_request_labels_test',
      ],
      env: { POSTGRES_URL: baseUrl },
    },
    {
      command: 'pnpm',
      args: ['--filter', 'cloudflare-session-sync', 'test:postgres'],
      env: { POSTGRES_URL: baseUrl },
    },
    {
      command: 'pnpm',
      args: ['--filter', 'auto-routing', 'test:postgres'],
      env: { POSTGRES_URL: labelUrl },
    },
  ]);
  assert.ok(
    !both.steps.some(
      step =>
        step.command === 'node' &&
        step.args[0] === 'scripts/ci/prepare-postgres-test-db.mjs' &&
        step.args[1] === 'reset' &&
        step.args[2] === 'manual_request_labels_test'
    ),
    'cloned label database is not reset again when both selectors run'
  );
  const autoOnly = resolveTaskCommand(
    task({
      input: {
        kind: 'session-sync-postgres',
        sessionSync: false,
        autoRoutingPostgres: true,
      },
    })
  );
  assert.deepEqual(describe(autoOnly), [
    sessionSyncInstall,
    {
      command: 'node',
      args: ['scripts/ci/prepare-postgres-test-db.mjs', 'reset', 'manual_request_labels_test'],
      env: { POSTGRES_URL: baseUrl },
    },
    {
      command: 'pnpm',
      args: ['drizzle', 'migrate'],
      env: { POSTGRES_URL: labelUrl, NODE_ENV: 'development' },
    },
    {
      command: 'pnpm',
      args: ['--filter', 'auto-routing', 'test:postgres'],
      env: { POSTGRES_URL: labelUrl },
    },
  ]);
  for (const snippet of [
    'POSTGRES_URL: postgresql://postgres:postgres@localhost:5432/manual_request_labels_test',
    'prepare-postgres-test-db.mjs clone postgres manual_request_labels_test',
    'pnpm --filter auto-routing test:postgres',
  ]) {
    assert.ok(ci.includes(snippet), `ci.yml carries ${snippet}`);
  }

  const aiGateway = resolveTaskCommand(task({ input: { kind: 'build-ai-gateway' } }));
  const buildStep = aiGateway.steps.at(-1);
  assert.equal(buildStep.env.NODE_ENV, 'production');
  assert.equal(buildStep.env.VERCEL_ENV, 'production');
  assert.equal(buildStep.env.CI_SKIP_NEXT_TYPECHECK, '1');
  assert.equal(buildStep.env.CI_SKIP_SENTRY, '1');
  for (const snippet of [
    'cp ../web/.env .env',
    'CI_SKIP_NEXT_TYPECHECK:',
    'CI_SKIP_SENTRY:',
    'NEXTAUTH_URL: https://ci-build.invalid',
    'UPSTASH_REDIS_REST_URL: https://redis.test.invalid',
  ]) {
    assert.ok(ci.includes(snippet), `ci.yml carries ${snippet}`);
  }
  const drizzle = resolveTaskCommand(task({ input: { kind: 'drizzle-check' } }));
  assert.equal(
    drizzle.steps.at(-1).env.POSTGRES_URL,
    'postgresql://unused:unused@localhost:5432/unused'
  );
  assert.ok(ci.includes('POSTGRES_URL: postgresql://unused:unused@localhost:5432/unused'));
  const uts = resolveTaskCommand(
    task({ input: { kind: 'uts-postgres', suite: 'identity-store-2' } })
  );
  assert.deepEqual(uts.steps.at(-1), {
    command: 'node',
    args: ['--import', 'tsx', 'scripts/ci-postgres.ts', 'identity-store-2'],
    cwd: 'services/uts',
  });

  const cloudAgent = resolveTaskCommand(
    task({
      input: { kind: 'cloud-agent-row', row: 'other', targetedFiles: [] },
    }),
    options
  );
  const agentEnv = cloudAgent.steps.at(-1).env;
  assert.equal(agentEnv.GITHUB_WORKSPACE, '/workspace/repo');
  assert.equal(agentEnv.RUNNER_TEMP, '/tmp');
  assert.equal(agentEnv.POSTGRES_URL, baseUrl);
  const workerAgent = resolveTaskCommand(
    task({
      input: { kind: 'cloud-agent-row', row: 'workers-1', targetedFiles: [] },
    }),
    options
  );
  assert.equal(workerAgent.steps.at(-1).env.CLOUD_AGENT_WORKERS_SHARD_COUNT, '96');
  assert.ok(cloudAgentRunner.includes('$RUNNER_TEMP/wrapper-build'));
  assert.ok(cloudAgentRunner.includes('$GITHUB_WORKSPACE/services/cloud-agent-next'));

  const mobileTypecheck = resolveTaskCommand(task({ input: { kind: 'mobile-typecheck' } }));
  assert.deepEqual(mobileTypecheck.steps[0].args.slice(0, 2), ['install', '--frozen-lockfile']);
  assert.deepEqual(mobileTypecheck.steps[1].args, ['--filter', '@kilocode/trpc', 'run', 'build']);
  assert.deepEqual(mobileTypecheck.steps[2].args, [
    '--filter',
    '@kilocode/harness-sdk',
    'run',
    'build',
  ]);
  const mobileLint = resolveTaskCommand(task({ input: { kind: 'mobile-lint' } }));
  assert.deepEqual(mobileLint.steps[0].args.slice(0, 2), ['install', '--frozen-lockfile']);
  assert.deepEqual(mobileLint.steps[1].args, ['--filter', '@kilocode/trpc', 'run', 'build']);
  assert.deepEqual(mobileLint.steps[2].args, ['--filter', '@kilocode/harness-sdk', 'run', 'build']);
  const mobileLintStep = mobileLint.steps.at(-1);
  assert.equal(mobileLintStep.command, 'node');
  assert.deepEqual(mobileLintStep.args, [
    'scripts/ci/kwf-oxlint-parallel.mjs',
    '--config',
    'apps/mobile/.oxlintrc.json',
    'apps/mobile/src',
    'apps/mobile/modules',
  ]);
  const webRelated = resolveTaskCommand(
    task({
      input: {
        kind: 'web-test-shard',
        mode: 'related',
        files: ['apps/web/src/example.test.ts'],
        shard: 1,
        shardTotal: 1,
      },
    }),
    { cwd: '/workspace/repo', runnerTemp: '/tmp' }
  );
  assert.ok(
    webRelated.steps.at(-1).args.includes('/workspace/repo/apps/web/src/example.test.ts'),
    'related web test files resolve against executeTask cwd'
  );
  const webRelatedShard = resolveTaskCommand(
    task({
      input: {
        kind: 'web-test-shard',
        mode: 'related',
        files: ['apps/web/src/lib/auto-routing-custom-routers.ts'],
        shard: 2,
        shardTotal: 4,
      },
    }),
    { cwd: '/workspace/repo', runnerTemp: '/tmp' }
  );
  const webRelatedShardArgs = webRelatedShard.steps.at(-1).args;
  assert.ok(webRelatedShardArgs.includes('--shard=2/4'));
  const relatedFlagIndex = webRelatedShardArgs.indexOf('--findRelatedTests');
  assert.ok(relatedFlagIndex > 0);
  assert.equal(
    webRelatedShardArgs[relatedFlagIndex + 1],
    '/workspace/repo/apps/web/src/lib/auto-routing-custom-routers.ts'
  );
  assert.ok(webRelatedShardArgs.includes('--passWithNoTests'));
  const webRelatedMaxShard = resolveTaskCommand(
    task({
      input: {
        kind: 'web-test-shard',
        mode: 'related',
        files: ['apps/web/src/lib/auto-routing-custom-routers.ts'],
        shard: 36,
        shardTotal: 36,
      },
    }),
    { cwd: '/workspace/repo', runnerTemp: '/tmp' }
  );
  const webRelatedMaxShardArgs = webRelatedMaxShard.steps.at(-1).args;
  assert.ok(webRelatedMaxShardArgs.includes('--shard=36/36'));
  assert.ok(webRelatedMaxShardArgs.includes('--passWithNoTests'));
  assert.ok(!webRelated.steps.at(-1).args.some(arg => arg.startsWith('--shard=')));
  const trpcOnlyTypecheck = resolveTaskCommand(
    task({ input: { kind: 'mobile-typecheck', trpcOnly: true } })
  );
  assert.deepEqual(trpcOnlyTypecheck.steps.at(-1).args, [
    '--filter',
    'kilo-app',
    'exec',
    'expo',
    'config',
    '--type',
    'public',
  ]);
  const fullTypecheck = resolveTaskCommand(
    task({ input: { kind: 'mobile-typecheck', trpcOnly: false } })
  );
  assert.ok(
    !fullTypecheck.steps.some(step => step.args.includes('config')),
    'expo config is only read for tRPC-only mobile changes'
  );
  const probeBase = 'a'.repeat(40);
  const probedTypecheck = resolveTaskCommand(
    task({ input: { kind: 'mobile-typecheck', trpcOnly: true, probeBase } })
  );
  assert.equal(probedTypecheck.steps[1].command, 'node');
  assert.deepEqual(probedTypecheck.steps[1].args, ['scripts/ci/trpc-program-probe.mjs']);
  assert.equal(probedTypecheck.steps[1].env.TRPC_PROBE_BASE, probeBase);
  assert.equal(probedTypecheck.steps[1].trpcProbe, true);
  assert.ok(
    probedTypecheck.steps.slice(2).every(entry => entry.skipWhenTrpcUnchanged === true),
    'every step after the probe is gated on types_changed=false'
  );
  assert.ok(
    probedTypecheck.steps.slice(2).some(entry => entry.prewarmDistCache),
    'the declaration build is gated too'
  );
  for (const kind of ['mobile-lint', 'mobile-check-unused']) {
    const probed = resolveTaskCommand(task({ input: { kind, probeBase } }));
    assert.equal(probed.steps[1].command, 'node');
    assert.deepEqual(probed.steps[1].args, ['scripts/ci/trpc-program-probe.mjs']);
    assert.equal(probed.steps[1].env.TRPC_PROBE_BASE, probeBase);
    assert.ok(
      probed.steps.slice(2).every(entry => entry.skipWhenTrpcUnchanged === true),
      `${kind} gates every step after the probe`
    );
    const plain = resolveTaskCommand(task({ input: { kind } }));
    assert.ok(
      !plain.steps.some(entry => entry.trpcProbe || entry.skipWhenTrpcUnchanged),
      `${kind} runs the full check without a probe base`
    );
  }
  assert.ok(
    !resolveTaskCommand(task({ input: { kind: 'mobile-typecheck', trpcOnly: true } })).steps.some(
      entry => entry.trpcProbe
    ),
    'a missing probeBase leaves the typecheck unprobed'
  );
  assert.throws(
    () => resolveTaskCommand(task({ input: { kind: 'mobile-lint', probeBase: 'not-a-sha' } })),
    /probeBase must be a 40-character hex sha/
  );
  assert.ok(
    mobile.includes("if: needs.mobile-changes.outputs.trpc_only == 'true'"),
    'kilo-app-ci.yml carries the conditional Expo config validation'
  );
  const workerUtils = resolveTaskCommand(
    task({ input: { kind: 'test-scripts-db', suite: 'worker-utils' } })
  );
  assert.deepEqual(workerUtils.steps.at(-1).args, [
    '--filter',
    '@kilocode/worker-utils',
    'test:postgres',
  ]);
  assert.equal(
    workerUtils.steps.at(-2).env.POSTGRES_URL,
    'postgresql://postgres:postgres@localhost:5432/postgres'
  );
  assert.equal(workerUtils.steps.at(-2).env.NODE_ENV, 'development');
  assert.equal(
    workerUtils.steps.at(-1).env.POSTGRES_URL,
    'postgresql://postgres:postgres@localhost:5432/postgres'
  );
  assert.equal(workerUtils.steps.at(-1).env.NODE_ENV, 'test');
  for (const suite of [
    'container-usage',
    'session-ingest-pg',
    'session-ingest-do',
    'session-ingest-do-1',
    'session-ingest-do-2',
  ]) {
    const resolvedDb = resolveTaskCommand(task({ input: { kind: 'test-scripts-db', suite } }));
    assert.equal(
      resolvedDb.steps.at(-1).env.POSTGRES_URL,
      'postgresql://postgres:postgres@localhost:5432/postgres',
      `test-scripts-db/${suite} must pass POSTGRES_URL`
    );
  }
  for (const [suite, shard] of [
    ['session-ingest-do-1', '1/2'],
    ['session-ingest-do-2', '2/2'],
  ]) {
    const resolvedShard = resolveTaskCommand(task({ input: { kind: 'test-scripts-db', suite } }));
    assert.deepEqual(resolvedShard.steps.at(-1).args, [
      '--filter',
      'cloudflare-session-ingest',
      'run',
      'test:integration',
      `--shard=${shard}`,
    ]);
  }
  assert.deepEqual(
    resolveTaskCommand(
      task({ input: { kind: 'test-scripts-db', suite: 'session-ingest-do' } })
    ).steps.at(-1).args,
    ['--filter', 'cloudflare-session-ingest', 'run', 'test:integration'],
    'the legacy unsharded suite still resolves for base-pinned in-flight plans'
  );
  const mobileTest = resolveTaskCommand(
    task({ input: { kind: 'mobile-test-shard', shard: 1, total: 24 } })
  );
  assert.equal(
    mobileTest.steps.at(-1).env.BLACKSMITH_TEST_SELECTION,
    '0',
    'mobile-test-shard pins selective test execution off'
  );
  assert.ok(
    webRelated.steps.at(-1).env.BLACKSMITH_TEST_SELECTION === '0',
    'related web-test-shard pins selective test execution off'
  );
  const webFull = resolveTaskCommand(
    task({ input: { kind: 'web-test-shard', mode: 'full', shard: 1, shardTotal: 96 } })
  );
  assert.equal(
    webFull.steps.at(-1).env.BLACKSMITH_TEST_SELECTION,
    '0',
    'full web-test-shard pins selective test execution off'
  );
  const packedBin = resolveTaskCommand(
    task({
      input: {
        kind: 'workspace-packed-bin',
        bin: null,
        members: [{ name: '@kilocode/shared', dir: 'packages/shared' }],
      },
    }),
    options
  );
  assert.equal(
    packedBin.steps.at(-1).env.BLACKSMITH_TEST_SELECTION,
    '0',
    'workspace-packed-bin pins selective test execution off'
  );
  assert.deepEqual(mobileTest.steps.find(entry => entry.args[1] === '@kilocode/harness-sdk').args, [
    '--filter',
    '@kilocode/harness-sdk',
    'run',
    'build',
  ]);
  for (const snippet of [
    'uses: ./.github/actions/trpc-declarations',
    'uses: ./.github/actions/harness-sdk-build',
  ]) {
    assert.ok(mobile.includes(snippet), `kilo-app-ci.yml carries ${snippet}`);
  }

  const python = resolveTaskCommand(
    task({
      input: {
        kind: 'workspace-packed-bin',
        bin: null,
        members: [
          {
            name: 'auto-routing-benchmark',
            dir: 'services/auto-routing-benchmark',
            suite: 'python',
          },
        ],
      },
    }),
    options
  );
  assert.equal(python.supported, true);
  assert.deepEqual(python.steps.slice(1), [
    { command: 'python3', args: ['-m', 'venv', '/tmp/auto-routing-python-venv'] },
    {
      command: '/tmp/auto-routing-python-venv/bin/pip',
      args: [
        'install',
        '--quiet',
        '-r',
        'services/auto-routing-benchmark/repo-study/requirements.txt',
      ],
    },
    {
      command: 'pnpm',
      args: ['--filter', 'auto-routing-benchmark', 'run', 'test:python'],
      env: { AUTO_ROUTING_PYTHON_VENV: '/tmp/auto-routing-python-venv' },
    },
  ]);
  assert.ok(ci.includes('pnpm --filter auto-routing-benchmark run test:python'));
});

test('kwf-task wire output is compact and strictly bounded with multibyte annotations', () => {
  const workDir = join(rootDir, 'wire-budget');
  mkdirSync(workDir, { recursive: true });
  writeFileSync(
    join(workDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'wire-budget-fixture',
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
      "const path = 'a'.repeat(180);",
      'for (let i = 0; i < 50; i++) {',
      "  console.error(`src/${path}${i}.ts(2,3): error TS9999: ${'é'.repeat(600)}`);",
      '}',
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
  const withFile = spawnSync(process.execPath, [taskScript, '--result-out', resultPath], {
    cwd: workDir,
    encoding: 'utf8',
    input: JSON.stringify(task),
  });
  assert.equal(withFile.status, 1);
  const fileBytes = readFileSync(resultPath);
  assert.ok(fileBytes.length <= MAX_RESULT_BYTES, `file bytes ${fileBytes.length}`);
  const fileResult = JSON.parse(fileBytes.toString('utf8'));
  assert.equal(fileResult.status, 'failure');
  assert.ok(fileResult.annotations.length <= MAX_ANNOTATIONS);

  const stdoutRun = spawnSync(process.execPath, [taskScript], {
    cwd: workDir,
    input: JSON.stringify(task),
    maxBuffer: 1024 * 1024,
  });
  assert.equal(stdoutRun.status, 1);
  assert.ok(stdoutRun.stdout.length <= MAX_RESULT_BYTES, `stdout bytes ${stdoutRun.stdout.length}`);
  const stdoutText = stdoutRun.stdout.toString('utf8');
  assert.ok(stdoutText.endsWith('\n'));
  assert.ok(!stdoutText.slice(0, -1).includes('\n'), 'stdout uses the compact serialization');
  assert.equal(JSON.parse(stdoutText).status, 'failure');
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

const affectedFixture = {
  base: 'a'.repeat(40),
  base_valid: true,
  full: false,
  reasons: ['changed-file'],
  full_checks: [],
  dirs: ['apps/web'],
  deploy_dirs: ['apps/web'],
  packages: ['web'],
  test_only_dirs: [],
  test_only_packages: [],
  test_only_files: [],
  own_test_only_dirs: [],
  config_test_dirs: [],
};

const installTask = input => ({
  version: 1,
  taskKey: 'ci/install-scope',
  suite: 'ci',
  profile: 'normal',
  input,
});

const filterPairs = step =>
  step.args.flatMap((arg, index) => (arg === '--filter' ? [step.args[index + 1]] : []));

test('repo-guards stays zero-install while node task kinds install first', () => {
  for (const kind of ['repo-guards', 'browser-acl', 'vercel-firewall-rules']) {
    const resolved = resolveTaskCommand(installTask({ kind }));
    assert.equal(
      resolved.steps.some(entry => entry.command === 'pnpm' && entry.args[0] === 'install'),
      false,
      `${kind} stays zero-install`
    );
  }
  const guards = resolveTaskCommand(installTask({ kind: 'repo-guards' }));
  assert.ok(guards.steps.length > 0);
  const browserAcl = resolveTaskCommand(installTask({ kind: 'browser-acl' }));
  assert.ok(browserAcl.steps.length > 0);
  const e2e = resolveTaskCommand(installTask({ kind: 'extension-e2e-shard', shard: 1, total: 4 }));
  assert.equal(e2e.steps.length, 0);

  const cases = [
    ['format-check', {}],
    ['lint-group', { group: 'web-1', affected: affectedFixture }],
    ['typecheck-group', { group: 'web', affected: affectedFixture }],
    ['web-test-shard', { mode: 'full', shard: 1, shardTotal: 96 }],
    ['mobile-typecheck', { trpcOnly: false }],
    ['mobile-lint', {}],
    ['mobile-test-shard', { shard: 1, total: 24 }],
    ['mobile-i18n-leftover', {}],
    ['mobile-i18n-catalogs', {}],
    ['mobile-check-unused', {}],
    ['extension-verify', {}],
    ['extension-build-firefox', {}],
    ['catalog-pr', { catalog: true, tooling: true }],
    [
      'workspace-packed-bin',
      {
        bin: null,
        members: [
          { name: 'web', dir: 'apps/web' },
          { name: 'cloud-agent-next', dir: 'services/cloud-agent-next' },
        ],
      },
    ],
    ['cloud-agent-row', { row: 'other', targetedFiles: [] }],
  ];
  for (const [kind, fields] of cases) {
    const resolved = resolveTaskCommand(installTask({ kind, ...fields }));
    assert.ok(resolved.steps.length > 0, `${kind} has steps`);
    assert.deepEqual(
      resolved.steps[0].args.slice(0, 2),
      ['install', '--frozen-lockfile'],
      `${kind} installs before its task steps`
    );
    assert.equal(
      resolved.steps.filter(entry => entry.command === 'pnpm' && entry.args[0] === 'install')
        .length,
      1,
      `${kind} has exactly one install step`
    );
  }

  const webLint = resolveTaskCommand(
    installTask({ kind: 'lint-group', group: 'web-1', affected: affectedFixture })
  );
  assert.deepEqual(
    filterPairs(webLint.steps[0]),
    [],
    'web lint uses a full root install for type-aware sibling imports'
  );
  const webTypecheck = resolveTaskCommand(
    installTask({ kind: 'typecheck-group', group: 'web', affected: affectedFixture })
  );
  assert.deepEqual(
    filterPairs(webTypecheck.steps[0]),
    [],
    'web typecheck uses a full root install'
  );
  const webBuild = resolveTaskCommand(installTask({ kind: 'web-build' }));
  assert.deepEqual(filterPairs(webBuild.steps[0]), ['web...', 'kilocode-monorepo']);
  assert.ok(
    !webBuild.steps[0].args.includes('--ignore-scripts'),
    'web build install keeps workspace postinstall scripts'
  );
  const mobileLint = resolveTaskCommand(installTask({ kind: 'mobile-lint' }));
  const mobileTypecheck = resolveTaskCommand(
    installTask({ kind: 'mobile-typecheck', trpcOnly: false })
  );
  for (const mobile of [mobileLint, mobileTypecheck]) {
    assert.deepEqual(filterPairs(mobile.steps[0]), [
      'kilo-app...',
      '@kilocode/trpc...',
      'web...',
      'kilocode-monorepo',
    ]);
  }
  const probedCheckUnused = resolveTaskCommand(
    installTask({ kind: 'mobile-check-unused', probeBase: 'c'.repeat(40) })
  );
  assert.deepEqual(filterPairs(probedCheckUnused.steps[0]), [
    'kilo-app...',
    '@kilocode/trpc...',
    'web...',
    'kilocode-monorepo',
  ]);
  const extensionVerify = resolveTaskCommand(installTask({ kind: 'extension-verify' }));
  assert.deepEqual(filterPairs(extensionVerify.steps[0]), [
    'kilo-extension...',
    'web...',
    'kilocode-monorepo',
  ]);
  assert.equal(extensionVerify.steps.length, 2);
  assert.deepEqual(extensionVerify.steps[1].args, ['--filter', 'kilo-extension', 'verify']);
  const extensionBuildFirefox = resolveTaskCommand(
    installTask({ kind: 'extension-build-firefox' })
  );
  assert.deepEqual(filterPairs(extensionBuildFirefox.steps[0]), [
    'kilo-extension...',
    'kilocode-monorepo',
  ]);
  assert.equal(extensionBuildFirefox.steps.length, 2);
  assert.deepEqual(extensionBuildFirefox.steps[1].args, [
    '--filter',
    'kilo-extension',
    'build:firefox',
  ]);
  const packed = resolveTaskCommand(
    installTask({
      kind: 'workspace-packed-bin',
      bin: null,
      members: [
        { name: 'web', dir: 'apps/web' },
        { name: 'cloud-agent-next', dir: 'services/cloud-agent-next' },
      ],
    })
  );
  for (const filter of ['web...', 'cloud-agent-next...', 'kilocode-monorepo']) {
    assert.ok(filterPairs(packed.steps[0]).includes(filter), `packed install filters ${filter}`);
  }
  const catalog = resolveTaskCommand(
    installTask({ kind: 'catalog-pr', catalog: true, tooling: false })
  );
  for (const filter of ['web...', 'cloud-agent-next', 'kilocode-monorepo']) {
    assert.ok(filterPairs(catalog.steps[0]).includes(filter), `catalog install filters ${filter}`);
  }
  for (const kind of ['format-check', 'dependency-cycle-check']) {
    const resolved = resolveTaskCommand(installTask({ kind }));
    assert.deepEqual(filterPairs(resolved.steps[0]), ['kilocode-monorepo'], `${kind} root install`);
  }
  const ciWiring = resolveTaskCommand(
    installTask({ kind: 'ci-wiring-shard', shard: 1, total: 12 })
  );
  assert.deepEqual(filterPairs(ciWiring.steps[0]), [
    'cloudflare-usage-ingest',
    '@kilocode/env-config',
    'kilocode-monorepo',
  ]);
  for (const kind of ['mobile-i18n-leftover', 'mobile-check-unused']) {
    const resolved = resolveTaskCommand(installTask({ kind }));
    assert.deepEqual(filterPairs(resolved.steps[0]), ['kilo-app...', 'kilocode-monorepo']);
  }
});

test('seed manifest and store layout are validated before selecting the seed', () => {
  const seedRoot = join(rootDir, 'resolve-seed');
  const { manifestPath, storeDir, versionDir } = writeValidSeed(seedRoot);
  const resolveInstall = () => resolveTaskCommand(installTask({ kind: 'format-check' })).steps[0];
  const expectUnavailable = () => {
    const step = resolveInstall();
    assert.deepEqual(step.args, [
      'install',
      '--frozen-lockfile',
      '--ignore-scripts',
      '--filter',
      'kilocode-monorepo',
      '--prefer-offline',
    ]);
    assert.equal(step.fallback, undefined);
  };

  withSeedEnv(manifestPath, storeDir, () => {
    const step = resolveInstall();
    assert.deepEqual(step.args, [
      'install',
      '--frozen-lockfile',
      '--ignore-scripts',
      '--filter',
      'kilocode-monorepo',
      `--config.store-dir=${storeDir}`,
      '--offline',
      '--prefer-offline',
    ]);
    assert.deepEqual(step.fallback, {
      command: 'pnpm',
      args: [
        'install',
        '--frozen-lockfile',
        '--ignore-scripts',
        '--filter',
        'kilocode-monorepo',
        `--config.store-dir=${storeDir}`,
        '--prefer-offline',
      ],
    });
    assert.equal(
      step.fallback.args.filter(arg => arg === '--prefer-offline').length,
      1,
      'online fallback has exactly one --prefer-offline'
    );
  });

  writeFileSync(manifestPath, JSON.stringify({ version: 1, storeVersion: 'v11' }));
  withSeedEnv(manifestPath, storeDir, () => {
    const step = resolveInstall();
    assert.ok(step.args.includes('--offline'), 'seed manifest without available flag is usable');
    assert.ok(step.fallback, 'usable seed has an online fallback');
  });

  writeFileSync(manifestPath, JSON.stringify({ available: false, storeVersion: 'v11' }));
  withSeedEnv(manifestPath, storeDir, () => expectUnavailable());

  writeFileSync(manifestPath, JSON.stringify({ available: true }));
  withSeedEnv(manifestPath, storeDir, () => expectUnavailable());

  writeFileSync(manifestPath, JSON.stringify({ available: true, storeVersion: '../escape' }));
  withSeedEnv(manifestPath, storeDir, () => expectUnavailable());

  writeFileSync(manifestPath, JSON.stringify({ available: true, storeVersion: 'v11' }));
  rmSync(join(versionDir, 'index.db'));
  withSeedEnv(manifestPath, storeDir, () => expectUnavailable());
  writeFileSync(join(versionDir, 'index.db'), '');

  rmSync(join(versionDir, 'files'), { recursive: true, force: true });
  withSeedEnv(manifestPath, storeDir, () => expectUnavailable());
  mkdirSync(join(versionDir, 'files'), { recursive: true });

  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    chmodSync(versionDir, 0o500);
    try {
      withSeedEnv(manifestPath, storeDir, () => expectUnavailable());
    } finally {
      chmodSync(versionDir, 0o755);
    }
  }

  rmSync(storeDir, { recursive: true, force: true });
  withSeedEnv(manifestPath, storeDir, () => expectUnavailable());
});

test('executeTask prepends workspace node_modules/.bin and sets CI env', async () => {
  const workDir = join(rootDir, 'path-prepend');
  mkdirSync(workDir, { recursive: true });
  writeFileSync(
    join(workDir, 'package.json'),
    `${JSON.stringify(
      { name: 'path-fixture', private: true, scripts: { 'format:check': 'node env.js' } },
      null,
      2
    )}\n`
  );
  writeFileSync(
    join(workDir, 'env.js'),
    [
      'console.log(',
      '  JSON.stringify({',
      '    path: process.env.PATH,',
      '    ci: process.env.CI,',
      '    strict: process.env.COREPACK_ENABLE_STRICT,',
      '  })',
      ');',
      '',
    ].join('\n')
  );
  const savedCi = process.env.CI;
  const savedStrict = process.env.COREPACK_ENABLE_STRICT;
  delete process.env.CI;
  delete process.env.COREPACK_ENABLE_STRICT;
  let result;
  try {
    result = await executeTask(installTask({ kind: 'format-check' }), {
      cwd: workDir,
      stream: false,
    });
  } finally {
    if (savedCi === undefined) delete process.env.CI;
    else process.env.CI = savedCi;
    if (savedStrict === undefined) delete process.env.COREPACK_ENABLE_STRICT;
    else process.env.COREPACK_ENABLE_STRICT = savedStrict;
  }
  assert.equal(result.status, 'success');
  const observed = JSON.parse(result.outputTail.trim().split('\n').at(-1));
  const binDir = resolve(workDir, 'node_modules', '.bin');
  assert.ok(
    observed.path === binDir || observed.path.startsWith(`${binDir}:`),
    `PATH starts with the workspace bin dir: ${observed.path}`
  );
  assert.equal(observed.ci, 'true');
  assert.equal(observed.strict, '0');
});

test('transform cache install plans reuse task filters and require an offline install', () => {
  assert.deepEqual(TRANSFORM_CACHE_FAMILIES, ['workers', 'web', 'mobile']);
  assert.deepEqual(transformCacheInstallPlan('workers'), {
    filters: [
      'cloud-agent-next...',
      '@kilocode/cloud-agent-wrapper...',
      'notifications...',
      'cloudflare-git-token-service...',
      'web...',
      'cloudflare-session-ingest...',
      'cloudflare-uts-feed...',
      'kilocode-monorepo',
    ],
    ignoreScripts: true,
  });
  assert.deepEqual(transformCacheInstallPlan('web'), {
    filters: ['web...', 'ai-gateway...', 'kilocode-monorepo'],
    ignoreScripts: true,
  });
  assert.deepEqual(transformCacheInstallPlan('mobile'), {
    filters: ['kilo-app...', 'kilocode-monorepo'],
    ignoreScripts: true,
  });
  assert.throws(
    () => transformCacheInstallPlan('unknown'),
    /unknown transform cache family unknown/
  );

  const seed = writeValidSeed(join(rootDir, 'transform-cache-seed'));
  withSeedEnv(seed.manifestPath, seed.storeDir, () => {
    const args = transformCacheInstallArgs('web');
    assert.ok(args.includes('--offline'));
    assert.ok(args.includes('--prefer-offline'));
    assert.ok(args.includes('--frozen-lockfile'));
    assert.ok(args.includes('--ignore-scripts'));
    assert.ok(args.includes(`--config.store-dir=${seed.storeDir}`));
    assert.deepEqual(
      args.filter(arg => arg.startsWith('--filter')).length,
      3,
      'one filter flag per workspace filter'
    );
  });

  const seedless = transformCacheInstallArgs('mobile', {
    seedManifestPath: join(rootDir, 'absent-seed', 'manifest.json'),
    seedStoreDir: join(rootDir, 'absent-seed', 'store'),
  });
  assert.ok(seedless.includes('--offline'), 'offline install is required without a seed');
  assert.ok(!seedless.some(arg => arg.startsWith('--config.store-dir=')));
});

test('executeTask uses seed offline installs, retries online once, and works without a seed', async () => {
  const runInstallScenario = async ({
    name,
    seed,
    failOffline,
    signalOffline = false,
    expectedStatus = 'success',
  }) => {
    const workDir = join(rootDir, name);
    mkdirSync(workDir, { recursive: true });
    writeFileSync(
      join(workDir, 'package.json'),
      `${JSON.stringify(
        {
          name: `${name}-fixture`,
          private: true,
          scripts: { 'format:check': 'node ok.js' },
        },
        null,
        2
      )}\n`
    );
    writeFileSync(join(workDir, 'ok.js'), "console.log('formatted ok');\n");
    const logPath = join(workDir, 'install.log');
    writeExecutable(
      join(workDir, 'node_modules/.bin/pnpm'),
      `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
 if (args[0] === 'install') {
  appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + '\\n');
  if (${failOffline ? 'true' : 'false'} && args.includes('--offline')) {
    ${signalOffline ? "process.kill(process.pid, 'SIGKILL');" : 'process.exit(1);'}
  }
  process.exit(0);
}
const runIndex = args.indexOf('run');
if (runIndex !== -1) {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  const script = manifest.scripts?.[args[runIndex + 1]];
  if (!script) process.exit(1);
  const result = spawnSync(script, { shell: true, stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
process.exit(0);
`
    );
    const execute = () =>
      executeTask(installTask({ kind: 'format-check' }), { cwd: workDir, stream: false });
    const result = seed
      ? await withSeedEnv(seed.manifestPath, seed.storeDir, execute)
      : await withSeedEnv(
          join(rootDir, 'absent-seed', 'manifest.json'),
          join(rootDir, 'absent-seed', 'store'),
          execute
        );
    assert.equal(result.status, expectedStatus, `${name} finishes as ${expectedStatus}`);
    const invocations = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    return { invocations, result, seed };
  };

  const { manifestPath, storeDir } = writeValidSeed(join(rootDir, 'execute-seed'));

  const fast = await runInstallScenario({
    name: 'seed-offline-fast',
    seed: { manifestPath, storeDir },
    failOffline: false,
  });
  assert.equal(fast.invocations.length, 1, 'offline seed install runs once when it succeeds');
  assert.ok(fast.invocations[0].includes('--offline'));
  assert.ok(fast.invocations[0].includes(`--config.store-dir=${storeDir}`));
  assert.ok(fast.invocations[0].includes('--prefer-offline'));

  const fallback = await runInstallScenario({
    name: 'seed-offline-fallback',
    seed: { manifestPath, storeDir },
    failOffline: true,
  });
  assert.equal(fallback.invocations.length, 2, 'offline failure retries online once');
  assert.ok(fallback.invocations[0].includes('--offline'));
  assert.ok(!fallback.invocations[1].includes('--offline'));
  assert.ok(
    fallback.invocations[1].includes(`--config.store-dir=${storeDir}`),
    'online fallback keeps the baked seed store directory'
  );
  assert.ok(fallback.invocations[1].includes('--prefer-offline'));
  assert.equal(
    fallback.invocations[1].filter(arg => arg === '--prefer-offline').length,
    1,
    'online fallback runs with exactly one --prefer-offline'
  );

  const killed = await runInstallScenario({
    name: 'seed-offline-signal',
    seed: { manifestPath, storeDir },
    failOffline: true,
    signalOffline: true,
    expectedStatus: 'failure',
  });
  assert.equal(killed.invocations.length, 1, 'signal-killed offline install does not retry');
  assert.ok(killed.invocations[0].includes('--offline'));

  const absent = await runInstallScenario({
    name: 'seed-absent',
    seed: null,
    failOffline: false,
  });
  assert.equal(absent.invocations.length, 1);
  assert.ok(absent.invocations[0].includes('--prefer-offline'));
  assert.ok(!absent.invocations[0].includes('--offline'));
  assert.ok(
    !absent.invocations[0].some(arg => arg.startsWith('--config.store-dir=')),
    'seed-absent install has no store directory'
  );
});

const pluginRestoreBody = [
  "const { existsSync, readFileSync } = require('node:fs');",
  "const file = 'node_modules/.cache/ttsc/plugins/marker.txt';",
  "console.log(existsSync(file) ? `restored:${readFileSync(file, 'utf8').trim()}` : 'restored-miss');",
  '',
].join('\n');

const pluginWriterBody = [
  "const { mkdirSync, writeFileSync } = require('node:fs');",
  "mkdirSync('node_modules/.cache/ttsc/plugins', { recursive: true });",
  'writeFileSync(\'node_modules/.cache/ttsc/plugins/compiled-plugin.json\', \'{"kind":"plugin"}\\n\');',
  "console.log('built plugin');",
  '',
].join('\n');

test('computeTtscPluginKey matches the documented zero-dependency lockfile hash', () => {
  const workDir = join(rootDir, 'ttsc-key-no-yaml');
  mkdirSync(workDir, { recursive: true });
  writePluginCacheFixtureFiles(workDir);
  assert.equal(existsSync(join(workDir, 'node_modules', 'js-yaml', 'package.json')), false);
  const expected = createHash('sha256');
  expected.update(`${process.platform}\0${process.arch}\0${process.version}\0`);
  for (const relativePath of [
    'pnpm-lock.yaml',
    'scripts/ttsc-plugin-key.mjs',
    'scripts/build-key-inputs.mjs',
    '.github/actions/ttsc-plugin-cache/action.yml',
  ]) {
    expected
      .update(relativePath)
      .update('\0')
      .update(readFileSync(join(workDir, relativePath)))
      .update('\0');
  }
  const key = computeTtscPluginKey(workDir);
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(key, expected.digest('hex'));
  assert.equal(computeTtscPluginKey(workDir), key, 'the fallback key is deterministic');
  assert.deepEqual(computeTtscPluginKeys(workDir), [key]);
  const lockfile = readFileSync(join(workDir, 'pnpm-lock.yaml'), 'utf8');
  writeFileSync(join(workDir, 'pnpm-lock.yaml'), `${lockfile}# dependency change\n`);
  assert.notEqual(computeTtscPluginKey(workDir), key, 'the key covers pnpm-lock.yaml');
});

test('executeTask restores the ttsc plugin cache read-only from closure and fallback keys', async () => {
  const cacheDir = join(rootDir, 'ttsc-cache');
  mkdirSync(cacheDir, { recursive: true });
  const closureKey = 'a'.repeat(64);
  const closureWorkDir = makePluginCacheWorkDir('ttsc-closure-hit', pluginRestoreBody);
  writeFileSync(
    join(closureWorkDir, 'scripts', 'ttsc-plugin-key.mjs'),
    `console.log('key=${closureKey}');\n`
  );
  mkdirSync(join(closureWorkDir, 'node_modules', 'js-yaml'), { recursive: true });
  writeFileSync(
    join(closureWorkDir, 'node_modules', 'js-yaml', 'package.json'),
    '{"name":"js-yaml"}\n'
  );
  mkdirSync(join(cacheDir, closureKey, 'plugins'), { recursive: true });
  writeFileSync(join(cacheDir, closureKey, '.ready'), '');
  writeFileSync(join(cacheDir, closureKey, 'plugins', 'marker.txt'), 'closure\n');
  assert.deepEqual(computeTtscPluginKeys(closureWorkDir), [
    closureKey,
    computeTtscPluginKey(closureWorkDir),
  ]);
  const cacheBefore = readdirSync(cacheDir).sort();
  const closureResult = await withPluginCacheEnv(cacheDir, () =>
    executeTask(installTask({ kind: 'format-check' }), { cwd: closureWorkDir, stream: false })
  );
  assert.equal(closureResult.status, 'success');
  assert.ok(closureResult.outputTail.includes('restored:closure'));
  assert.deepEqual(readdirSync(cacheDir).sort(), cacheBefore, 'restore never writes to the cache');

  const fallbackWorkDir = makePluginCacheWorkDir('ttsc-fallback-hit', pluginRestoreBody);
  assert.equal(existsSync(join(fallbackWorkDir, 'node_modules', 'js-yaml', 'package.json')), false);
  const fallbackKey = computeTtscPluginKey(fallbackWorkDir);
  mkdirSync(join(cacheDir, fallbackKey, 'plugins'), { recursive: true });
  writeFileSync(join(cacheDir, fallbackKey, '.ready'), '');
  writeFileSync(join(cacheDir, fallbackKey, 'plugins', 'marker.txt'), 'fallback\n');
  const fallbackCacheBefore = readdirSync(cacheDir).sort();
  const stderrChunks = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => {
    stderrChunks.push(String(chunk));
    return origWrite(chunk, ...rest);
  };
  let fallbackResult;
  try {
    fallbackResult = await withPluginCacheEnv(cacheDir, () =>
      executeTask(installTask({ kind: 'format-check' }), { cwd: fallbackWorkDir, stream: false })
    );
  } finally {
    process.stderr.write = origWrite;
  }
  assert.equal(fallbackResult.status, 'success');
  assert.ok(fallbackResult.outputTail.includes('restored:fallback'));
  assert.ok(
    stderrChunks
      .join('')
      .includes(`kwf-task: ttsc plugin cache: hit key=${fallbackKey.slice(0, 12)}`),
    'fallback restore logs cache hit key prefix'
  );
  assert.deepEqual(
    readdirSync(cacheDir).sort(),
    fallbackCacheBefore,
    'fallback restore never writes to the cache'
  );

  const readOnlyCacheDir = join(rootDir, 'ttsc-cache-readonly');
  mkdirSync(readOnlyCacheDir, { recursive: true });
  const writer = makePluginCacheWorkDir('ttsc-writer', pluginWriterBody);
  const writeResult = await withPluginCacheEnv(readOnlyCacheDir, () =>
    executeTask(installTask({ kind: 'format-check' }), { cwd: writer, stream: false })
  );
  assert.equal(writeResult.status, 'success');
  assert.ok(writeResult.outputTail.includes('built plugin'));
  assert.deepEqual(
    readdirSync(readOnlyCacheDir),
    [],
    'executeTask never writes to KWF_TTSC_PLUGIN_CACHE_DIR on success'
  );

  // Key computation failures stay fail-open: the passing task still succeeds.
  const broken = join(rootDir, 'ttsc-broken');
  mkdirSync(broken, { recursive: true });
  writeFileSync(
    join(broken, 'package.json'),
    `${JSON.stringify(
      {
        name: 'ttsc-broken-fixture',
        private: true,
        scripts: { 'format:check': 'node ok.js' },
      },
      null,
      2
    )}\n`
  );
  writeFileSync(join(broken, 'ok.js'), "console.log('broken ok');\n");
  const brokenResult = await withPluginCacheEnv(readOnlyCacheDir, () =>
    executeTask(installTask({ kind: 'format-check' }), { cwd: broken, stream: false })
  );
  assert.equal(brokenResult.status, 'success');
});

test('executeTask rejects symlinked ttsc cache data and cleans restore staging on failure', async () => {
  const cacheDir = join(rootDir, 'ttsc-cache-symlink');
  mkdirSync(cacheDir, { recursive: true });
  const workDir = makePluginCacheWorkDir('ttsc-symlink-source', pluginRestoreBody);
  const key = computeTtscPluginKey(workDir);
  const entryDir = join(cacheDir, key);
  mkdirSync(join(entryDir, 'plugins'), { recursive: true });
  writeFileSync(join(entryDir, '.ready'), '');
  const outside = join(rootDir, 'ttsc-outside.txt');
  writeFileSync(outside, 'outside-secret\n');
  symlinkSync(outside, join(entryDir, 'plugins', 'evil.txt'));
  const targetDir = join(workDir, 'node_modules', '.cache', 'ttsc', 'plugins');
  mkdirSync(targetDir, { recursive: true });
  writeFileSync(join(targetDir, 'existing.txt'), 'existing\n');
  const result = await withPluginCacheEnv(cacheDir, () =>
    executeTask(installTask({ kind: 'format-check' }), { cwd: workDir, stream: false })
  );
  assert.equal(result.status, 'success');
  assert.ok(result.outputTail.includes('restored-miss'));
  assert.equal(readFileSync(join(targetDir, 'existing.txt'), 'utf8'), 'existing\n');
  assert.equal(readFileSync(outside, 'utf8'), 'outside-secret\n');
  const ttscDir = join(workDir, 'node_modules', '.cache', 'ttsc');
  assert.ok(
    readdirSync(ttscDir).every(entry => !entry.startsWith('.plugins-restore-')),
    'restore staging directory is cleaned up on failure'
  );

  const realCacheDir = join(rootDir, 'ttsc-cache-real');
  mkdirSync(realCacheDir, { recursive: true });
  const symlinkWorkDir = makePluginCacheWorkDir('ttsc-symlink-cache', pluginRestoreBody);
  const symlinkKey = computeTtscPluginKey(symlinkWorkDir);
  mkdirSync(join(realCacheDir, symlinkKey, 'plugins'), { recursive: true });
  writeFileSync(join(realCacheDir, symlinkKey, '.ready'), '');
  writeFileSync(join(realCacheDir, symlinkKey, 'plugins', 'marker.txt'), 'via-symlink\n');
  const cacheLink = join(rootDir, 'ttsc-cache-link');
  symlinkSync(realCacheDir, cacheLink, 'dir');
  const symlinkCacheResult = await withPluginCacheEnv(cacheLink, () =>
    executeTask(installTask({ kind: 'format-check' }), { cwd: symlinkWorkDir, stream: false })
  );
  assert.equal(symlinkCacheResult.status, 'success');
  assert.ok(symlinkCacheResult.outputTail.includes('restored-miss'));
  assert.equal(
    existsSync(join(symlinkWorkDir, 'node_modules', '.cache', 'ttsc', 'plugins', 'marker.txt')),
    false,
    'symlinked cache directory is ignored'
  );
});

test('executeTask never writes ttsc plugins from a failing task', async () => {
  const cacheDir = join(rootDir, 'ttsc-cache-failure');
  mkdirSync(cacheDir, { recursive: true });
  const failBody = [
    "const { mkdirSync, writeFileSync } = require('node:fs');",
    "mkdirSync('node_modules/.cache/ttsc/plugins', { recursive: true });",
    "writeFileSync('node_modules/.cache/ttsc/plugins/partial.bin', 'partial\\n');",
    'process.exit(1);',
    '',
  ].join('\n');
  const workDir = makePluginCacheWorkDir('ttsc-failing', failBody);
  const result = await withPluginCacheEnv(cacheDir, () =>
    executeTask(installTask({ kind: 'format-check' }), { cwd: workDir, stream: false })
  );
  assert.equal(result.status, 'failure');
  assert.equal(existsSync(join(workDir, 'node_modules/.cache/ttsc/plugins/partial.bin')), true);
  assert.deepEqual(readdirSync(cacheDir), [], 'no cache entry or staging directory is written');
});

test('workspace-packed-bin runs lanes concurrently and propagates lane failure', async () => {
  const workDir = join(rootDir, 'packed-lanes');
  mkdirSync(workDir, { recursive: true });
  writeFileSync(
    join(workDir, 'package.json'),
    `${JSON.stringify({ name: 'packed-lanes-fixture', private: true, scripts: {} }, null, 2)}\n`
  );
  writeExecutable(
    join(workDir, 'node_modules/.bin/pnpm'),
    `#!${process.execPath}
const { existsSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'install') process.exit(0);
const filterIndex = args.indexOf('--filter');
const member = filterIndex === -1 ? 'unknown' : args[filterIndex + 1];
const fail = member === 'cloud-agent-next' && process.env.PACKED_LANE_FAIL === '1';
console.log('lane-step:' + member);
const sleeper = new Int32Array(new SharedArrayBuffer(4));
writeFileSync('lane-' + member + '.start', String(Date.now()));
writeFileSync('lane-' + member + '.active', '');
const deadline = Date.now() + 5000;
while (!existsSync('lane-web.active') || !existsSync('lane-cloud-agent-next.active')) {
  if (Date.now() > deadline) process.exit(99);
  Atomics.wait(sleeper, 0, 0, 5);
}
Atomics.wait(sleeper, 0, 0, 25);
writeFileSync('lane-' + member + '.end', String(Date.now()));
process.exit(fail ? 7 : 0);
`
  );
  const laneTask = {
    version: 1,
    taskKey: 'ci/workspace-tests/packed-lanes',
    suite: 'ci',
    profile: 'normal',
    input: {
      kind: 'workspace-packed-bin',
      bin: 1,
      members: [
        { name: 'web', dir: 'apps/web', lane: 0 },
        { name: 'cloud-agent-next', dir: 'services/cloud-agent-next', lane: 1 },
      ],
    },
  };
  const resolved = resolveTaskCommand(laneTask);
  assert.equal(resolved.steps[0].lane, undefined, 'install step stays sequential');
  assert.deepEqual(
    resolved.steps.slice(1).map(entry => entry.lane),
    [0, 1],
    'lane tags are preserved in dispatcher steps'
  );
  const savedPackedLaneFail = process.env.PACKED_LANE_FAIL;
  delete process.env.PACKED_LANE_FAIL;
  try {
    const result = await executeTask(laneTask, { cwd: workDir, stream: false });
    assert.equal(result.status, 'success');
    const stamp = (member, kind) =>
      Number(readFileSync(join(workDir, `lane-${member}.${kind}`), 'utf8'));
    const starts = [stamp('web', 'start'), stamp('cloud-agent-next', 'start')];
    const ends = [stamp('web', 'end'), stamp('cloud-agent-next', 'end')];
    assert.ok(
      Math.max(...starts) < Math.min(...ends),
      `lane executions overlap: starts=${starts.join(',')} ends=${ends.join(',')}`
    );
    assert.ok(result.outputTail.includes('lane-step:web'));
    assert.ok(result.outputTail.includes('lane-step:cloud-agent-next'));

    rmSync(join(workDir, 'lane-web.active'), { force: true });
    rmSync(join(workDir, 'lane-cloud-agent-next.active'), { force: true });
    process.env.PACKED_LANE_FAIL = '1';
    const failed = await executeTask(laneTask, { cwd: workDir, stream: false });
    assert.equal(failed.status, 'failure');
    assert.equal(failed.exitCode, 7);
    assert.ok(failed.outputTail.includes('lane-step:web'), 'passing lane output retained');
    assert.ok(
      failed.outputTail.includes('lane-step:cloud-agent-next'),
      'failing lane output retained'
    );
  } finally {
    if (savedPackedLaneFail === undefined) delete process.env.PACKED_LANE_FAIL;
    else process.env.PACKED_LANE_FAIL = savedPackedLaneFail;
  }
});

test('workspace-packed-bin caps packed Jest members with --maxWorkers=2', () => {
  const cwd = join(rootDir, 'packed-jest-workers');
  const writeManifest = (dir, name, testScript) => {
    mkdirSync(join(cwd, dir), { recursive: true });
    writeFileSync(
      join(cwd, dir, 'package.json'),
      `${JSON.stringify({ name, scripts: { test: testScript } }, null, 2)}\n`
    );
  };
  writeManifest('packages/db', '@kilocode/db', 'jest');
  writeManifest('packages/cloud-agent-sdk', '@kilocode/cloud-agent-sdk', 'jest');
  writeManifest('services/ai-attribution', 'cloudflare-ai-attribution', 'jest');
  writeManifest('packages/vitest-pkg', 'vitest-pkg', 'vitest run');
  const resolved = resolveTaskCommand(
    {
      version: 1,
      taskKey: 'ci/workspace-tests/packed-jest',
      suite: 'ci',
      profile: 'normal',
      input: {
        kind: 'workspace-packed-bin',
        bin: 1,
        members: [
          { name: '@kilocode/db', dir: 'packages/db', lane: 0 },
          { name: 'cloudflare-ai-attribution', dir: 'services/ai-attribution', lane: 1 },
          { name: '@kilocode/cloud-agent-sdk', dir: 'packages/cloud-agent-sdk', lane: 0 },
          { name: 'vitest-pkg', dir: 'packages/vitest-pkg', lane: 1 },
        ],
      },
    },
    { cwd, runnerTemp: '/tmp' }
  );
  const steps = resolved.steps.slice(1);
  for (const name of ['@kilocode/db', 'cloudflare-ai-attribution', '@kilocode/cloud-agent-sdk']) {
    const memberStep = steps.find(entry => entry.args.includes(name));
    assert.ok(memberStep, `${name} step exists`);
    assert.ok(memberStep.args.includes('--maxWorkers=2'), `${name} Jest lane is capped at 2`);
  }
  const vitest = steps.find(entry => entry.args.includes('vitest-pkg'));
  assert.ok(vitest, 'vitest member step exists');
  assert.ok(
    !vitest.args.some(arg => arg.startsWith('--maxWorkers=')),
    'non-Jest member gets no --maxWorkers flag'
  );
});

test('packed-bin lane failure aborts sibling lanes promptly', async () => {
  const workDir = join(rootDir, 'packed-lanes-fail-fast');
  mkdirSync(workDir, { recursive: true });
  writeFileSync(
    join(workDir, 'package.json'),
    `${JSON.stringify({ name: 'packed-lanes-fail-fast-fixture', private: true, scripts: {} }, null, 2)}\n`
  );
  writeExecutable(
    join(workDir, 'node_modules/.bin/pnpm'),
    `#!${process.execPath}
const { spawn } = require('node:child_process');
const { existsSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'install') process.exit(0);
const filterIndex = args.indexOf('--filter');
const member = filterIndex === -1 ? 'unknown' : args[filterIndex + 1];
if (member === 'web') {
  console.log('lane-fail');
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 2000;
  while (!existsSync('slow.pid')) {
    if (Date.now() > deadline) process.exit(9);
    Atomics.wait(sleeper, 0, 0, 5);
  }
  setTimeout(() => process.exit(7), 25);
} else {
  spawn(
    process.execPath,
    [
      '-e',
      "const { writeFileSync } = require('node:fs');writeFileSync('grandchild.pid', String(process.pid));process.on('SIGTERM', () => {});setInterval(() => {}, 1000);",
    ],
    { stdio: 'ignore' }
  );
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 2000;
  while (!existsSync('grandchild.pid')) {
    if (Date.now() > deadline) process.exit(9);
    Atomics.wait(sleeper, 0, 0, 5);
  }
  writeFileSync('slow.pid', String(process.pid));
  console.log('lane-slow');
  setTimeout(() => process.exit(0), 10000);
}
`
  );
  const laneTask = {
    version: 1,
    taskKey: 'ci/workspace-tests/packed-lanes-fail-fast',
    suite: 'ci',
    profile: 'normal',
    input: {
      kind: 'workspace-packed-bin',
      bin: 1,
      members: [
        { name: 'web', dir: 'apps/web', lane: 0 },
        { name: 'cloud-agent-next', dir: 'services/cloud-agent-next', lane: 1 },
      ],
    },
  };
  let slowPid = null;
  let grandchildPid = null;
  const waitForPidGone = async (pid, label) => {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (!isLiveProcess(pid)) return;
      await new Promise(resolveWait => setTimeout(resolveWait, 20));
    }
    assert.fail(`${label} ${pid} stayed alive after abort`);
  };
  const started = Date.now();
  try {
    const result = await executeTask(laneTask, { cwd: workDir, stream: false });
    const elapsed = Date.now() - started;
    assert.equal(result.status, 'failure');
    assert.equal(result.exitCode, 7);
    assert.ok(elapsed < 2000, `sibling lane aborted in ${elapsed}ms < 2000ms`);
    assert.ok(result.outputTail.includes('lane-fail'), 'origin failure output retained');
    slowPid = Number(readFileSync(join(workDir, 'slow.pid'), 'utf8'));
    grandchildPid = Number(readFileSync(join(workDir, 'grandchild.pid'), 'utf8'));
    await waitForPidGone(slowPid, 'slow sibling lane process');
    await waitForPidGone(grandchildPid, 'SIGTERM-ignoring grandchild');
  } finally {
    for (const pid of [slowPid, grandchildPid]) {
      if (pid === null) continue;
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // The process may already be gone.
      }
    }
  }
});

test('workspace-packed-bin caps packed Vitest members with per-member VITEST_MAX_WORKERS', () => {
  const resolved = resolveTaskCommand(
    {
      version: 1,
      taskKey: 'ci/workspace-tests/packed-vitest',
      suite: 'ci',
      profile: 'normal',
      input: {
        kind: 'workspace-packed-bin',
        bin: 1,
        members: [
          { name: 'cloudflare-uts', dir: 'services/uts', suite: 'shard-1', lane: 0 },
          { name: 'event-service', dir: 'services/event-service', lane: 1 },
          { name: 'kilo-chat', dir: 'services/kilo-chat', lane: 0 },
        ],
      },
    },
    { cwd: '/workspace/repo', runnerTemp: '/tmp' }
  );
  const steps = resolved.steps.slice(1);
  const stepFor = name => steps.find(entry => entry.args.includes(name));
  const workerdStep = steps.find(
    entry => entry.args.includes('cloudflare-uts') && entry.args.includes('test:workers')
  );
  assert.ok(workerdStep, 'cloudflare-uts Workerd shard step is emitted');
  assert.equal(
    workerdStep.env.VITEST_MAX_WORKERS,
    '2',
    'cloudflare-uts Workerd shards keep their config cap of 2'
  );
  assert.equal(
    stepFor('event-service').env.VITEST_MAX_WORKERS,
    '1',
    'event-service keeps its serial cap of 1'
  );
  assert.equal(
    stepFor('kilo-chat').env.VITEST_MAX_WORKERS,
    '4',
    'normal parallel member uses packedWorkerCap'
  );
  for (let shard = 1; shard <= 8; shard++) {
    const suite = `repo-script-${shard}`;
    const repoScript = resolveTaskCommand(
      {
        version: 1,
        taskKey: `ci/workspace-tests/cloudflare-uts-${suite}`,
        suite: 'ci',
        profile: 'normal',
        input: {
          kind: 'workspace-packed-bin',
          bin: null,
          members: [{ name: 'cloudflare-uts', dir: 'services/uts', suite }],
        },
      },
      { cwd: '/workspace/repo', runnerTemp: '/tmp' }
    );
    const repoScriptStep = repoScript.steps
      .slice(1)
      .find(entry => entry.args.includes(`--shard=${shard}/8`));
    assert.ok(repoScriptStep, `cloudflare-uts ${suite} step is emitted`);
    assert.ok(repoScriptStep.args.includes('vitest.node.config.ts'));
    assert.equal(
      repoScriptStep.env.VITEST_MAX_WORKERS,
      '4',
      `cloudflare-uts ${suite} runs Node without the Workerd cap`
    );
    assert.notEqual(
      repoScriptStep.env.VITEST_MAX_WORKERS,
      '2',
      `cloudflare-uts ${suite} is not capped to 2`
    );
  }
  const notificationsNode = resolveTaskCommand(
    {
      version: 1,
      taskKey: 'ci/workspace-tests/notifications-node',
      suite: 'ci',
      profile: 'normal',
      input: {
        kind: 'workspace-packed-bin',
        bin: 1,
        members: [{ name: 'notifications', dir: 'services/notifications', suite: 'node', lane: 0 }],
      },
    },
    { cwd: repoRoot, runnerTemp: '/tmp' }
  )
    .steps.slice(1)
    .find(entry => entry.args.includes('notifications'));
  assert.ok(notificationsNode, 'notifications node step is emitted');
  assert.ok(notificationsNode.args.includes('vitest.node.config.ts'));
  assert.equal(notificationsNode.env.VITEST_MAX_WORKERS, '1');
});

test('workspace-packed-bin honors stricter caller worker overrides', () => {
  const savedVitest = process.env.VITEST_MAX_WORKERS;
  const savedJest = process.env.JEST_MAX_WORKERS;
  const task = members => ({
    version: 1,
    taskKey: 'ci/workspace-tests/packed-worker-overrides',
    suite: 'ci',
    profile: 'normal',
    input: { kind: 'workspace-packed-bin', bin: 1, members },
  });
  const vitestCaps = () => {
    const resolved = resolveTaskCommand(
      task([
        { name: 'cloudflare-uts', dir: 'services/uts', suite: 'shard-1', lane: 0 },
        { name: 'kilo-chat', dir: 'services/kilo-chat', lane: 0 },
      ]),
      { cwd: repoRoot, runnerTemp: '/tmp' }
    );
    const steps = resolved.steps.slice(1);
    return {
      uts: steps.find(entry => entry.args.includes('test:workers')).env.VITEST_MAX_WORKERS,
      kiloChat: steps.find(entry => entry.args.includes('kilo-chat')).env.VITEST_MAX_WORKERS,
    };
  };
  const jestMaxWorkers = () => {
    const resolved = resolveTaskCommand(task([{ name: '@kilocode/db', dir: 'packages/db' }]), {
      cwd: repoRoot,
      runnerTemp: '/tmp',
    });
    const step = resolved.steps.slice(1).find(entry => entry.args.includes('@kilocode/db'));
    return step.args.find(arg => arg.startsWith('--maxWorkers='));
  };
  try {
    delete process.env.VITEST_MAX_WORKERS;
    delete process.env.JEST_MAX_WORKERS;
    assert.deepEqual(vitestCaps(), { uts: '2', kiloChat: '4' });
    assert.equal(jestMaxWorkers(), '--maxWorkers=2');

    process.env.VITEST_MAX_WORKERS = '1';
    assert.deepEqual(
      vitestCaps(),
      { uts: '1', kiloChat: '1' },
      'stricter Vitest override is honored'
    );
    process.env.VITEST_MAX_WORKERS = '16';
    assert.deepEqual(
      vitestCaps(),
      { uts: '2', kiloChat: '4' },
      'looser Vitest override stays capped to packedWorkerCap'
    );
    process.env.VITEST_MAX_WORKERS = 'nope';
    assert.deepEqual(
      vitestCaps(),
      { uts: '2', kiloChat: '4' },
      'invalid Vitest override is ignored'
    );

    process.env.JEST_MAX_WORKERS = '1';
    assert.equal(jestMaxWorkers(), '--maxWorkers=1', 'stricter Jest override is honored');
    process.env.JEST_MAX_WORKERS = '8';
    assert.equal(jestMaxWorkers(), '--maxWorkers=2', 'looser Jest override stays capped at 2');
    process.env.JEST_MAX_WORKERS = 'nope';
    assert.equal(jestMaxWorkers(), '--maxWorkers=2', 'invalid Jest override is ignored');
  } finally {
    if (savedVitest === undefined) delete process.env.VITEST_MAX_WORKERS;
    else process.env.VITEST_MAX_WORKERS = savedVitest;
    if (savedJest === undefined) delete process.env.JEST_MAX_WORKERS;
    else process.env.JEST_MAX_WORKERS = savedJest;
  }
});

test('packed-bin lanes share one signal handler and kill every lane group', async () => {
  const workDir = join(rootDir, 'packed-lanes-signal');
  mkdirSync(workDir, { recursive: true });
  writeFileSync(
    join(workDir, 'package.json'),
    `${JSON.stringify({ name: 'packed-lanes-signal-fixture', private: true, scripts: {} }, null, 2)}\n`
  );
  writeExecutable(
    join(workDir, 'node_modules/.bin/pnpm'),
    `#!${process.execPath}
const { appendFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'install') process.exit(0);
const filterIndex = args.indexOf('--filter');
const member = filterIndex === -1 ? 'unknown' : args[filterIndex + 1];
writeFileSync('lane-' + member + '.pid', String(process.pid));
process.on('SIGTERM', () => {
  appendFileSync('signal.log', member + '\\n');
});
writeFileSync('lane-' + member + '.ready', '');
setInterval(() => {}, 1000);
`
  );
  const resultPath = join(workDir, 'result.json');
  const child = spawn(process.execPath, [taskScript, '--result-out', resultPath], {
    cwd: workDir,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.end(
    JSON.stringify({
      version: 1,
      taskKey: 'ci/workspace-tests/packed-lanes-signal',
      suite: 'ci',
      profile: 'normal',
      input: {
        kind: 'workspace-packed-bin',
        bin: 1,
        members: [
          { name: 'web', dir: 'apps/web', lane: 0 },
          { name: 'cloud-agent-next', dir: 'services/cloud-agent-next', lane: 1 },
        ],
      },
    })
  );
  const exit = new Promise(resolveExit =>
    child.on('exit', (code, signal) => resolveExit({ code, signal }))
  );
  const waitFor = async (predicate, timeoutMs, label) => {
    const started = Date.now();
    while (Date.now() - started <= timeoutMs) {
      if (predicate()) return;
      await new Promise(resolveWait => setTimeout(resolveWait, 20));
    }
    throw new Error(`timed out waiting for ${label}`);
  };
  const withTimeout = (promise, timeoutMs, label) =>
    Promise.race([
      promise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), timeoutMs)
      ),
    ]);
  const killPid = pid => {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // The process may already be gone.
    }
  };
  let pids = [];
  try {
    await waitFor(
      () =>
        existsSync(join(workDir, 'lane-web.ready')) &&
        existsSync(join(workDir, 'lane-cloud-agent-next.ready')),
      4000,
      'packed lanes ready'
    );
    pids = ['web', 'cloud-agent-next'].map(member =>
      Number(readFileSync(join(workDir, `lane-${member}.pid`), 'utf8'))
    );
    const started = Date.now();
    child.kill('SIGTERM');
    await waitFor(
      () => {
        const logPath = join(workDir, 'signal.log');
        if (!existsSync(logPath)) return false;
        const log = readFileSync(logPath, 'utf8');
        return log.includes('web\n') && log.includes('cloud-agent-next\n');
      },
      2000,
      'both lanes received SIGTERM'
    );
    const exitInfo = await withTimeout(exit, 4000, 'packed lanes exit');
    assert.equal(exitInfo.code, 143);
    assert.ok(Date.now() - started < 2500, 'shared handler escalates bounded');
    await waitFor(() => pids.every(pid => !isLiveProcess(pid)), 3000, 'both lane groups killed');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    for (const pid of pids) killPid(pid);
  }
});

test('web-test shard tasks default JEST_MAX_WORKERS to 6 and honor caller overrides', () => {
  const savedJest = process.env.JEST_MAX_WORKERS;
  const taskFor = input => ({
    version: 1,
    taskKey: 'ci/web-test-shard',
    suite: 'ci',
    profile: 'postgres',
    input,
  });
  const resolvedWorkers = input =>
    resolveTaskCommand(taskFor(input), { cwd: '/workspace/repo', runnerTemp: '/tmp' }).steps.at(-1)
      .env.JEST_MAX_WORKERS;
  try {
    delete process.env.JEST_MAX_WORKERS;
    assert.equal(
      resolvedWorkers({ kind: 'web-test-shard', mode: 'full', shard: 1, shardTotal: 96 }),
      '6',
      'full web shard caps Jest workers to the 8-vCPU container cgroup'
    );
    assert.equal(
      resolvedWorkers({
        kind: 'web-test-shard',
        mode: 'related',
        files: ['apps/web/src/example.test.ts'],
        shard: 1,
        shardTotal: 1,
      }),
      '6',
      'related web shard caps Jest workers to 6'
    );
    process.env.JEST_MAX_WORKERS = '3';
    assert.equal(
      resolvedWorkers({ kind: 'web-test-shard', mode: 'full', shard: 2, shardTotal: 96 }),
      '3',
      'caller-provided worker count is honored'
    );
  } finally {
    if (savedJest === undefined) delete process.env.JEST_MAX_WORKERS;
    else process.env.JEST_MAX_WORKERS = savedJest;
  }
});

test('executeTask defaults JEST workers to 4 while mobile Vitest shards get VITEST_MAX_WORKERS', async () => {
  const workDir = join(rootDir, 'worker-defaults');
  mkdirSync(workDir, { recursive: true });
  writeFileSync(
    join(workDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'worker-defaults-fixture',
        private: true,
        scripts: { 'format:check': 'node env.js' },
      },
      null,
      2
    )}\n`
  );
  writeFileSync(
    join(workDir, 'env.js'),
    [
      'console.log(',
      '  JSON.stringify({',
      '    jest: process.env.JEST_MAX_WORKERS ?? null,',
      '    vitest: process.env.VITEST_MAX_WORKERS ?? null,',
      '  })',
      ');',
      '',
    ].join('\n')
  );
  writeExecutable(
    join(workDir, 'node_modules/.bin/pnpm'),
    `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'install') process.exit(0);
const runIndex = args.indexOf('run');
if (runIndex === -1) process.exit(0);
const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
const result = spawnSync(manifest.scripts[args[runIndex + 1]], { shell: true, stdio: 'inherit' });
process.exit(result.status ?? 1);
`
  );
  const savedJest = process.env.JEST_MAX_WORKERS;
  const savedVitest = process.env.VITEST_MAX_WORKERS;
  delete process.env.JEST_MAX_WORKERS;
  delete process.env.VITEST_MAX_WORKERS;
  const readWorkers = async () => {
    const result = await executeTask(installTask({ kind: 'format-check' }), {
      cwd: workDir,
      stream: false,
    });
    assert.equal(result.status, 'success');
    return JSON.parse(result.outputTail.trim().split('\n').at(-1));
  };
  try {
    assert.deepEqual(await readWorkers(), { jest: '4', vitest: null });
    process.env.JEST_MAX_WORKERS = '7';
    assert.deepEqual(await readWorkers(), { jest: '7', vitest: null });
    const mobileTask = installTask({ kind: 'mobile-test-shard', shard: 1, total: 24 });
    const mobileDefault = resolveTaskCommand(mobileTask);
    for (const step of mobileDefault.steps.slice(1)) {
      assert.equal(step.env.VITEST_MAX_WORKERS, '4', `${step.command} gets VITEST_MAX_WORKERS=4`);
    }
    process.env.VITEST_MAX_WORKERS = '3';
    const mobileOverride = resolveTaskCommand(mobileTask);
    for (const step of mobileOverride.steps.slice(1)) {
      assert.equal(step.env.VITEST_MAX_WORKERS, '3', `${step.command} honors caller override`);
    }
    delete process.env.VITEST_MAX_WORKERS;
  } finally {
    if (savedJest === undefined) delete process.env.JEST_MAX_WORKERS;
    else process.env.JEST_MAX_WORKERS = savedJest;
    if (savedVitest === undefined) delete process.env.VITEST_MAX_WORKERS;
    else process.env.VITEST_MAX_WORKERS = savedVitest;
  }
  const dbTask = resolveTaskCommand(
    installTask({ kind: 'test-scripts-db', suite: 'worker-utils' })
  );
  assert.equal(dbTask.steps.at(-1).env.JEST_MAX_WORKERS, '2', 'stricter per-task pin survives');
});

function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex');
}

function distCacheKeyFor(workDir, sourcePath) {
  return sha256Text(readFileSync(join(workDir, sourcePath), 'utf8'));
}

function writeDistCacheEntry(cacheDir, namespace, key, files, options = {}) {
  const entryDir = join(cacheDir, namespace, key);
  const distDir = join(entryDir, 'dist');
  mkdirSync(distDir, { recursive: true });
  writeFileSync(join(entryDir, '.ready'), '');
  const lines = [];
  for (const [rel, content] of Object.entries(files)) {
    const target = join(distDir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
    lines.push(`${sha256Text(content)}  ./${rel}`);
  }
  lines.sort();
  writeFileSync(join(entryDir, 'manifest.sha256'), options.manifest ?? `${lines.join('\n')}\n`);
  return { entryDir, distDir };
}

function makeDistCacheWorkDir(name) {
  const workDir = join(rootDir, name);
  const write = (rel, body) => {
    const target = join(workDir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
  };
  write('packages/harness-sdk/src/index.ts', 'export const sdk = 1;\n');
  write('packages/trpc/src/index.ts', 'export const trpc = 1;\n');
  write('scripts/build-key-inputs.mjs', '// fixture\n');
  write('scripts/changed-dependencies.mjs', '// fixture\n');
  write('scripts/validate.mjs', '// fixture\n');
  for (const [scriptPath, sourcePath] of [
    ['scripts/harness-sdk-build-key.mjs', 'packages/harness-sdk/src/index.ts'],
    ['scripts/trpc-declaration-key.mjs', 'packages/trpc/src/index.ts'],
  ]) {
    write(
      scriptPath,
      [
        "import { createHash } from 'node:crypto';",
        "import { readFileSync } from 'node:fs';",
        `const key = createHash('sha256').update(readFileSync(${JSON.stringify(
          sourcePath
        )})).digest('hex');`,
        'console.log(`key=${key}`);',
        '',
      ].join('\n')
    );
  }
  write(
    'build.mjs',
    [
      "import { mkdirSync, writeFileSync } from 'node:fs';",
      "const args = JSON.parse(process.env.FAKE_PNPM_ARGS || '[]');",
      "const filterIndex = args.indexOf('--filter');",
      "const pkg = filterIndex === -1 ? '@kilocode/trpc' : args[filterIndex + 1];",
      "const dir = pkg === '@kilocode/trpc' ? 'packages/trpc/dist' : 'packages/harness-sdk/dist';",
      'mkdirSync(dir, { recursive: true });',
      'writeFileSync(`${dir}/built.txt`, pkg);',
      'console.log(`built:${pkg}`);',
      '',
    ].join('\n')
  );
  write(
    'package.json',
    `${JSON.stringify(
      {
        name: `${name}-fixture`,
        private: true,
        type: 'module',
        scripts: {
          build: 'node build.mjs',
          'check:unused': 'node -e "console.log(\'check:unused ran\')"',
        },
      },
      null,
      2
    )}\n`
  );
  const lintScript = join(workDir, 'scripts', 'lint-all.sh');
  mkdirSync(dirname(lintScript), { recursive: true });
  writeFileSync(lintScript, '#!/usr/bin/env bash\necho "lint-all:$*"\n');
  chmodSync(lintScript, 0o755);
  return workDir;
}

async function captureStderr(callback) {
  const chunks = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => {
    chunks.push(String(chunk));
    return origWrite(chunk, ...rest);
  };
  try {
    const result = await callback();
    return { result, stderr: chunks.join('') };
  } finally {
    process.stderr.write = origWrite;
  }
}

function assertNoDistStaging(workDir, pkgDir, label) {
  assert.ok(
    readdirSync(join(workDir, pkgDir)).every(entry => !entry.startsWith('.dist-')),
    `${label}: restore staging and backup directories are cleaned up`
  );
}

test('tryRestorePrewarmedDist verifies and restores harness-sdk and trpc dist caches', () => {
  const cacheDir = join(rootDir, 'prewarmed-dist-helper-cache');
  mkdirSync(cacheDir, { recursive: true });
  const workDir = makeDistCacheWorkDir('prewarmed-dist-helper-work');
  const harnessKey = distCacheKeyFor(workDir, 'packages/harness-sdk/src/index.ts');
  writeDistCacheEntry(cacheDir, 'harness-sdk-dist', harnessKey, {
    'index.js': 'export const sdk = 1;\n',
    'index.d.ts': 'export declare const sdk: number;\n',
    'chunks/a.js': 'export const chunk = true;\n',
  });
  const harnessDist = join(workDir, 'packages/harness-sdk/dist');
  mkdirSync(harnessDist, { recursive: true });
  writeFileSync(join(harnessDist, 'stale.js'), 'stale\n');
  const harnessResult = tryRestorePrewarmedDist({
    cacheDir,
    namespace: 'harness-sdk-dist',
    keyScript: 'scripts/harness-sdk-build-key.mjs',
    workDir,
    policyRoot: workDir,
    targetRelDir: 'packages/harness-sdk/dist',
    requiredEntries: ['index.js', 'index.d.ts'],
  });
  assert.equal(harnessResult.hit, true);
  assert.equal(harnessResult.key, harnessKey);
  assert.equal(readFileSync(join(harnessDist, 'index.js'), 'utf8'), 'export const sdk = 1;\n');
  assert.equal(
    readFileSync(join(harnessDist, 'index.d.ts'), 'utf8'),
    'export declare const sdk: number;\n'
  );
  assert.equal(
    readFileSync(join(harnessDist, 'chunks/a.js'), 'utf8'),
    'export const chunk = true;\n'
  );
  assert.equal(existsSync(join(harnessDist, 'stale.js')), false, 'restore replaces old dist');
  assertNoDistStaging(workDir, 'packages/harness-sdk', 'harness hit');

  const trpcKey = distCacheKeyFor(workDir, 'packages/trpc/src/index.ts');
  writeDistCacheEntry(cacheDir, 'trpc-dist', trpcKey, {
    'index.js': 'export {};\n',
    'index.d.ts': 'export declare const api: unknown;\n',
    'mobile.d.ts': 'export declare const mobile: unknown;\n',
  });
  const trpcResult = tryRestorePrewarmedDist({
    cacheDir,
    namespace: 'trpc-dist',
    keyScript: 'scripts/trpc-declaration-key.mjs',
    workDir,
    policyRoot: workDir,
    targetRelDir: 'packages/trpc/dist',
    requiredEntries: ['index.d.ts', 'mobile.d.ts'],
  });
  assert.equal(trpcResult.hit, true);
  assert.equal(trpcResult.key, trpcKey);
  const trpcDist = join(workDir, 'packages/trpc/dist');
  assert.equal(
    readFileSync(join(trpcDist, 'index.d.ts'), 'utf8'),
    'export declare const api: unknown;\n'
  );
  assert.equal(
    readFileSync(join(trpcDist, 'mobile.d.ts'), 'utf8'),
    'export declare const mobile: unknown;\n'
  );
  assert.equal(readFileSync(join(trpcDist, 'index.js'), 'utf8'), 'export {};\n');
  assertNoDistStaging(workDir, 'packages/trpc', 'trpc hit');
});

test('tryRestorePrewarmedDist rejects corrupted or unsafe dist cache entries', () => {
  const workDir = makeDistCacheWorkDir('prewarmed-dist-invalid-work');
  const key = distCacheKeyFor(workDir, 'packages/harness-sdk/src/index.ts');
  const targetDir = join(workDir, 'packages/harness-sdk/dist');
  const baseFiles = {
    'index.js': 'export const sdk = 1;\n',
    'index.d.ts': 'export declare const sdk: number;\n',
  };
  let caseIndex = 0;
  const withEntry = (files, setup, check) => {
    const cacheDir = join(rootDir, `prewarmed-dist-invalid-cache-${caseIndex++}`);
    mkdirSync(cacheDir, { recursive: true });
    const entry = writeDistCacheEntry(cacheDir, 'harness-sdk-dist', key, files);
    if (setup) setup({ cacheDir, ...entry });
    rmSync(targetDir, { recursive: true, force: true });
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, 'existing.js'), 'existing\n');
    const spec = {
      cacheDir,
      namespace: 'harness-sdk-dist',
      keyScript: 'scripts/harness-sdk-build-key.mjs',
      workDir,
      policyRoot: workDir,
      targetRelDir: 'packages/harness-sdk/dist',
      requiredEntries: ['index.js', 'index.d.ts'],
    };
    check(spec);
    assert.equal(
      readFileSync(join(targetDir, 'existing.js'), 'utf8'),
      'existing\n',
      'failed restore leaves an existing dist untouched'
    );
    assert.equal(existsSync(join(targetDir, 'index.js')), false);
    assertNoDistStaging(workDir, 'packages/harness-sdk', `invalid case ${caseIndex}`);
  };

  withEntry(
    baseFiles,
    ({ distDir }) => writeFileSync(join(distDir, 'index.js'), 'tampered\n'),
    spec => assert.throws(() => tryRestorePrewarmedDist(spec), /hash mismatch for index\.js/)
  );
  withEntry(
    baseFiles,
    ({ distDir }) => writeFileSync(join(distDir, 'extra.js'), 'extra\n'),
    spec => assert.throws(() => tryRestorePrewarmedDist(spec), /unlisted dist file extra\.js/)
  );
  withEntry({ 'index.js': baseFiles['index.js'] }, undefined, spec =>
    assert.throws(() => tryRestorePrewarmedDist(spec), /missing required dist entry index\.d\.ts/)
  );
  withEntry(
    baseFiles,
    ({ distDir }) => rmSync(join(distDir, 'index.d.ts')),
    spec => assert.throws(() => tryRestorePrewarmedDist(spec), /missing dist file index\.d\.ts/)
  );
  withEntry(
    baseFiles,
    ({ distDir }) => {
      const outside = join(rootDir, 'prewarmed-dist-outside.txt');
      writeFileSync(outside, 'outside\n');
      symlinkSync(outside, join(distDir, 'link.js'));
    },
    spec => assert.throws(() => tryRestorePrewarmedDist(spec), /symlink/)
  );
  withEntry(
    baseFiles,
    ({ entryDir }) => rmSync(join(entryDir, '.ready')),
    spec => {
      assert.deepEqual(tryRestorePrewarmedDist(spec), { hit: false, key, reason: 'not-ready' });
    }
  );
  withEntry(
    baseFiles,
    ({ entryDir }) => writeFileSync(join(entryDir, 'manifest.sha256'), 'not-a-manifest\n'),
    spec => assert.throws(() => tryRestorePrewarmedDist(spec), /manifest line is malformed/)
  );
  withEntry(
    baseFiles,
    ({ entryDir, distDir }) => {
      const line = `${sha256Text(baseFiles['index.js'])}  ./index.js`;
      writeFileSync(join(entryDir, 'manifest.sha256'), `${line}\n${line}\n`);
      rmSync(join(distDir, 'index.d.ts'));
    },
    spec => assert.throws(() => tryRestorePrewarmedDist(spec), /twice/)
  );
  withEntry(
    baseFiles,
    ({ entryDir }) => {
      writeFileSync(
        join(entryDir, 'manifest.sha256'),
        `${sha256Text(baseFiles['index.js'])}  ../index.js\n`
      );
    },
    spec => assert.throws(() => tryRestorePrewarmedDist(spec), /manifest path is unsafe/)
  );
  withEntry(
    baseFiles,
    ({ distDir }) => truncateSync(join(distDir, 'index.js'), 32 * 1024 * 1024 + 1),
    spec =>
      assert.throws(
        () => tryRestorePrewarmedDist(spec),
        /cached dist file index\.js exceeds 33554432 bytes/
      )
  );
  withEntry(
    {
      'a.js': baseFiles['index.js'],
      'b.js': baseFiles['index.js'],
      'c.js': baseFiles['index.js'],
      'd.js': baseFiles['index.js'],
      'e.js': baseFiles['index.js'],
      'index.d.ts': baseFiles['index.d.ts'],
    },
    ({ distDir }) => {
      for (const name of ['a.js', 'b.js', 'c.js', 'd.js', 'e.js']) {
        truncateSync(join(distDir, name), 32 * 1024 * 1024);
      }
    },
    spec =>
      assert.throws(() => tryRestorePrewarmedDist(spec), /cached dist exceeds 134217728 bytes/)
  );

  const symlinkCacheDir = join(rootDir, 'prewarmed-dist-invalid-namespace-cache');
  mkdirSync(symlinkCacheDir, { recursive: true });
  const outsideNamespace = join(rootDir, 'prewarmed-dist-invalid-namespace-outside');
  mkdirSync(outsideNamespace, { recursive: true });
  symlinkSync(outsideNamespace, join(symlinkCacheDir, 'harness-sdk-dist'), 'dir');
  assert.throws(
    () =>
      tryRestorePrewarmedDist({
        cacheDir: symlinkCacheDir,
        namespace: 'harness-sdk-dist',
        keyScript: 'scripts/harness-sdk-build-key.mjs',
        workDir,
        policyRoot: workDir,
        targetRelDir: 'packages/harness-sdk/dist',
        requiredEntries: ['index.js', 'index.d.ts'],
      }),
    /not a real directory/
  );

  const entrySymlinkCacheDir = join(rootDir, 'prewarmed-dist-invalid-entry-cache');
  mkdirSync(join(entrySymlinkCacheDir, 'harness-sdk-dist'), { recursive: true });
  const outsideEntry = join(rootDir, 'prewarmed-dist-invalid-entry-outside');
  writeDistCacheEntry(outsideEntry, 'harness-sdk-dist', key, baseFiles);
  symlinkSync(
    join(outsideEntry, 'harness-sdk-dist', key),
    join(entrySymlinkCacheDir, 'harness-sdk-dist', key),
    'dir'
  );
  assert.throws(
    () =>
      tryRestorePrewarmedDist({
        cacheDir: entrySymlinkCacheDir,
        namespace: 'harness-sdk-dist',
        keyScript: 'scripts/harness-sdk-build-key.mjs',
        workDir,
        policyRoot: workDir,
        targetRelDir: 'packages/harness-sdk/dist',
        requiredEntries: ['index.js', 'index.d.ts'],
      }),
    /not a real directory/
  );
});

test('executeTask restores prewarmed harness-sdk dist and skips the build on a cache hit', async () => {
  const workDir = makeDistCacheWorkDir('prewarmed-dist-exec-hit');
  const cacheDir = join(rootDir, 'prewarmed-dist-exec-hit-cache');
  mkdirSync(cacheDir, { recursive: true });
  const key = distCacheKeyFor(workDir, 'packages/harness-sdk/src/index.ts');
  writeDistCacheEntry(cacheDir, 'harness-sdk-dist', key, {
    'index.js': 'export const sdk = 1;\n',
    'index.d.ts': 'export declare const sdk: number;\n',
    'chunks/a.js': 'export const chunk = true;\n',
  });
  const cacheBefore = readdirSync(join(cacheDir, 'harness-sdk-dist', key, 'dist')).sort();
  const { result, stderr } = await captureStderr(() =>
    withPluginCacheEnv(cacheDir, () =>
      executeTask(installTask({ kind: 'mobile-check-unused' }), {
        cwd: workDir,
        stream: false,
        policyRoot: workDir,
      })
    )
  );
  assert.equal(result.status, 'success');
  assert.ok(result.outputTail.includes('check:unused ran'));
  assert.ok(
    !result.outputTail.includes('built:@kilocode/harness-sdk'),
    'cache hit skips the harness-sdk build'
  );
  assert.ok(
    stderr.includes(
      `kwf-task: prewarmed dist cache: hit namespace=harness-sdk-dist key=${key.slice(0, 12)}`
    )
  );
  const distDir = join(workDir, 'packages/harness-sdk/dist');
  assert.equal(readFileSync(join(distDir, 'index.js'), 'utf8'), 'export const sdk = 1;\n');
  assert.equal(readFileSync(join(distDir, 'chunks/a.js'), 'utf8'), 'export const chunk = true;\n');
  assert.deepEqual(
    readdirSync(join(cacheDir, 'harness-sdk-dist', key, 'dist')).sort(),
    cacheBefore,
    'restore never writes to the host cache'
  );
  assertNoDistStaging(workDir, 'packages/harness-sdk', 'executeTask hit');
});

test('executeTask restores trpc-dist independently from harness-sdk-dist', async () => {
  const workDir = makeDistCacheWorkDir('prewarmed-dist-trpc-hit');
  const cacheDir = join(rootDir, 'prewarmed-dist-trpc-hit-cache');
  mkdirSync(cacheDir, { recursive: true });
  const trpcKey = distCacheKeyFor(workDir, 'packages/trpc/src/index.ts');
  writeDistCacheEntry(cacheDir, 'trpc-dist', trpcKey, {
    'index.js': 'export {};\n',
    'index.d.ts': 'export declare const api: unknown;\n',
    'mobile.d.ts': 'export declare const mobile: unknown;\n',
  });
  const trpcTask = installTask({
    kind: 'lint-group',
    group: 'trpc',
    affected: affectedFixture,
  });
  const hit = await captureStderr(() =>
    withPluginCacheEnv(cacheDir, () =>
      executeTask(trpcTask, { cwd: workDir, stream: false, policyRoot: workDir })
    )
  );
  assert.equal(hit.result.status, 'success');
  assert.ok(hit.result.outputTail.includes('lint-all:--group trpc'));
  assert.ok(!hit.result.outputTail.includes('built:@kilocode/trpc'));
  assert.ok(
    hit.stderr.includes(
      `kwf-task: prewarmed dist cache: hit namespace=trpc-dist key=${trpcKey.slice(0, 12)}`
    )
  );
  assert.ok(
    hit.stderr.includes('kwf-task: prewarmed dist cache: miss namespace=harness-sdk-dist'),
    'harness-sdk miss still builds while trpc is restored'
  );
  assert.ok(hit.result.outputTail.includes('built:@kilocode/harness-sdk'));
  assert.equal(
    readFileSync(join(workDir, 'packages/trpc/dist/mobile.d.ts'), 'utf8'),
    'export declare const mobile: unknown;\n'
  );
  assert.equal(
    readFileSync(join(workDir, 'packages/harness-sdk/dist/built.txt'), 'utf8'),
    '@kilocode/harness-sdk'
  );

  const secondWorkDir = makeDistCacheWorkDir('prewarmed-dist-both-hit');
  const secondCacheDir = join(rootDir, 'prewarmed-dist-both-hit-cache');
  mkdirSync(secondCacheDir, { recursive: true });
  const secondTrpcKey = distCacheKeyFor(secondWorkDir, 'packages/trpc/src/index.ts');
  const secondHarnessKey = distCacheKeyFor(secondWorkDir, 'packages/harness-sdk/src/index.ts');
  writeDistCacheEntry(secondCacheDir, 'trpc-dist', secondTrpcKey, {
    'index.js': 'export {};\n',
    'index.d.ts': 'export declare const api: unknown;\n',
    'mobile.d.ts': 'export declare const mobile: unknown;\n',
  });
  writeDistCacheEntry(secondCacheDir, 'harness-sdk-dist', secondHarnessKey, {
    'index.js': 'export const sdk = 1;\n',
    'index.d.ts': 'export declare const sdk: number;\n',
  });
  const both = await captureStderr(() =>
    withPluginCacheEnv(secondCacheDir, () =>
      executeTask(trpcTask, {
        cwd: secondWorkDir,
        stream: false,
        policyRoot: secondWorkDir,
      })
    )
  );
  assert.equal(both.result.status, 'success');
  assert.ok(both.result.outputTail.includes('lint-all:--group trpc'));
  assert.ok(!both.result.outputTail.includes('built:@kilocode/trpc'));
  assert.ok(!both.result.outputTail.includes('built:@kilocode/harness-sdk'));
  assert.ok(
    both.stderr.includes(
      `kwf-task: prewarmed dist cache: hit namespace=trpc-dist key=${secondTrpcKey.slice(0, 12)}`
    )
  );
  assert.ok(
    both.stderr.includes(
      `kwf-task: prewarmed dist cache: hit namespace=harness-sdk-dist key=${secondHarnessKey.slice(
        0,
        12
      )}`
    )
  );
});

test('executeTask falls back to normal builds on every invalid prewarmed dist cache condition', async () => {
  const baseFiles = {
    'index.js': 'cached sdk\n',
    'index.d.ts': 'export declare const sdk: number;\n',
  };
  const scenarios = [
    [
      'tampered byte',
      ({ distDir }) => writeFileSync(join(distDir, 'index.js'), 'tampered\n'),
      /miss namespace=harness-sdk-dist[^\n]*hash mismatch for index\.js/,
    ],
    [
      'extra unlisted file',
      ({ distDir }) => writeFileSync(join(distDir, 'extra.js'), 'extra\n'),
      /miss namespace=harness-sdk-dist[^\n]*unlisted dist file extra\.js/,
    ],
    [
      'missing required entry',
      ({ entryDir, distDir }) => {
        rmSync(join(distDir, 'index.d.ts'));
        writeFileSync(
          join(entryDir, 'manifest.sha256'),
          `${sha256Text(baseFiles['index.js'])}  ./index.js\n`
        );
      },
      /miss namespace=harness-sdk-dist[^\n]*missing required dist entry index\.d\.ts/,
    ],
    [
      'symlink inside dist',
      ({ distDir }) => {
        const outside = join(rootDir, 'prewarmed-dist-fallback-outside.txt');
        writeFileSync(outside, 'outside\n');
        symlinkSync(outside, join(distDir, 'link.js'));
      },
      /miss namespace=harness-sdk-dist[^\n]*symlink/,
    ],
    [
      'missing .ready',
      ({ entryDir }) => rmSync(join(entryDir, '.ready')),
      /miss namespace=harness-sdk-dist[^\n]*reason=not-ready/,
    ],
    [
      'malformed manifest',
      ({ entryDir }) => writeFileSync(join(entryDir, 'manifest.sha256'), 'bad line\n'),
      /miss namespace=harness-sdk-dist[^\n]*manifest line is malformed/,
    ],
    [
      'manifest missing file',
      ({ distDir }) => rmSync(join(distDir, 'index.d.ts')),
      /miss namespace=harness-sdk-dist[^\n]*missing dist file index\.d\.ts/,
    ],
    [
      'oversized cached dist file',
      ({ distDir }) => truncateSync(join(distDir, 'index.js'), 32 * 1024 * 1024 + 1),
      /miss namespace=harness-sdk-dist[^\n]*exceeds 33554432 bytes/,
    ],
    [
      'key mismatch after source change',
      ({ workDir }) =>
        writeFileSync(
          join(workDir, 'packages/harness-sdk/src/index.ts'),
          'export const sdk = 2;\n'
        ),
      /miss namespace=harness-sdk-dist[^\n]*reason=entry-missing/,
    ],
  ];
  for (const [index, [label, prepare, stderrPattern]] of scenarios.entries()) {
    const workDir = makeDistCacheWorkDir(`prewarmed-dist-fallback-work-${index}`);
    const cacheDir = join(rootDir, `prewarmed-dist-fallback-cache-${index}`);
    mkdirSync(cacheDir, { recursive: true });
    const key = distCacheKeyFor(workDir, 'packages/harness-sdk/src/index.ts');
    const entry = writeDistCacheEntry(cacheDir, 'harness-sdk-dist', key, baseFiles);
    prepare({ workDir, cacheDir, key, entryDir: entry.entryDir, distDir: entry.distDir });
    const { result, stderr } = await captureStderr(() =>
      withPluginCacheEnv(cacheDir, () =>
        executeTask(installTask({ kind: 'mobile-check-unused' }), {
          cwd: workDir,
          stream: false,
          policyRoot: workDir,
        })
      )
    );
    assert.equal(result.status, 'success', `${label}: task succeeds via fallback build`);
    assert.ok(
      result.outputTail.includes('built:@kilocode/harness-sdk'),
      `${label}: normal build runs`
    );
    assert.ok(result.outputTail.includes('check:unused ran'), `${label}: later step still runs`);
    assert.match(stderr, stderrPattern, `${label}: logs cache miss reason`);
    const distDir = join(workDir, 'packages/harness-sdk/dist');
    assert.equal(existsSync(join(distDir, 'built.txt')), true, `${label}: build output exists`);
    assert.equal(
      existsSync(join(distDir, 'index.js')),
      false,
      `${label}: rejected cache dist is not restored`
    );
    assertNoDistStaging(workDir, 'packages/harness-sdk', label);
  }
});

test('tryRestorePrewarmedDist requires the workDir key script closure to match policyRoot', () => {
  const cacheDir = join(rootDir, 'prewarmed-dist-policy-root-cache');
  mkdirSync(cacheDir, { recursive: true });
  const workDir = makeDistCacheWorkDir('prewarmed-dist-policy-root-work');
  const policyRoot = join(rootDir, 'prewarmed-dist-policy-root');
  mkdirSync(join(policyRoot, 'scripts'), { recursive: true });
  const key = distCacheKeyFor(workDir, 'packages/harness-sdk/src/index.ts');
  writeDistCacheEntry(cacheDir, 'harness-sdk-dist', key, {
    'index.js': 'export const sdk = 1;\n',
    'index.d.ts': 'export declare const sdk: number;\n',
  });
  const trustedScript = [
    "import { createHash } from 'node:crypto';",
    "import { readFileSync } from 'node:fs';",
    "const key = createHash('sha256').update(readFileSync('packages/harness-sdk/src/index.ts')).digest('hex');",
    'console.log(`key=${key}`);',
    '',
  ].join('\n');
  for (const [file, body] of [
    ['harness-sdk-build-key.mjs', trustedScript],
    ['build-key-inputs.mjs', '// fixture\n'],
    ['changed-dependencies.mjs', '// fixture\n'],
  ]) {
    writeFileSync(join(policyRoot, 'scripts', file), body);
  }
  const untrustedMarker = join(rootDir, 'untrusted-key-script-ran.marker');
  writeFileSync(
    join(workDir, 'scripts', 'harness-sdk-build-key.mjs'),
    [
      "import { writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(untrustedMarker)}, 'ran');`,
      `console.log('key=${'d'.repeat(64)}');`,
      '',
    ].join('\n')
  );
  const spec = {
    cacheDir,
    namespace: 'harness-sdk-dist',
    keyScript: 'scripts/harness-sdk-build-key.mjs',
    workDir,
    policyRoot,
    targetRelDir: 'packages/harness-sdk/dist',
    requiredEntries: ['index.js', 'index.d.ts'],
  };
  assert.deepEqual(tryRestorePrewarmedDist(spec), {
    hit: false,
    key: null,
    reason: 'key-script-mismatch',
  });
  assert.equal(
    existsSync(untrustedMarker),
    false,
    'a workDir script differing from policyRoot never runs'
  );
  assert.equal(existsSync(join(workDir, 'packages/harness-sdk/dist')), false);
  for (const file of [
    'harness-sdk-build-key.mjs',
    'build-key-inputs.mjs',
    'changed-dependencies.mjs',
  ]) {
    writeFileSync(join(workDir, 'scripts', file), readFileSync(join(policyRoot, 'scripts', file)));
  }
  const result = tryRestorePrewarmedDist(spec);
  assert.equal(result.hit, true);
  assert.equal(result.key, key);
  assert.equal(existsSync(untrustedMarker), false, 'the untrusted workDir script never ran');
  assert.equal(
    readFileSync(join(workDir, 'packages/harness-sdk/dist/index.js'), 'utf8'),
    'export const sdk = 1;\n'
  );
});

test('computeDistCacheKey runs the verified workDir script from a node_modules-less policyRoot', () => {
  const policyRoot = join(rootDir, 'real-policy-root-no-modules');
  mkdirSync(join(policyRoot, 'scripts'), { recursive: true });
  const closure = ['harness-sdk-build-key.mjs', 'build-key-inputs.mjs', 'changed-dependencies.mjs'];
  for (const name of closure) {
    copyFileSync(join(repoRoot, 'scripts', name), join(policyRoot, 'scripts', name));
  }
  assert.equal(existsSync(join(policyRoot, 'node_modules')), false);
  const workDir = join(rootDir, 'real-policy-key-work');
  mkdirSync(join(workDir, 'scripts'), { recursive: true });
  for (const name of closure) {
    copyFileSync(join(repoRoot, 'scripts', name), join(workDir, 'scripts', name));
  }
  const write = (rel, body) => {
    const target = join(workDir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
  };
  write('packages/harness-sdk/src/index.ts', 'export const sdk = 1;\n');
  write('packages/harness-sdk/package.json', '{"name":"@kilocode/harness-sdk"}\n');
  write('packages/harness-sdk/tsconfig.json', '{}\n');
  write('packages/harness-sdk/tsconfig.build.json', '{}\n');
  write('.github/actions/harness-sdk-build/action.yml', 'name: fixture\n');
  write('pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n");
  write(
    'pnpm-lock.yaml',
    [
      "lockfileVersion: '9.0'",
      'importers:',
      '  packages/harness-sdk: {}',
      'packages: {}',
      'snapshots: {}',
      '',
    ].join('\n')
  );
  const tsrs = join(workDir, 'node_modules', '.bin', 'tsrs');
  mkdirSync(dirname(tsrs), { recursive: true });
  writeFileSync(tsrs, `#!${process.execPath}\nconsole.log('src/index.ts');\n`);
  chmodSync(tsrs, 0o755);
  const jsYamlSource = join(repoRoot, 'node_modules', 'js-yaml');
  assert.equal(existsSync(jsYamlSource), true, 'root js-yaml must be installed');
  mkdirSync(join(workDir, 'node_modules'), { recursive: true });
  symlinkSync(jsYamlSource, join(workDir, 'node_modules', 'js-yaml'), 'dir');
  const key = computeDistCacheKey(
    workDir,
    'scripts/harness-sdk-build-key.mjs',
    undefined,
    policyRoot
  );
  assert.match(key, /^[0-9a-f]{64}$/);
  for (const [index, name] of closure.entries()) {
    for (const file of closure) {
      copyFileSync(join(repoRoot, 'scripts', file), join(workDir, 'scripts', file));
    }
    const marker = join(rootDir, `real-policy-mutated-${index}.marker`);
    const original = readFileSync(join(workDir, 'scripts', name), 'utf8');
    const lines = original.split('\n');
    const body = lines[0].startsWith('#!') ? lines.slice(1).join('\n') : original;
    const header = lines[0].startsWith('#!') ? `${lines[0]}\n` : '';
    writeFileSync(
      join(workDir, 'scripts', name),
      [
        header + "import { writeFileSync as writeMutatedMarker } from 'node:fs';",
        body,
        `writeMutatedMarker(${JSON.stringify(marker)}, 'ran');`,
        '',
      ].join('\n')
    );
    assert.equal(
      computeDistCacheKey(workDir, 'scripts/harness-sdk-build-key.mjs', undefined, policyRoot),
      null,
      `mutating ${name} fails closed`
    );
    assert.equal(existsSync(marker), false, `mutated ${name} never executes`);
  }
  for (const file of closure) {
    copyFileSync(join(repoRoot, 'scripts', file), join(workDir, 'scripts', file));
  }
  rmSync(join(workDir, 'scripts', 'changed-dependencies.mjs'));
  assert.equal(
    computeDistCacheKey(workDir, 'scripts/harness-sdk-build-key.mjs', undefined, policyRoot),
    null
  );
});

test('computeDistCacheKey rejects key-script closure files above 1 MiB', () => {
  const workDir = makeDistCacheWorkDir('prewarmed-dist-oversized-work');
  const policyRoot = join(rootDir, 'prewarmed-dist-oversized-policy');
  mkdirSync(join(policyRoot, 'scripts'), { recursive: true });
  const huge = `// ${'x'.repeat(1024 * 1024)}\n`;
  for (const name of [
    'harness-sdk-build-key.mjs',
    'build-key-inputs.mjs',
    'changed-dependencies.mjs',
  ]) {
    const body =
      name === 'changed-dependencies.mjs' ? huge : readFileSync(join(workDir, 'scripts', name));
    writeFileSync(join(policyRoot, 'scripts', name), body);
    writeFileSync(join(workDir, 'scripts', name), body);
  }
  assert.equal(
    computeDistCacheKey(workDir, 'scripts/harness-sdk-build-key.mjs', undefined, policyRoot),
    null
  );
});

test('tryRestorePrewarmedDist clamps the key script timeout to the remaining budget', () => {
  const workDir = makeDistCacheWorkDir('prewarmed-dist-timeout-work');
  const cacheDir = join(rootDir, 'prewarmed-dist-timeout-cache');
  mkdirSync(join(cacheDir, 'harness-sdk-dist'), { recursive: true });
  const marker = join(workDir, 'key-script-ran.marker');
  writeFileSync(
    join(workDir, 'scripts', 'harness-sdk-build-key.mjs'),
    [
      "import { writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(marker)}, 'ran');`,
      'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);',
      `console.log('key=${'c'.repeat(64)}');`,
      '',
    ].join('\n')
  );
  const spec = {
    cacheDir,
    namespace: 'harness-sdk-dist',
    keyScript: 'scripts/harness-sdk-build-key.mjs',
    workDir,
    policyRoot: workDir,
    targetRelDir: 'packages/harness-sdk/dist',
    requiredEntries: ['index.js', 'index.d.ts'],
  };
  assert.deepEqual(tryRestorePrewarmedDist({ ...spec, remainingMs: 0 }), {
    hit: false,
    key: null,
    reason: 'deadline-exceeded',
  });
  assert.equal(existsSync(marker), false, 'an expired budget skips the key script');
  const started = Date.now();
  assert.throws(
    () => tryRestorePrewarmedDist({ ...spec, remainingMs: 50 }),
    error => error && (error.code === 'ETIMEDOUT' || error.signal === 'SIGTERM')
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 500, `key script timeout was clamped (${elapsed}ms)`);
});

function makeTrpcProbeWorkDir(name, { verdict = 'types_changed=false', exitCode = 0 } = {}) {
  const workDir = join(rootDir, name);
  const write = (rel, body) => {
    const target = join(workDir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
  };
  write(
    'scripts/ci/trpc-program-probe.mjs',
    [
      "import { appendFileSync } from 'node:fs';",
      "appendFileSync('ran.log', 'probe:' + (process.env.TRPC_PROBE_BASE ?? '') + '\\n');",
      ...(verdict === null ? [] : [`console.log(${JSON.stringify(verdict)});`]),
      ...(exitCode === 0 ? [] : [`process.exit(${exitCode});`]),
      '',
    ].join('\n')
  );
  write(
    'scripts/ci/kwf-oxlint-parallel.mjs',
    [
      "import { appendFileSync } from 'node:fs';",
      "appendFileSync('ran.log', 'oxlint\\n');",
      "console.log('oxlint ran');",
      '',
    ].join('\n')
  );
  write(
    'record.mjs',
    [
      "import { appendFileSync } from 'node:fs';",
      "appendFileSync('ran.log', `${process.argv[2]}\\n`);",
      'console.log(`${process.argv[2]} ran`);',
      '',
    ].join('\n')
  );
  write('apps/mobile/.expo/types/router.d.ts', 'export type Href = `${string}/login`;\n');
  write(
    'package.json',
    `${JSON.stringify(
      {
        name: `${name}-fixture`,
        private: true,
        type: 'module',
        scripts: {
          build: 'node record.mjs build',
          typecheck: 'node record.mjs typecheck',
          'check:unused': 'node record.mjs check:unused',
        },
      },
      null,
      2
    )}\n`
  );
  return workDir;
}

function readRanLog(workDir) {
  const file = join(workDir, 'ran.log');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
}

test('executeTask skips gated mobile work when the tRPC probe reports an unchanged program', async () => {
  const probeBase = 'a'.repeat(40);
  for (const [kind, extra] of [
    ['mobile-typecheck', { trpcOnly: true }],
    ['mobile-lint', {}],
    ['mobile-check-unused', {}],
  ]) {
    const workDir = makeTrpcProbeWorkDir(`trpc-probe-skip-${kind}`, {
      verdict: 'types_changed=false',
    });
    const result = await withPluginCacheEnv(join(rootDir, 'trpc-probe-absent-cache'), () =>
      executeTask(
        {
          version: 1,
          taskKey: `kilo-app-ci/mobile/${kind}`,
          suite: 'kilo-app-ci',
          profile: 'normal',
          timeoutSeconds: 60,
          input: { kind, ...extra, probeBase },
        },
        { cwd: workDir, stream: false, policyRoot: workDir }
      )
    );
    assert.equal(result.status, 'success', kind);
    assert.equal(
      result.summary,
      'passed: tRPC declaration program unchanged; skipped gated steps',
      kind
    );
    assert.deepEqual(readRanLog(workDir), [`probe:${probeBase}`], `${kind} runs only the probe`);
    assert.ok(result.outputTail.includes('types_changed=false'), `${kind} keeps the verdict`);
    assert.ok(result.outputTail.includes('kwf-task: skipped'), `${kind} reports skipped steps`);
  }
});

test('executeTask fails open to the full mobile check for a positive or broken probe', async () => {
  const probeBase = 'b'.repeat(40);
  const fullCases = [
    ['types_changed=true', { verdict: 'types_changed=true' }, 'typecheck'],
    ['probe exit 1', { verdict: 'types_changed=false', exitCode: 1 }, 'typecheck'],
    ['probe empty output', { verdict: null }, 'typecheck'],
    ['mobile-lint', { verdict: 'types_changed=true', kind: 'mobile-lint' }, 'oxlint'],
    [
      'mobile-check-unused',
      { verdict: 'types_changed=true', kind: 'mobile-check-unused' },
      'check:unused',
    ],
  ];
  for (const [label, options, expectedStep] of fullCases) {
    const kind = options.kind ?? 'mobile-typecheck';
    const workDir = makeTrpcProbeWorkDir(`trpc-probe-full-${label.replace(/\W+/g, '-')}`, options);
    const result = await withPluginCacheEnv(join(rootDir, 'trpc-probe-absent-cache'), () =>
      executeTask(
        {
          version: 1,
          taskKey: `kilo-app-ci/mobile/${kind}`,
          suite: 'kilo-app-ci',
          profile: 'normal',
          timeoutSeconds: 60,
          input: {
            kind,
            ...(kind === 'mobile-typecheck' ? { trpcOnly: true } : {}),
            probeBase,
          },
        },
        { cwd: workDir, stream: false, policyRoot: workDir }
      )
    );
    assert.equal(result.status, 'success', label);
    assert.equal(result.summary, 'passed', label);
    const ran = readRanLog(workDir);
    assert.deepEqual(ran.slice(0, 1), [`probe:${probeBase}`], `${label} runs the probe first`);
    assert.ok(ran.includes('build'), `${label} builds the gated distributions`);
    assert.ok(ran.includes(expectedStep), `${label} runs the full mobile check`);
    assert.ok(!result.outputTail.includes('kwf-task: skipped'), `${label} runs every step`);
    if (label === 'probe exit 1') {
      assert.ok(
        result.outputTail.includes('tRPC declaration probe failed; running the full check'),
        label
      );
    }
    if (label === 'probe empty output') {
      assert.ok(result.outputTail.includes('tRPC declaration probe produced no verdict'), label);
    }
  }
  const workDir = makeTrpcProbeWorkDir('trpc-probe-no-base', { verdict: 'types_changed=false' });
  const result = await withPluginCacheEnv(join(rootDir, 'trpc-probe-absent-cache'), () =>
    executeTask(
      {
        version: 1,
        taskKey: 'kilo-app-ci/mobile/mobile-typecheck',
        suite: 'kilo-app-ci',
        profile: 'normal',
        timeoutSeconds: 60,
        input: { kind: 'mobile-typecheck', trpcOnly: false },
      },
      { cwd: workDir, stream: false, policyRoot: workDir }
    )
  );
  assert.equal(result.status, 'success');
  assert.equal(result.summary, 'passed');
  const noBaseRan = readRanLog(workDir);
  assert.ok(
    !noBaseRan.some(entry => entry.startsWith('probe:')),
    'a task without probeBase never runs the probe'
  );
  assert.ok(noBaseRan.includes('build'));
  assert.ok(noBaseRan.includes('typecheck'));
});

test('executeTask times out when the deadline expires during a cache hit', async () => {
  const workDir = makeDistCacheWorkDir('prewarmed-dist-hit-timeout');
  const cacheDir = join(rootDir, 'prewarmed-dist-hit-timeout-cache');
  mkdirSync(cacheDir, { recursive: true });
  const key = distCacheKeyFor(workDir, 'packages/harness-sdk/src/index.ts');
  writeDistCacheEntry(cacheDir, 'harness-sdk-dist', key, {
    'index.js': 'export const sdk = 1;\n',
    'index.d.ts': 'export declare const sdk: number;\n',
  });
  const marker = join(workDir, 'key-script-ran.marker');
  writeFileSync(
    join(workDir, 'scripts', 'harness-sdk-build-key.mjs'),
    [
      "import { writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(marker)}, 'ran');`,
      `console.log('key=${key}');`,
      '',
    ].join('\n')
  );
  const originalNow = Date.now;
  const realNow = originalNow.bind(Date);
  Date.now = () => (existsSync(marker) ? realNow() + 5000 : realNow());
  let execution;
  try {
    const captured = await captureStderr(() =>
      withPluginCacheEnv(cacheDir, () =>
        executeTask(
          { ...installTask({ kind: 'mobile-check-unused' }), timeoutSeconds: 1 },
          { cwd: workDir, stream: false, policyRoot: workDir }
        )
      )
    );
    execution = captured.result;
  } finally {
    Date.now = originalNow;
  }
  assert.equal(execution.status, 'timed_out');
  assert.equal(execution.exitCode, 124);
  assert.equal(
    execution.outputTail.includes('check:unused ran'),
    false,
    'steps after an expired cache hit never run'
  );
});

test(
  'sessionMemberPids parses /proc stat entries, handles spaces/parens in comm, skips non-numeric/vanished, and respects excludePgrp',
  { skip: process.platform !== 'linux' },
  () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'kwf-proc-'));
    try {
      const writeStat = (pid, comm, pgrp, session) => {
        mkdirSync(join(procRoot, String(pid)));
        writeFileSync(
          join(procRoot, String(pid), 'stat'),
          `${pid} (${comm}) S 1 ${pgrp} ${session} 0 0 0\n`
        );
      };
      // Session leader in pgrp 100
      writeStat(100, 'node', 100, 100);
      // Descendant in same session, separate pgrp, with spaces and parentheses in comm
      writeStat(200, 'pnpm (lifecycle) runner', 200, 100);
      // Process in a different session
      writeStat(300, 'other', 300, 300);
      // Current process should always be skipped
      writeStat(process.pid, 'self', process.pid, 100);
      // Vanished process directory without a stat file
      mkdirSync(join(procRoot, '400'));
      // Non-numeric entry
      mkdirSync(join(procRoot, 'self'));
      writeFileSync(join(procRoot, 'self', 'stat'), '0 (self) S 1 100 100 0 0 0\n');

      assert.deepEqual(
        sessionMemberPids(100, procRoot).sort((a, b) => a - b),
        [100, 200]
      );
      assert.deepEqual(sessionMemberPids(100, procRoot, { excludePgrp: 100 }), [200]);
    } finally {
      rmSync(procRoot, { recursive: true, force: true });
    }
  }
);
