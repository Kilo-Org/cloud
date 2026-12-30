import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { preparePnpmSeed, serializePnpmSeedManifest } from './publish-pnpm-seed.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ACTION_PATH = join(REPO_ROOT, '.github/actions/pnpm-store/action.yml');
const KEY_SCRIPT = join(REPO_ROOT, 'scripts/ci/pnpm-seed-key.mjs');
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const SHA = value => createHash('sha256').update(value).digest('hex');
const FIXTURE_NODE = '24.24.0';
const FIXTURE_PNPM = '11.1.2';
const INJECTED_FACTS = { platform: 'linux', arch: 'x64', libc: 'glibc' };
const action = load(readFileSync(ACTION_PATH, 'utf8'));
const stepByName = name => action.runs.steps.find(step => step.name === name);
const probeStep = action.runs.steps.find(step => step.id === 'pnpm_seed');
const configureStep = stepByName('Configure pnpm store');
const SCRIPT_FILES = [
  'scripts/ci/pnpm-seed-probe.mjs',
  'scripts/ci/pnpm-seed-key.mjs',
  'scripts/ci/publish-pnpm-seed.mjs',
  'scripts/ci/check-cache-key.mjs',
  'scripts/affected-workspaces.mjs',
];

function writeFile(root, path, content) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pnpm-seed-consumer-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'checkout');
  mkdirSync(repo);
  const git = (...args) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: GIT_ENV }).trim();
  git('init', '-q');
  git('config', 'user.name', 'seed');
  git('config', 'user.email', 'seed@example.com');
  writeFile(repo, 'package.json', `{"name":"root","packageManager":"pnpm@${FIXTURE_PNPM}"}`);
  writeFile(repo, 'pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
  writeFile(repo, '.nvmrc', `${FIXTURE_NODE}\n`);
  writeFile(repo, 'pnpm-lock.yaml', "lockfileVersion: '9.0'\n");
  writeFile(repo, 'packages/a/package.json', '{"name":"@t/a"}');
  writeFile(repo, 'patches/fix.patch', 'diff --git a/x b/x\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  for (const file of SCRIPT_FILES) {
    const target = join(repo, file);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(REPO_ROOT, file), target);
  }
  const seedDir = join(root, 'seed');
  const store = join(seedDir, 'store');
  const manifestPath = join(seedDir, 'manifest.json');
  mkdirSync(join(store, 'v11/files/ab'), { recursive: true });
  writeFileSync(join(store, 'v11/files/ab', 'a'.repeat(64)), 'seed content\n');
  writeFileSync(join(store, 'v11/index.db'), 'seed index\n');
  const writeManifest = manifest => writeFileSync(manifestPath, JSON.stringify(manifest));
  return { root, repo, store, manifestPath, writeManifest, git };
}

function keyOf(repo, facts = INJECTED_FACTS) {
  const output = execFileSync(
    process.execPath,
    [
      KEY_SCRIPT,
      '--root',
      repo,
      '--platform',
      facts.platform,
      '--arch',
      facts.arch,
      '--libc',
      facts.libc,
      '--node-version',
      FIXTURE_NODE,
      '--pnpm-version',
      FIXTURE_PNPM,
    ],
    { encoding: 'utf8' }
  ).trim();
  assert.match(output, /^[0-9a-f]{64}$/);
  return output;
}

function manifestFor(key) {
  return {
    version: 1,
    repository: 'Kilo-Org/cloud',
    sourceSha: 'a'.repeat(40),
    key,
    platform: 'linux',
    arch: 'x64',
    libc: 'glibc',
    nodeVersion: FIXTURE_NODE,
    pnpmVersion: FIXTURE_PNPM,
    storeVersion: 'v11',
    archiveSha256: SHA('archive'),
    generation: '42',
    compressedBytes: 100,
    unpackedBytes: 200,
    fileCount: 2,
  };
}

async function seedFixture(t, extra = {}) {
  const repo = fixture(t);
  const key = keyOf(repo.repo);
  const manifest = { ...manifestFor(key), ...extra };
  repo.writeManifest(manifest);
  return { ...repo, key, manifest };
}

function rewriteProbeRun(env, paths, facts = INJECTED_FACTS) {
  let script = env
    .replaceAll('/run/kwf-seed/manifest.json', paths.manifestPath)
    .replaceAll('/run/kwf-seed/store', paths.store);
  if (facts) {
    const flags = `--platform ${facts.platform} --arch ${facts.arch} --libc ${facts.libc}`;
    script = script.replace(`--store ${paths.store}`, `--store ${paths.store} ${flags}`);
  }
  return script;
}

function parseOutputs(file) {
  const outputs = {};
  if (!existsSync(file)) return outputs;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    const index = line.indexOf('=');
    outputs[line.slice(0, index)] = line.slice(index + 1);
  }
  return outputs;
}

function runProbe(
  t,
  paths,
  { runner = 'kwf-spot-5', extraPath = '', facts = INJECTED_FACTS } = {}
) {
  const githubOutput = join(paths.root, `out-${Math.random().toString(16).slice(2)}`);
  const script = rewriteProbeRun(probeStep.run, paths, facts);
  const env = {
    ...process.env,
    GITHUB_WORKSPACE: paths.repo,
    GITHUB_OUTPUT: githubOutput,
    RUNNER_NAME: runner,
  };
  if (extraPath) env.PATH = `${extraPath}:${env.PATH}`;
  const result = spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
    encoding: 'utf8',
    env,
  });
  assert.equal(result.status, 0, result.stderr);
  return parseOutputs(githubOutput);
}

function runConfigure(t, paths, envValues = {}) {
  const githubEnv = join(paths.root, `env-${Math.random().toString(16).slice(2)}`);
  writeFileSync(githubEnv, '');
  const workspace = join(paths.root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const result = spawnSync('bash', ['-euo', 'pipefail', '-c', configureStep.run], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_WORKSPACE: workspace,
      GITHUB_ENV: githubEnv,
      IS_WARM_SPOT: 'true',
      WARM_STORE: '',
      MAIN_CACHE_REFRESH: 'false',
      SEED_SOURCE: 'legacy',
      SEED_REASON: 'absent',
      SEED_PATH: '',
      ...envValues,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    envFile: readFileSync(githubEnv, 'utf8'),
    workspace,
  };
}

test('a complete host seed selects the seed store and its key', async t => {
  const paths = await seedFixture(t);
  const outputs = runProbe(t, paths);
  assert.equal(outputs.source, 'seed');
  assert.equal(outputs.reason, 'ok');
  assert.equal(outputs.seed_key, paths.key);
  assert.equal(outputs.path, paths.store);
});

test('a non-warm runner reports the workspace store', async t => {
  const paths = await seedFixture(t);
  const outputs = runProbe(t, paths, { runner: 'blacksmith-4vcpu-ubuntu-2404' });
  assert.equal(outputs.source, 'workspace');
  assert.equal(outputs.reason, 'not-warm-runner');
  assert.equal(outputs.path, join(paths.repo, 'node_modules/.pnpm-store'));
});

test('the real machine selects the seed only for matching linux x64 glibc facts', async t => {
  const paths = await seedFixture(t);
  const glibc =
    process.platform !== 'linux' ||
    Boolean(process.report?.getReport?.()?.header?.glibcVersionRuntime);
  const outputs = runProbe(t, paths, { facts: null });
  if (process.platform === 'linux' && process.arch === 'x64' && glibc) {
    assert.equal(outputs.source, 'seed');
    assert.equal(outputs.reason, 'ok');
  } else {
    assert.equal(outputs.source, 'legacy');
    assert.equal(outputs.reason, 'unsupported-toolchain');
  }
});

test('seed selection needs no pnpm executable', async t => {
  const paths = await seedFixture(t);
  const bin = join(paths.root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\nexit 97\n');
  chmodSync(join(bin, 'pnpm'), 0o755);
  const outputs = runProbe(t, paths, { extraPath: bin });
  assert.equal(outputs.source, 'seed');
  assert.equal(outputs.reason, 'ok');
});

test('a manifest written by the publisher prepare selects the seed unchanged', async t => {
  const paths = await seedFixture(t);
  const publisherStore = join(paths.root, 'publisher-store');
  mkdirSync(join(publisherStore, 'v11/files/ab'), { recursive: true });
  writeFileSync(join(publisherStore, 'v11/files/ab', 'a'.repeat(64)), 'seed content\n');
  const sqlite = await import('node:sqlite');
  const Database = sqlite.Database ?? sqlite.DatabaseSync;
  const db = new Database(join(publisherStore, 'v11/index.db'));
  try {
    db.exec("CREATE TABLE store (key TEXT PRIMARY KEY); INSERT INTO store VALUES ('x');");
  } finally {
    db.close();
  }
  const manifestPath = join(paths.root, 'publisher-manifest.json');
  const archivePath = join(paths.root, 'publisher-archive.tar.zst');
  const prepared = await preparePnpmSeed({
    storeDir: publisherStore,
    repositoryRoot: paths.repo,
    sourceSha: 'b'.repeat(40),
    generation: '7',
    platform: INJECTED_FACTS.platform,
    arch: INJECTED_FACTS.arch,
    libc: INJECTED_FACTS.libc,
    nodeVersion: FIXTURE_NODE,
    pnpmVersion: FIXTURE_PNPM,
  });
  writeFileSync(archivePath, prepared.archive);
  writeFileSync(manifestPath, serializePnpmSeedManifest(prepared.manifest));
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.deepEqual(Object.keys(manifest).sort(), [
    'arch',
    'archiveSha256',
    'compressedBytes',
    'fileCount',
    'generation',
    'key',
    'libc',
    'nodeVersion',
    'platform',
    'pnpmVersion',
    'repository',
    'sourceSha',
    'storeVersion',
    'unpackedBytes',
    'version',
  ]);
  copyFileSync(manifestPath, paths.manifestPath);
  const outputs = runProbe(t, paths);
  assert.equal(outputs.source, 'seed');
  assert.equal(outputs.reason, 'ok');
  assert.equal(outputs.seed_key, paths.key);
  assert.equal(outputs.seed_key, manifest.key);
});

test('a missing manifest stays legacy with the absent reason', async t => {
  const paths = await seedFixture(t);
  rmSync(paths.manifestPath);
  const outputs = runProbe(t, paths);
  assert.equal(outputs.source, 'legacy');
  assert.equal(outputs.reason, 'absent');
});

test('a malformed or extra-field manifest stays legacy as invalid', async t => {
  const paths = await seedFixture(t);
  paths.writeManifest({ ...paths.manifest, extra: true });
  assert.equal(runProbe(t, paths).reason, 'invalid-manifest');
  writeFileSync(paths.manifestPath, '{not json');
  assert.equal(runProbe(t, paths).reason, 'invalid-manifest');
  writeFileSync(paths.manifestPath, '');
  assert.equal(runProbe(t, paths).reason, 'invalid-manifest');
  paths.writeManifest({ ...paths.manifest, archiveSha256: 'z'.repeat(64) });
  assert.equal(runProbe(t, paths).reason, 'invalid-manifest');
  rmSync(paths.manifestPath);
  symlinkSync(join(paths.root, 'elsewhere.json'), paths.manifestPath);
  assert.equal(runProbe(t, paths).reason, 'invalid-manifest');
});

for (const [name, mutate] of [
  ['lockfile', (paths, repo) => writeFile(repo, 'pnpm-lock.yaml', "lockfileVersion: '9.0'\n#")],
  ['patch', (paths, repo) => writeFile(repo, 'patches/fix.patch', 'changed\n')],
  ['hook', (paths, repo) => writeFile(repo, '.pnpmfile.cjs', 'module.exports = {};\n')],
  [
    'workspace manifest',
    (paths, repo) =>
      writeFile(repo, 'packages/a/package.json', '{"name":"@t/a","version":"1.0.0"}'),
  ],
]) {
  test(`changed ${name} changes the key and keeps the verified seed overlay`, async t => {
    const paths = await seedFixture(t);
    mutate(paths, paths.repo);
    const outputs = runProbe(t, paths);
    assert.equal(outputs.source, 'seed');
    assert.equal(outputs.reason, 'key-differs-overlay');
    assert.equal(outputs.path, paths.store);
    assert.notEqual(outputs.seed_key, paths.key);
  });
}

test('key drift fails closed when the store view is not writable or invalid', async t => {
  const paths = await seedFixture(t);
  writeFile(paths.repo, 'pnpm-lock.yaml', "lockfileVersion: '9.0'\n#");
  rmSync(join(paths.store, 'v11/index.db'));
  let outputs = runProbe(t, paths);
  assert.equal(outputs.source, 'legacy');
  assert.equal(outputs.reason, 'invalid-store');
  const linked = await seedFixture(t);
  writeFile(linked.repo, 'pnpm-lock.yaml', "lockfileVersion: '9.0'\n#");
  const elsewhere = join(linked.root, 'elsewhere');
  mkdirSync(elsewhere);
  rmSync(linked.store, { recursive: true, force: true });
  symlinkSync(elsewhere, linked.store);
  outputs = runProbe(t, linked);
  assert.equal(outputs.source, 'legacy');
  assert.equal(outputs.reason, 'not-writable');
});

test('a manifest whose key differs uses the verified overlay', async t => {
  const paths = await seedFixture(t, { key: 'f'.repeat(64) });
  const outputs = runProbe(t, paths);
  assert.equal(outputs.source, 'seed');
  assert.equal(outputs.reason, 'key-differs-overlay');
  assert.equal(outputs.seed_key, paths.key);
  assert.equal(outputs.path, paths.store);
});

test('a changed platform selects the legacy path', async t => {
  const paths = await seedFixture(t, { platform: 'darwin' });
  const outputs = runProbe(t, paths);
  assert.equal(outputs.source, 'legacy');
  assert.equal(outputs.reason, 'invalid-manifest');
});

test('a key function error selects the legacy path as key-error', async t => {
  const paths = await seedFixture(t);
  rmSync(join(paths.repo, 'pnpm-lock.yaml'));
  const outputs = runProbe(t, paths);
  assert.equal(outputs.source, 'legacy');
  assert.equal(outputs.reason, 'key-error');
});

test('a changed Node or pnpm version selects the legacy path', async t => {
  for (const change of [{ nodeVersion: '24.24.1' }, { pnpmVersion: '11.1.3' }]) {
    const paths = await seedFixture(t, change);
    const outputs = runProbe(t, paths);
    assert.equal(outputs.source, 'legacy', JSON.stringify(change));
    assert.equal(outputs.reason, 'invalid-manifest');
  }
  const nodePaths = await seedFixture(t);
  writeFile(nodePaths.repo, '.nvmrc', '24.24.1\n');
  const nodeOutputs = runProbe(t, nodePaths);
  assert.equal(nodeOutputs.source, 'legacy');
  assert.equal(nodeOutputs.reason, 'unsupported-toolchain');
  const pnpmPaths = await seedFixture(t);
  writeFile(pnpmPaths.repo, 'package.json', '{"name":"root","packageManager":"pnpm@11.1.3"}');
  const pnpmOutputs = runProbe(t, pnpmPaths);
  assert.equal(pnpmOutputs.source, 'legacy');
  assert.equal(pnpmOutputs.reason, 'unsupported-toolchain');
});

test('a store without the declared seed layout selects the legacy path', async t => {
  const base = await seedFixture(t);
  rmSync(join(base.store, 'v11/index.db'));
  let outputs = runProbe(t, base);
  assert.equal(outputs.source, 'legacy');
  assert.equal(outputs.reason, 'invalid-store');
  const noFiles = await seedFixture(t);
  rmSync(join(noFiles.store, 'v11/files'), { recursive: true, force: true });
  outputs = runProbe(t, noFiles);
  assert.equal(outputs.source, 'legacy');
  assert.equal(outputs.reason, 'invalid-store');
  const wrongVersion = await seedFixture(t);
  rmSync(join(wrongVersion.store, 'v11'), { recursive: true, force: true });
  mkdirSync(join(wrongVersion.store, 'v10/files'), { recursive: true });
  outputs = runProbe(t, wrongVersion);
  assert.equal(outputs.source, 'legacy');
  assert.equal(outputs.reason, 'invalid-store');
  const linkedIndex = await seedFixture(t);
  const elsewhere = join(linkedIndex.root, 'index.db');
  writeFileSync(elsewhere, 'not the seed index');
  rmSync(join(linkedIndex.store, 'v11/index.db'));
  symlinkSync(elsewhere, join(linkedIndex.store, 'v11/index.db'));
  outputs = runProbe(t, linkedIndex);
  assert.equal(outputs.source, 'legacy');
  assert.equal(outputs.reason, 'invalid-store');
});

test('the action passes no platform facts to the probe', () => {
  assert.ok(!/--platform|--arch|--libc/.test(probeStep.run));
});

test('every workflow job using the pnpm store action has checkout and pinned toolchain steps', () => {
  const directory = join(REPO_ROOT, '.github/workflows');
  const jobs = [];
  for (const file of readdirSync(directory)
    .filter(name => /\.ya?ml$/.test(name))
    .sort()) {
    const workflow = load(readFileSync(join(directory, file), 'utf8'));
    for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
      if (!job || !Array.isArray(job.steps)) continue;
      const steps = job.steps.filter(step => step && typeof step === 'object');
      const actionIndexes = steps
        .map((step, index) =>
          String(step.uses ?? '').includes('.github/actions/pnpm-store') ? index : -1
        )
        .filter(index => index >= 0);
      if (actionIndexes.length === 0) continue;
      const label = `${file}:${jobId}`;
      jobs.push(label);
      const checkout = steps.findIndex(
        step =>
          String(step.uses ?? '').includes('/checkout@') ||
          /checkout/i.test(String(step.name ?? ''))
      );
      assert.ok(
        checkout >= 0 && actionIndexes.every(index => index > checkout),
        `${label} must check out the repository before the pnpm store action`
      );
      const node = steps.find(step => String(step.uses ?? '').startsWith('actions/setup-node'));
      assert.ok(node, `${label} must set up Node`);
      assert.equal(
        node.with?.['node-version-file'],
        '.nvmrc',
        `${label} must set up Node from .nvmrc`
      );
      assert.ok(
        steps.some(
          step =>
            String(step.uses ?? '').startsWith('pnpm/action-setup') ||
            (step.uses === './.github/actions/ci-tools' && !step.with?.['bun-version'])
        ),
        `${label} must set up pnpm from packageManager`
      );
    }
  }
  assert.ok(jobs.length > 30, 'expected to find the workflow jobs using the action');
});

test('a symlinked or unwritable store selects the legacy path', async t => {
  const paths = await seedFixture(t);
  const elsewhere = join(paths.root, 'elsewhere');
  mkdirSync(elsewhere);
  rmSync(paths.store, { recursive: true, force: true });
  symlinkSync(elsewhere, paths.store);
  let outputs = runProbe(t, paths);
  assert.equal(outputs.source, 'legacy');
  assert.equal(outputs.reason, 'not-writable');
  rmSync(paths.store);
  mkdirSync(paths.store);
  chmodSync(paths.store, 0o555);
  t.after(() => {
    if (existsSync(paths.store)) chmodSync(paths.store, 0o755);
  });
  outputs = runProbe(t, paths);
  assert.equal(outputs.source, 'legacy');
  assert.equal(outputs.reason, 'not-writable');
  rmSync(paths.store, { recursive: true, force: true });
  outputs = runProbe(t, paths);
  assert.equal(outputs.source, 'legacy');
  assert.equal(outputs.reason, 'not-writable');
});

test('a probe error never fails the job and reports legacy probe-error', async t => {
  const paths = await seedFixture(t);
  const empty = join(paths.root, 'empty-checkout');
  mkdirSync(empty);
  const githubOutput = join(paths.root, 'probe-error.out');
  const script = rewriteProbeRun(probeStep.run, paths, null);
  const result = spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_WORKSPACE: empty,
      GITHUB_OUTPUT: githubOutput,
      RUNNER_NAME: 'kwf-spot-5',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const outputs = parseOutputs(githubOutput);
  assert.equal(outputs.source, 'legacy');
  assert.equal(outputs.reason, 'probe-error');
});

test('configure keeps the seed overlay on key drift and writes no .ready', async t => {
  const paths = await seedFixture(t);
  writeFile(paths.repo, 'pnpm-lock.yaml', "lockfileVersion: '9.0'\n#");
  const probe = runProbe(t, paths);
  assert.equal(probe.source, 'seed');
  assert.equal(probe.reason, 'key-differs-overlay');
  const warmStore = join(paths.root, 'warm-key-drift');
  mkdirSync(warmStore);
  const result = runConfigure(t, paths, {
    SEED_SOURCE: probe.source,
    SEED_REASON: probe.reason,
    SEED_PATH: probe.path,
    WARM_STORE: warmStore,
  });
  assert.match(result.stdout, /^pnpm-store: source=seed reason=key-differs-overlay$/m);
  assert.ok(result.envFile.includes(`pnpm_config_store_dir=${paths.store}`));
  assert.ok(result.envFile.includes('pnpm_config_verify_store_integrity=true'));
  assert.ok(result.envFile.includes('pnpm_config_side_effects_cache=false'));
  assert.equal(existsSync(join(warmStore, '.ready')), false);
  assert.deepEqual(readdirSync(warmStore), []);
});

test('configure uses the seed store without touching the warm store or writing .ready', async t => {
  const paths = await seedFixture(t);
  const warmStore = join(paths.root, 'warm-store');
  mkdirSync(warmStore);
  const result = runConfigure(t, paths, {
    SEED_SOURCE: 'seed',
    SEED_REASON: 'ok',
    SEED_PATH: paths.store,
    WARM_STORE: warmStore,
  });
  assert.match(result.stdout, /^pnpm-store: source=seed reason=ok$/m);
  assert.equal(result.stdout.trim().split('\n').length, 1);
  assert.ok(result.envFile.includes(`pnpm_config_store_dir=${paths.store}`));
  assert.ok(result.envFile.includes('pnpm_config_verify_store_integrity=true'));
  assert.ok(result.envFile.includes('pnpm_config_package_import_method=auto'));
  assert.ok(result.envFile.includes('pnpm_config_side_effects_cache=false'));
  assert.ok(result.envFile.includes('pnpm_config_fetch_retries=4'));
  assert.ok(result.envFile.includes('pnpm_config_fetch_timeout=90000'));
  assert.ok(result.envFile.includes('pnpm_config_fetch_retry_mintimeout=5000'));
  assert.ok(result.envFile.includes('pnpm_config_fetch_retry_maxtimeout=20000'));
  assert.equal(existsSync(join(warmStore, '.ready')), false);
  assert.deepEqual(readdirSync(warmStore), []);
});

test('a view gone or read-only at configure time keeps the seed decision and writes no .ready', async t => {
  for (const lateChange of ['gone', 'read-only']) {
    const paths = await seedFixture(t);
    const probe = runProbe(t, paths);
    assert.equal(probe.source, 'seed');
    const warmStore = join(paths.root, `warm-${lateChange}`);
    mkdirSync(warmStore);
    if (lateChange === 'gone') {
      rmSync(paths.store, { recursive: true, force: true });
    } else {
      chmodSync(paths.store, 0o555);
    }
    try {
      const result = runConfigure(t, paths, {
        SEED_SOURCE: probe.source,
        SEED_REASON: probe.reason,
        SEED_PATH: probe.path,
        WARM_STORE: warmStore,
      });
      assert.match(result.stdout, /^pnpm-store: source=seed reason=ok$/m, lateChange);
      assert.ok(result.envFile.includes(`pnpm_config_store_dir=${paths.store}`), lateChange);
      assert.ok(result.envFile.includes('pnpm_config_verify_store_integrity=true'), lateChange);
      assert.equal(existsSync(join(warmStore, '.ready')), false, lateChange);
      assert.deepEqual(readdirSync(warmStore), [], lateChange);
    } finally {
      if (existsSync(paths.store)) chmodSync(paths.store, 0o755);
    }
  }
});

test('configure keeps the workspace store refresh on a main archive miss', async t => {
  const paths = await seedFixture(t);
  const result = runConfigure(t, paths, {
    SEED_SOURCE: 'seed',
    SEED_REASON: 'ok',
    SEED_PATH: paths.store,
    MAIN_CACHE_REFRESH: 'true',
  });
  assert.match(result.stdout, /^pnpm-store: source=legacy reason=main-cache-miss$/m);
  assert.ok(
    result.envFile.includes(
      `pnpm_config_store_dir=${join(result.workspace, 'node_modules/.pnpm-store')}`
    )
  );
  assert.ok(!result.envFile.includes(paths.store));
  assert.ok(!result.envFile.includes('pnpm_config_verify_store_integrity'));
});

test('configure logs the legacy decision and still seeds the warm store without a seed', async t => {
  const paths = await seedFixture(t);
  const warmStore = join(paths.root, 'warm-store');
  mkdirSync(warmStore);
  const result = runConfigure(t, paths, {
    SEED_SOURCE: 'legacy',
    SEED_REASON: 'invalid-manifest',
    WARM_STORE: warmStore,
  });
  assert.match(result.stdout, /^pnpm-store: source=legacy reason=invalid-manifest$/m);
  assert.ok(result.envFile.includes(`pnpm_config_store_dir=${warmStore}`));
  assert.ok(!result.envFile.includes('pnpm_config_verify_store_integrity'));
  assert.equal(existsSync(join(warmStore, '.ready')), true);
});
