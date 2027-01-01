import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ROOT_FILES_BY_KIND,
  computeCheckCacheKey,
  createCheckCacheKeyScan,
} from './check-cache-key.mjs';

const SCRIPT = fileURLToPath(new URL('./check-cache-key.mjs', import.meta.url));
const AFFECTED = fileURLToPath(new URL('../affected-workspaces.mjs', import.meta.url));
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'check-cache-key-test',
  GIT_AUTHOR_EMAIL: 'check-cache-key-test@example.com',
  GIT_COMMITTER_NAME: 'check-cache-key-test',
  GIT_COMMITTER_EMAIL: 'check-cache-key-test@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};

const scans = new Map();

function createRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'check-cache-key-'));
  const invalidate = () => scans.delete(root);
  t.after(() => {
    invalidate();
    rmSync(root, { recursive: true, force: true });
  });
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, ...GIT_ENV },
    }).trim();
  git('init', '-q');
  const write = (path, content) => {
    invalidate();
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const commit = message => {
    invalidate();
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  return { root, write, commit };
}

function seedFixture(repo) {
  repo.write('package.json', JSON.stringify({ name: 'fixture-root', private: true }) + '\n');
  repo.write('pnpm-workspace.yaml', 'packages:\n  - apps/*\n  - packages/*\n  - services/*\n');
  repo.write('.nvmrc', '24\n');
  repo.write('pnpm-lock.yaml', "lockfileVersion: '9.0'\n");
  repo.write(
    'packages/a/package.json',
    JSON.stringify({ name: '@t/a', scripts: { test: 'true' } }) + '\n'
  );
  repo.write('packages/a/src/index.ts', 'export const a = 1;\n');
  repo.write(
    'packages/b/package.json',
    JSON.stringify({ name: '@t/b', dependencies: { '@t/a': 'workspace:*' } }) + '\n'
  );
  repo.write('packages/b/src/index.ts', 'export const b = 1;\n');
  repo.write(
    'packages/unrelated/package.json',
    JSON.stringify({ name: '@t/unrelated', scripts: { test: 'true' } }) + '\n'
  );
  repo.write('packages/unrelated/src/index.ts', 'export const unrelated = 1;\n');
  repo.write('packages/peer/package.json', JSON.stringify({ name: '@t/peer' }) + '\n');
  repo.write('packages/peer/src/shared.ts', 'export const peer = 1;\n');
  repo.write('root-input.txt', 'root v1\n');
  repo.write('services/reader/package.json', JSON.stringify({ name: 'reader' }) + '\n');
  repo.write(
    'services/reader/src/index.ts',
    [
      "import { peer } from '../../../packages/peer/src/shared';",
      "import root from '../../../root-input.txt';",
      'export const value = [peer, root];',
      '',
    ].join('\n')
  );
  repo.write('apps/web/package.json', JSON.stringify({ name: 'web' }) + '\n');
  repo.write('apps/web/src/index.ts', 'export const web = 1;\n');
  repo.write(
    'apps/extension/package.json',
    JSON.stringify({ name: 'kilo-extension', dependencies: { '@t/a': 'workspace:*' } }) + '\n'
  );
  repo.write('apps/extension/src/index.ts', 'export const extension = 1;\n');
  repo.write('apps/mobile/package.json', JSON.stringify({ name: 'kilo-app' }) + '\n');
  repo.write('apps/mobile/src/index.ts', 'export const mobile = 1;\n');
}

function parseRunArgs(args) {
  const parsed = {};
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (!['--kind', '--target', '--os', '--arch', '--shard', '--dirs'].includes(flag)) {
      throw new Error(`unknown argument: ${flag}`);
    }
    const value = args[++index];
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    if (flag === '--dirs') {
      const dirs = JSON.parse(value);
      if (!Array.isArray(dirs) || dirs.some(entry => typeof entry !== 'string')) {
        throw new Error('--dirs must be a JSON array of strings');
      }
      parsed.dirs = dirs;
    } else {
      parsed[flag.slice(2)] = value;
    }
  }
  if (!parsed.kind || !parsed.target || !parsed.os || !parsed.arch) {
    throw new Error('missing required arguments');
  }
  if (!['test', 'typecheck', 'lint', 'build'].includes(parsed.kind)) {
    throw new Error(`unsupported kind: ${parsed.kind}`);
  }
  return parsed;
}

function spawnCli(root, args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env },
  });
}

function parseOutput(stdout) {
  const lines = stdout.trim().split('\n');
  const output = {};
  for (const line of lines) {
    const index = line.indexOf('=');
    assert.ok(index > 0, `unexpected output line: ${line}`);
    output[line.slice(0, index)] = line.slice(index + 1);
  }
  return output;
}

function runCli(root, args) {
  const result = spawnCli(root, args);
  assert.equal(result.status, 0, `script failed: ${result.stderr}`);
  return parseOutput(result.stdout);
}

function run(root, args) {
  const parsed = parseRunArgs(args);
  const previousCwd = process.cwd();
  process.chdir(root);
  try {
    let scan = scans.get(root);
    if (!scan) {
      scan = createCheckCacheKeyScan(root);
      if (scan) scans.set(root, scan);
    }
    const result = computeCheckCacheKey({ ...parsed, cwd: root, scan });
    return { key: result.key, cacheable: String(result.cacheable) };
  } finally {
    process.chdir(previousCwd);
  }
}

const argsFor = (target, kind = 'test', extra = []) => [
  '--kind',
  kind,
  '--target',
  target,
  '--os',
  'Linux',
  '--arch',
  'X64',
  ...extra,
];

test('the key is deterministic for identical inputs', t => {
  const repo = createRepo(t);
  seedFixture(repo);
  repo.commit('initial');
  const args = argsFor('@t/b');
  const first = run(repo.root, args);
  const second = run(repo.root, args);
  assert.equal(first.cacheable, 'true');
  assert.equal(second.cacheable, 'true');
  assert.equal(first.key, second.key);
  assert.match(first.key, /^ci-check-v1-test-t-b-[0-9a-f]{32}$/);
});

test('the key changes with the target closure and root inputs, not unrelated leaves', t => {
  const repo = createRepo(t);
  seedFixture(repo);
  repo.commit('initial');
  const args = argsFor('@t/b');
  const base = run(repo.root, args).key;

  repo.write('packages/unrelated/src/index.ts', 'export const unrelated = 2;\n');
  repo.commit('unrelated');
  assert.equal(run(repo.root, args).key, base, 'an unrelated leaf keeps the key');

  repo.write('packages/a/src/index.ts', 'export const a = 2;\n');
  repo.commit('transitive dependency');
  const dependencyChanged = run(repo.root, args).key;
  assert.notEqual(dependencyChanged, base, 'a transitive dependency changes the key');

  repo.write('packages/b/src/index.ts', 'export const b = 2;\n');
  repo.commit('target');
  const targetChanged = run(repo.root, args).key;
  assert.notEqual(targetChanged, dependencyChanged, 'the target tree changes the key');

  repo.write('.nvmrc', '22\n');
  repo.commit('.nvmrc');
  const nvmrcChanged = run(repo.root, args).key;
  assert.notEqual(nvmrcChanged, targetChanged, '.nvmrc changes the key');

  repo.write('pnpm-lock.yaml', "lockfileVersion: '9.1'\n");
  repo.commit('lockfile');
  assert.notEqual(run(repo.root, args).key, nvmrcChanged, 'pnpm-lock.yaml changes the key');
});

test('the shard is part of the key', t => {
  const repo = createRepo(t);
  seedFixture(repo);
  repo.commit('initial');
  const base = run(repo.root, argsFor('@t/b')).key;
  const one = run(repo.root, argsFor('@t/b', 'test', ['--shard', 'rest-1'])).key;
  const two = run(repo.root, argsFor('@t/b', 'test', ['--shard', 'rest-2'])).key;
  assert.notEqual(one, base);
  assert.notEqual(one, two);
});

test('relative cross-workspace reads and root reads join the closure', t => {
  const repo = createRepo(t);
  seedFixture(repo);
  repo.commit('initial');
  const args = argsFor('reader');
  const base = run(repo.root, args).key;

  repo.write('packages/peer/src/shared.ts', 'export const peer = 2;\n');
  repo.commit('relative workspace read');
  const peerChanged = run(repo.root, args).key;
  assert.notEqual(peerChanged, base, 'a relative workspace read changes the key');

  repo.write('root-input.txt', 'root v2\n');
  repo.commit('root read');
  const rootChanged = run(repo.root, args).key;
  assert.notEqual(rootChanged, peerChanged, 'a root file read changes the key');

  repo.write('packages/unrelated/src/index.ts', 'export const unrelated = 3;\n');
  repo.commit('unrelated');
  assert.equal(run(repo.root, args).key, rootChanged, 'an unrelated leaf keeps the key');
});

test('group targets hash every workspace in the group', t => {
  const repo = createRepo(t);
  seedFixture(repo);
  repo.commit('initial');

  const webArgs = argsFor('web', 'typecheck');
  const packagesOneArgs = argsFor('packages-1', 'typecheck');
  const packagesTwoArgs = argsFor('packages-2', 'typecheck');
  const packagesThreeArgs = argsFor('packages-3', 'typecheck');
  const packagesFourArgs = argsFor('packages-4', 'typecheck');
  const packagesLintArgs = argsFor('packages', 'lint');
  const servicesLintArgs = argsFor('services-2', 'lint');
  const webOneLintArgs = argsFor('web-1', 'lint');
  const webTwoLintArgs = argsFor('web-2', 'lint');
  const trpcLintArgs = argsFor('trpc', 'lint');
  const webBase = run(repo.root, webArgs).key;
  const packagesOneBase = run(repo.root, packagesOneArgs).key;
  const packagesTwoBase = run(repo.root, packagesTwoArgs).key;
  const packagesThreeBase = run(repo.root, packagesThreeArgs).key;
  const packagesFourBase = run(repo.root, packagesFourArgs).key;
  const packagesLintBase = run(repo.root, packagesLintArgs).key;
  const servicesLintBase = run(repo.root, servicesLintArgs).key;
  const webOneLintBase = run(repo.root, webOneLintArgs).key;
  const webTwoLintBase = run(repo.root, webTwoLintArgs).key;
  const trpcLintBase = run(repo.root, trpcLintArgs).key;

  repo.write('apps/web/src/index.ts', 'export const web = 2;\n');
  repo.commit('web');
  assert.notEqual(run(repo.root, webArgs).key, webBase, 'web group hashes apps/web');
  assert.notEqual(run(repo.root, webOneLintArgs).key, webOneLintBase, 'web-1 lint hashes apps/web');
  assert.notEqual(run(repo.root, webTwoLintArgs).key, webTwoLintBase, 'web-2 lint hashes apps/web');
  assert.equal(
    run(repo.root, packagesOneArgs).key,
    packagesOneBase,
    'packages-1 excludes apps/web'
  );
  assert.equal(
    run(repo.root, packagesTwoArgs).key,
    packagesTwoBase,
    'packages-2 excludes apps/web'
  );
  const packagesAfterWeb = run(repo.root, packagesLintArgs).key;
  const servicesAfterWeb = run(repo.root, servicesLintArgs).key;
  const webOneLintAfterWeb = run(repo.root, webOneLintArgs).key;
  const webTwoLintAfterWeb = run(repo.root, webTwoLintArgs).key;
  assert.equal(packagesAfterWeb, packagesLintBase, 'packages lint excludes apps/web');
  assert.equal(servicesAfterWeb, servicesLintBase, 'services lint excludes apps/web');

  repo.write('apps/mobile/src/index.ts', 'export const mobile = 2;\n');
  repo.commit('mobile');
  assert.equal(
    run(repo.root, packagesLintArgs).key,
    packagesAfterWeb,
    'packages lint excludes apps/mobile'
  );
  assert.equal(
    run(repo.root, servicesLintArgs).key,
    servicesAfterWeb,
    'services lint excludes apps/mobile'
  );
  assert.equal(
    run(repo.root, webOneLintArgs).key,
    webOneLintAfterWeb,
    'web-1 lint excludes apps/mobile'
  );
  assert.equal(
    run(repo.root, webTwoLintArgs).key,
    webTwoLintAfterWeb,
    'web-2 lint excludes apps/mobile'
  );
  assert.notEqual(run(repo.root, trpcLintArgs).key, trpcLintBase, 'trpc lint includes apps/mobile');

  repo.write('packages/unrelated/src/index.ts', 'export const unrelated = 4;\n');
  repo.commit('unrelated');
  const packagesAfterUnrelated = run(repo.root, packagesLintArgs).key;
  assert.notEqual(
    packagesAfterUnrelated,
    packagesAfterWeb,
    'packages lint hashes its package workspace edits'
  );
  assert.equal(
    run(repo.root, servicesLintArgs).key,
    servicesAfterWeb,
    'services lint excludes package workspaces'
  );
  const packagesFourAfterUnrelated = run(repo.root, packagesFourArgs).key;
  assert.notEqual(
    packagesFourAfterUnrelated,
    packagesFourBase,
    'packages-4 hashes its package workspace edits'
  );
  assert.equal(
    run(repo.root, packagesOneArgs).key,
    packagesOneBase,
    'packages-1 leaves packages-4 workspaces out'
  );
  assert.equal(
    run(repo.root, packagesTwoArgs).key,
    packagesTwoBase,
    'packages-2 leaves packages-4 workspaces out'
  );

  repo.write(
    'services/reader/src/index.ts',
    "import { peer } from '../../../packages/peer/src/shared';\nimport root from '../../../root-input.txt';\nexport const value = [peer, root, 1];\n"
  );
  repo.commit('service edit');
  assert.notEqual(
    run(repo.root, servicesLintArgs).key,
    servicesAfterWeb,
    'services-2 lint hashes services/reader edits'
  );
  assert.equal(
    run(repo.root, packagesLintArgs).key,
    packagesAfterUnrelated,
    'packages lint excludes service workspaces'
  );

  // A service directory is outside the packages group and the packages
  // workspace is outside the services group: each group owns one side.
  assert.equal(
    run(repo.root, argsFor('packages', 'lint', ['--dirs', '["services/reader"]'])).cacheable,
    'false',
    'packages lint excludes service workspaces'
  );
  assert.equal(
    run(repo.root, argsFor('services-2', 'lint', ['--dirs', '["packages/peer"]'])).cacheable,
    'false',
    'services-2 lint excludes package workspaces'
  );

  repo.write('packages/peer/src/shared.ts', 'export const peer = 5;\n');
  repo.commit('packages-3 edit');
  assert.notEqual(
    run(repo.root, packagesThreeArgs).key,
    packagesThreeBase,
    'packages-3 hashes its package workspace edits'
  );
  assert.equal(
    run(repo.root, packagesTwoArgs).key,
    packagesTwoBase,
    'packages-2 leaves packages-3 workspaces out'
  );
  assert.equal(
    run(repo.root, packagesFourArgs).key,
    packagesFourAfterUnrelated,
    'packages-4 leaves packages-3 workspaces out'
  );
});

test('services-1 and services-2 lint keys isolate edits across the services/h boundary', t => {
  const repo = createRepo(t);
  seedFixture(repo);
  repo.write('services/alpha/package.json', JSON.stringify({ name: 'alpha' }) + '\n');
  repo.write('services/alpha/src/index.ts', 'export const alpha = 1;\n');
  repo.commit('initial');

  const s1Args = argsFor('services-1', 'lint');
  const s2Args = argsFor('services-2', 'lint');
  const s1Base = run(repo.root, s1Args).key;
  const s2Base = run(repo.root, s2Args).key;

  repo.write('services/alpha/src/index.ts', 'export const alpha = 2;\n');
  repo.commit('services-1 edit');
  assert.notEqual(run(repo.root, s1Args).key, s1Base, 'services-1 hashes services/alpha edits');
  assert.equal(run(repo.root, s2Args).key, s2Base, 'services-2 excludes services/alpha edits');
  assert.equal(
    run(repo.root, argsFor('services-1', 'lint', ['--dirs', '["services/reader"]'])).cacheable,
    'false',
    'services-1 excludes services-2 dirs'
  );
  assert.equal(
    run(repo.root, argsFor('services-2', 'lint', ['--dirs', '["services/alpha"]'])).cacheable,
    'false',
    'services-2 excludes services-1 dirs'
  );
});

test('an unresolved target or missing git object fails open', t => {
  const repo = createRepo(t);
  seedFixture(repo);
  repo.commit('initial');

  const unknown = runCli(repo.root, argsFor('does-not-exist'));
  assert.equal(unknown.cacheable, 'false');
  assert.equal(unknown.key, '');

  const badDirs = runCli(repo.root, argsFor('@t/b', 'test', ['--dirs', '["missing"]']));
  assert.equal(badDirs.cacheable, 'false');
  assert.equal(badDirs.key, '');

  repo.write('packages/untracked/package.json', JSON.stringify({ name: '@t/untracked' }) + '\n');
  const untracked = runCli(repo.root, argsFor('@t/untracked'));
  assert.equal(untracked.cacheable, 'false');
  assert.equal(untracked.key, '');
});

test('single-target CLI output matches in-process run and usage errors exit non-zero', t => {
  const repo = createRepo(t);
  seedFixture(repo);
  repo.commit('initial');
  const args = argsFor('@t/b');
  const inProcess = run(repo.root, args);
  assert.equal(inProcess.cacheable, 'true');
  assert.match(inProcess.key, /^ci-check-v1-test-t-b-[0-9a-f]{32}$/);

  const cli = spawnCli(repo.root, args);
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(
    cli.stdout,
    `key=${inProcess.key}\ncacheable=${inProcess.cacheable}\n`,
    'single-target CLI stdout matches the in-process run'
  );

  for (const invalid of [
    [...args, '--unknown-flag'],
    ['--kind', 'test', '--os', 'Linux', '--arch', 'X64', '--target'],
    ['--kind', 'bogus', '--target', '@t/b', '--os', 'Linux', '--arch', 'X64'],
  ]) {
    const usage = spawnCli(repo.root, invalid);
    assert.notEqual(usage.status, 0, `invalid flags must exit non-zero: ${invalid.join(' ')}`);
    assert.equal(usage.stdout, '', 'usage errors write no key output');
    assert.match(usage.stderr, /^usage:/m);
  }
});

test('partial selections distinguish direct roots, include dev for web, and hash lint plugins and repo wrangler configs', t => {
  const repo = createRepo(t);
  seedFixture(repo);
  repo.write('oxlint-plugin-drizzle.js', 'export default {};\n');
  repo.write('tools/oxlint/anti-slop/rules/r.ts', 'export const r = 1;\n');
  repo.write('dev/helper.ts', 'export const h = 1;\n');
  repo.write('services/sts/package.json', JSON.stringify({ name: 'cloudflare-sts' }) + '\n');
  repo.write('services/sts/src/index.ts', 'export const s = 1;\n');
  repo.write('services/uts/package.json', JSON.stringify({ name: 'cloudflare-uts' }) + '\n');
  repo.write('services/uts/src/index.ts', 'export const u = 1;\n');
  repo.commit('initial');

  // Direct roots vs transitive closure: @t/a and cloudflare-sts are both in packages-1;
  // selecting only @t/a vs both @t/a and cloudflare-sts must both be cacheable and distinct.
  const onlyA = run(repo.root, argsFor('packages-1', 'typecheck', ['--dirs', '["packages/a"]']));
  const bothAPeer = run(
    repo.root,
    argsFor('packages-1', 'typecheck', ['--dirs', '["packages/a","services/sts"]'])
  );
  assert.equal(onlyA.cacheable, 'true');
  assert.equal(bothAPeer.cacheable, 'true');
  assert.notEqual(
    onlyA.key,
    bothAPeer.key,
    'direct root selection changes key even within same group'
  );

  // Partial web typecheck includes dev/.
  const webPartialBefore = run(
    repo.root,
    argsFor('web', 'typecheck', ['--dirs', '["apps/web"]'])
  ).key;
  repo.write('dev/helper.ts', 'export const h = 2;\n');
  repo.commit('dev change');
  const webPartialAfter = run(
    repo.root,
    argsFor('web', 'typecheck', ['--dirs', '["apps/web"]'])
  ).key;
  assert.notEqual(webPartialBefore, webPartialAfter, 'partial web typecheck hashes dev/');

  // Root drizzle plugin and tools/oxlint rules invalidate lint keys.
  const lintBefore = run(repo.root, argsFor('trpc', 'lint')).key;
  repo.write('tools/oxlint/anti-slop/rules/r.ts', 'export const r = 2;\n');
  repo.commit('oxlint rule change');
  const lintAfterRule = run(repo.root, argsFor('trpc', 'lint')).key;
  assert.notEqual(lintBefore, lintAfterRule, 'tools/oxlint rule edits change lint key');

  repo.write('oxlint-plugin-drizzle.js', 'export default { v: 2 };\n');
  repo.commit('drizzle plugin change');
  const lintAfterPlugin = run(repo.root, argsFor('trpc', 'lint')).key;
  assert.notEqual(lintAfterRule, lintAfterPlugin, 'oxlint-plugin-drizzle.js edits change lint key');

  // Adding a root wrangler.json invalidates cloudflare-sts Worker shard test key,
  // while repo-wide policy suites (sts node suite, uts repo-script-*) stay uncacheable.
  const stsBefore = run(repo.root, argsFor('cloudflare-sts', 'test', ['--shard', 'rest-1']));
  assert.equal(stsBefore.cacheable, 'true');
  repo.write('wrangler.json', '{}\n');
  repo.commit('root wrangler');
  const stsAfter = run(repo.root, argsFor('cloudflare-sts', 'test', ['--shard', 'rest-1']));
  assert.equal(stsAfter.cacheable, 'true');
  assert.notEqual(
    stsBefore.key,
    stsAfter.key,
    'repo-wide wrangler configs invalidate STS test key'
  );
  assert.equal(
    run(repo.root, argsFor('cloudflare-sts', 'test', ['--shard', 'node'])).cacheable,
    'false',
    'cloudflare-sts node policy suite fails closed (uncacheable)'
  );
  assert.equal(
    run(repo.root, argsFor('services/sts', 'test', ['--shard', 'node'])).cacheable,
    'false',
    'services/sts dir target also fails closed for node policy suite'
  );
  assert.equal(
    run(repo.root, argsFor('cloudflare-uts', 'test', ['--shard', 'shard-1'])).cacheable,
    'true',
    'cloudflare-uts Worker shard stays cacheable'
  );
  for (const suite of [
    'repo-script-unit-1',
    'repo-script-unit-2',
    'repo-script-unit-3',
    'repo-script-repo',
    'repo-script-script',
  ]) {
    assert.equal(
      run(repo.root, argsFor('cloudflare-uts', 'test', ['--shard', suite])).cacheable,
      'false',
      `cloudflare-uts ${suite} policy suite fails closed (uncacheable)`
    );
    assert.equal(
      run(repo.root, argsFor('services/uts', 'test', ['--shard', suite])).cacheable,
      'false',
      `services/uts dir target also fails closed for ${suite} policy suite`
    );
  }

  // Editing patches/ invalidates check keys.
  repo.write('patches/dep.patch', 'v1\n');
  repo.commit('patch v1');
  const patchBefore = run(repo.root, argsFor('@t/a', 'test')).key;
  repo.write('patches/dep.patch', 'v2\n');
  repo.commit('patch v2');
  assert.notEqual(
    run(repo.root, argsFor('@t/a', 'test')).key,
    patchBefore,
    'patches/ changes invalidate check cache keys'
  );

  // Transitive relative imports from a root-read file invalidate keys.
  repo.write('root-helper.mjs', 'export const helper = 1;\n');
  repo.write(
    'root-entry.mjs',
    "import { helper } from './root-helper.mjs'; export const x = helper;\n"
  );
  repo.write('packages/a/src/root-consumer.ts', "import '../../../root-entry.mjs';\n");
  repo.commit('root transitive v1');
  const rootTransBefore = run(repo.root, argsFor('@t/a', 'test')).key;
  repo.write('root-helper.mjs', 'export const helper = 2;\n');
  repo.commit('root transitive v2');
  assert.notEqual(
    run(repo.root, argsFor('@t/a', 'test')).key,
    rootTransBefore,
    'transitive imports inside root-read files invalidate check cache keys'
  );
});

test('partial group targets intersect explicit dirs with the group shard', t => {
  const repo = createRepo(t);
  seedFixture(repo);
  repo.commit('initial');

  // packages/a (@t/a) -> packages-1, packages/b (@t/b) -> packages-2
  const bothDirs = '["packages/a","packages/b"]';
  const p1Before = run(repo.root, argsFor('packages-1', 'typecheck', ['--dirs', bothDirs]));
  const p2Before = run(repo.root, argsFor('packages-2', 'typecheck', ['--dirs', bothDirs]));
  assert.equal(p1Before.cacheable, 'true');
  assert.equal(p2Before.cacheable, 'true');
  assert.notEqual(p1Before.key, p2Before.key);

  // Editing packages/b (in packages-2 only, not a dep of packages/a) must NOT
  // invalidate packages-1's partial key, while it MUST invalidate packages-2.
  repo.write('packages/b/src/index.ts', 'export const b = 99;\n');
  repo.commit('edit b only');
  const p1After = run(repo.root, argsFor('packages-1', 'typecheck', ['--dirs', bothDirs]));
  const p2After = run(repo.root, argsFor('packages-2', 'typecheck', ['--dirs', bothDirs]));
  assert.equal(p1After.cacheable, 'true');
  assert.equal(p2After.cacheable, 'true');
  assert.equal(p1After.key, p1Before.key, 'packages-1 partial key ignores packages-2 edits');
  assert.notEqual(p2After.key, p2Before.key, 'packages-2 partial key changes on packages-2 edits');
});

test('build targets produce deterministic keys invalidated by workspace source changes', t => {
  const repo = createRepo(t);
  seedFixture(repo);
  repo.write('apps/ai-gateway/package.json', JSON.stringify({ name: 'ai-gateway' }) + '\n');
  repo.write('apps/ai-gateway/src/index.ts', 'export const gateway = 1;\n');
  repo.write('apps/web/.env', 'ENV=v1\n');
  repo.write('apps/web/.env.test', 'TEST=v1\n');
  repo.commit('initial');

  const webArgs = argsFor('apps/web', 'build');
  const gatewayArgs = argsFor('apps/ai-gateway', 'build');
  const webFirst = run(repo.root, webArgs);
  const webSecond = run(repo.root, webArgs);
  const gatewayFirst = run(repo.root, gatewayArgs);
  const gatewaySecond = run(repo.root, gatewayArgs);
  assert.equal(webFirst.cacheable, 'true');
  assert.equal(gatewayFirst.cacheable, 'true');
  assert.equal(webFirst.key, webSecond.key);
  assert.equal(gatewayFirst.key, gatewaySecond.key);
  assert.match(webFirst.key, /^ci-check-v1-build-apps-web-[0-9a-f]{32}$/);
  assert.match(gatewayFirst.key, /^ci-check-v1-build-apps-ai-gateway-[0-9a-f]{32}$/);
  assert.notEqual(webFirst.key, gatewayFirst.key);

  repo.write('apps/web/src/index.ts', 'export const web = 2;\n');
  repo.commit('web source');
  assert.notEqual(run(repo.root, webArgs).key, webFirst.key, 'web source changes the web key');
  assert.equal(
    run(repo.root, gatewayArgs).key,
    gatewayFirst.key,
    'web source changes leave the gateway key alone'
  );

  repo.write('apps/web/.env', 'ENV=v2\n');
  repo.commit('web env');
  const gatewayAfterEnv = run(repo.root, gatewayArgs).key;
  assert.notEqual(
    gatewayAfterEnv,
    gatewayFirst.key,
    'the web env files copied into the gateway build change its key'
  );

  repo.write('apps/ai-gateway/src/index.ts', 'export const gateway = 2;\n');
  repo.commit('gateway source');
  assert.notEqual(
    run(repo.root, gatewayArgs).key,
    gatewayAfterEnv,
    'gateway source changes the gateway key'
  );
});

test('lint-only root inputs change lint keys without moving typecheck or test keys', t => {
  const repo = createRepo(t);
  seedFixture(repo);
  repo.write('.oxlintrc.json', '{}\n');
  repo.write('tools/oxlint/rule.ts', 'export const rule = 1;\n');
  repo.write('scripts/lint-all.sh', '#!/usr/bin/env bash\n');
  repo.write('.github/workflows/ci.yml', 'name: CI\n');
  repo.commit('initial');

  const kinds = ['lint', 'typecheck', 'test'];
  const keys = {};
  for (const kind of kinds) {
    const before = run(repo.root, argsFor('@t/b', kind)).key;
    assert.match(before, new RegExp(`^ci-check-v1-${kind}-t-b-[0-9a-f]{32}$`));
    keys[kind] = [before];
  }

  for (const [file, content] of [
    ['.oxlintrc.json', '{"rules": {}}\n'],
    ['tools/oxlint/rule.ts', 'export const rule = 2;\n'],
    ['scripts/lint-all.sh', '#!/usr/bin/env bash\nexit 0\n'],
  ]) {
    repo.write(file, content);
    repo.commit(`edit ${file}`);
    for (const kind of kinds) {
      const after = run(repo.root, argsFor('@t/b', kind)).key;
      if (kind === 'lint') {
        assert.notEqual(after, keys[kind].at(-1), `${file} changes the lint key`);
      } else {
        assert.equal(after, keys[kind][0], `${file} leaves the ${kind} key stable`);
      }
      keys[kind].push(after);
    }
  }

  for (const file of ['.github/workflows/ci.yml', '.github/actions/ci-tools/action.yml']) {
    repo.write(file, 'name: CI\n# edit\n');
    repo.commit(`edit ${file}`);
    for (const kind of kinds) {
      const after = run(repo.root, argsFor('@t/b', kind)).key;
      assert.notEqual(after, keys[kind].at(-1), `${file} changes the ${kind} key`);
      keys[kind].push(after);
    }
  }
});

test('batch workspaces reports the same key as one target at a time', t => {
  const repo = createRepo(t);
  seedFixture(repo);
  repo.commit('initial');
  const targets = ['packages/a', 'packages/b', '@t/peer', 'apps/web'];
  const result = spawnSync(
    process.execPath,
    [
      SCRIPT,
      '--batch-workspaces',
      '--kind',
      'typecheck',
      '--os',
      'Linux',
      '--arch',
      'X64',
      '--workspaces',
      JSON.stringify(targets),
    ],
    { cwd: repo.root, encoding: 'utf8', env: { ...process.env } }
  );
  assert.equal(result.status, 0, result.stderr);
  const entries = JSON.parse(result.stdout);
  assert.equal(entries.length, targets.length);
  for (const entry of entries) {
    const single = run(repo.root, argsFor(entry.target, 'typecheck'));
    assert.equal(entry.key, single.key, `${entry.target} batch key matches its single key`);
    assert.equal(entry.cacheable, true);
  }

  const all = spawnSync(
    process.execPath,
    [SCRIPT, '--batch-workspaces', '--kind', 'test', '--os', 'Linux', '--arch', 'X64'],
    { cwd: repo.root, encoding: 'utf8', env: { ...process.env } }
  );
  assert.equal(all.status, 0, all.stderr);
  const allTargets = JSON.parse(all.stdout).map(entry => entry.target);
  assert.deepEqual(allTargets, [
    'apps/extension',
    'apps/mobile',
    'apps/web',
    'packages/a',
    'packages/b',
    'packages/peer',
    'packages/unrelated',
    'services/reader',
  ]);
});

test('every required ROOT_FILES_BY_KIND entry exists in the live repository', () => {
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  const optional = new Set([
    'tsconfig.json',
    'tsconfig.base.json',
    '.npmrc',
    '.pnpmfile.cjs',
    '.pnpmfile.mjs',
  ]);
  const entries = new Set(Object.values(ROOT_FILES_BY_KIND).flat());
  for (const entry of entries) {
    if (optional.has(entry)) continue;
    assert.equal(
      existsSync(join(repoRoot, entry)),
      true,
      `ROOT_FILES_BY_KIND entry missing: ${entry}`
    );
  }
  for (const kind of Object.keys(ROOT_FILES_BY_KIND)) {
    assert.equal(
      ROOT_FILES_BY_KIND[kind].includes('.github/workflows/ci.yml'),
      true,
      `${kind} hashes .github/workflows/ci.yml`
    );
  }
  for (const lintOnly of [
    '.oxlintrc.json',
    'oxlint-plugin-drizzle.js',
    'tools/oxlint',
    'apps/mobile/.oxlintrc.json',
    'scripts/lint-all.sh',
  ]) {
    for (const kind of ['test', 'typecheck']) {
      assert.equal(
        ROOT_FILES_BY_KIND[kind].includes(lintOnly),
        false,
        `${kind} must not hash lint-only input ${lintOnly}`
      );
    }
    assert.equal(ROOT_FILES_BY_KIND.lint.includes(lintOnly), true, `lint hashes ${lintOnly}`);
  }
});

test('storybook typecheck target hashes apps/storybook independently of web and dev', t => {
  const repo = createRepo(t);
  seedFixture(repo);
  repo.write('apps/storybook/package.json', JSON.stringify({ name: '@kilocode/storybook' }) + '\n');
  repo.write('apps/storybook/src/index.ts', 'export const story = 1;\n');
  repo.write('dev/helper.ts', 'export const dev = 1;\n');
  repo.commit('initial');

  const webArgs = argsFor('web', 'typecheck');
  const storybookArgs = argsFor('storybook', 'typecheck');
  const webBase = run(repo.root, webArgs);
  const storybookBase = run(repo.root, storybookArgs);
  assert.equal(storybookBase.cacheable, 'true', 'storybook target is cacheable');
  assert.notEqual(storybookBase.key, webBase.key, 'storybook and web keys are distinct');

  repo.write('apps/storybook/src/index.ts', 'export const story = 2;\n');
  repo.commit('storybook-edit');
  const storybookAfterStory = run(repo.root, storybookArgs).key;
  assert.notEqual(storybookAfterStory, storybookBase.key, 'storybook key tracks apps/storybook');
  assert.equal(run(repo.root, webArgs).key, webBase.key, 'web key ignores apps/storybook');

  repo.write('dev/helper.ts', 'export const dev = 2;\n');
  repo.commit('dev-edit');
  assert.notEqual(run(repo.root, webArgs).key, webBase.key, 'web key tracks dev');
  assert.equal(
    run(repo.root, storybookArgs).key,
    storybookAfterStory,
    'storybook key excludes dev'
  );
});

test('root pnpm configuration and hook files invalidate every check kind', t => {
  const repo = createRepo(t);
  seedFixture(repo);
  repo.commit('initial');

  const kinds = ['test', 'typecheck', 'lint', 'build'];
  const baseline = Object.fromEntries(
    kinds.map(kind => [kind, run(repo.root, argsFor('@t/b', kind)).key])
  );

  for (const [file, v1, v2] of [
    ['.npmrc', 'shamefully-hoist=true\n', 'shamefully-hoist=false\n'],
    [
      '.pnpmfile.cjs',
      'module.exports = { hooks: { readPackage(pkg) { return pkg; } } };\n',
      'module.exports = { hooks: { readPackage(pkg) { pkg.dependencies = {}; return pkg; } } };\n',
    ],
    [
      '.pnpmfile.mjs',
      'export const hooks = { readPackage(pkg) { return pkg; } };\n',
      'export const hooks = { readPackage(pkg) { pkg.dependencies = {}; return pkg; } };\n',
    ],
  ]) {
    repo.write(file, v1);
    repo.commit(`add ${file}`);
    const afterAdd = {};
    for (const kind of kinds) {
      afterAdd[kind] = run(repo.root, argsFor('@t/b', kind)).key;
      assert.notEqual(afterAdd[kind], baseline[kind], `adding ${file} invalidates ${kind}`);
    }

    repo.write(file, v2);
    repo.commit(`edit ${file}`);
    for (const kind of kinds) {
      const afterEdit = run(repo.root, argsFor('@t/b', kind)).key;
      assert.notEqual(afterEdit, afterAdd[kind], `editing ${file} invalidates ${kind}`);
      baseline[kind] = afterEdit;
    }
  }
});

test('configured pnpmfile paths in .npmrc and pnpm-workspace.yaml are hashed and external paths fail open', t => {
  const repo = createRepo(t);
  seedFixture(repo);
  repo.write(
    'scripts/custom-pnpmfile.cjs',
    'const helper = require("./custom-pnpm-helper.cjs");\nmodule.exports = { hooks: { readPackage: helper } };\n'
  );
  repo.write('scripts/custom-pnpm-helper.cjs', 'module.exports = pkg => pkg;\n');
  repo.write('.npmrc', 'pnpmfile=scripts/custom-pnpmfile.cjs\n');
  repo.commit('configure pnpmfile via .npmrc');

  const kinds = ['test', 'typecheck', 'lint', 'build'];
  const npmrcKeys = Object.fromEntries(
    kinds.map(kind => {
      const res = run(repo.root, argsFor('@t/b', kind));
      assert.equal(res.cacheable, 'true', `${kind} is cacheable with repo-relative pnpmfile`);
      return [kind, res.key];
    })
  );

  repo.write(
    'scripts/custom-pnpmfile.cjs',
    'const helper = require("./custom-pnpm-helper.cjs");\nmodule.exports = { hooks: { readPackage: p => helper(p) } };\n'
  );
  repo.commit('edit configured pnpmfile');
  const afterHookEdit = {};
  for (const kind of kinds) {
    afterHookEdit[kind] = run(repo.root, argsFor('@t/b', kind)).key;
    assert.notEqual(
      afterHookEdit[kind],
      npmrcKeys[kind],
      `editing configured pnpmfile invalidates ${kind}`
    );
  }

  // Relative helper required by the configured pnpmfile also invalidates every check kind.
  repo.write('scripts/custom-pnpm-helper.cjs', 'module.exports = pkg => ({ ...pkg });\n');
  repo.commit('edit helper imported by configured pnpmfile');
  for (const kind of kinds) {
    assert.notEqual(
      run(repo.root, argsFor('@t/b', kind)).key,
      afterHookEdit[kind],
      `editing helper required by pnpmfile invalidates ${kind}`
    );
  }

  // pnpmfile configured in pnpm-workspace.yaml is also hashed across every check kind.
  repo.write('.npmrc', '');
  repo.write('scripts/ws-pnpmfile.cjs', 'module.exports = { hooks: {} };\n');
  repo.write(
    'pnpm-workspace.yaml',
    'packages:\n  - apps/*\n  - packages/*\n  - services/*\npnpmfile: scripts/ws-pnpmfile.cjs\n'
  );
  repo.commit('configure pnpmfile in pnpm-workspace.yaml');
  const wsKeys = Object.fromEntries(
    kinds.map(kind => [kind, run(repo.root, argsFor('@t/b', kind)).key])
  );
  repo.write('scripts/ws-pnpmfile.cjs', 'module.exports = { hooks: { readPackage: p => p } };\n');
  repo.commit('edit pnpm-workspace.yaml pnpmfile');
  for (const kind of kinds) {
    assert.notEqual(
      run(repo.root, argsFor('@t/b', kind)).key,
      wsKeys[kind],
      `editing workspace-configured pnpmfile invalidates ${kind}`
    );
  }

  // Zero-indent YAML block list under pnpmfile: is parsed and hashed.
  repo.write('scripts/zero-indent-hook.cjs', 'module.exports = { hooks: {} };\n');
  repo.write(
    'pnpm-workspace.yaml',
    'packages:\n  - apps/*\n  - packages/*\n  - services/*\npnpmfile:\n- scripts/zero-indent-hook.cjs\n'
  );
  repo.commit('configure zero-indent YAML list pnpmfile');
  const zeroIndentKeys = Object.fromEntries(
    kinds.map(kind => {
      const res = run(repo.root, argsFor('@t/b', kind));
      assert.equal(res.cacheable, 'true', `${kind} is cacheable for zero-indent YAML list`);
      return [kind, res.key];
    })
  );
  repo.write(
    'scripts/zero-indent-hook.cjs',
    'module.exports = { hooks: { readPackage: p => p } };\n'
  );
  repo.commit('edit zero-indent YAML list pnpmfile');
  for (const kind of kinds) {
    assert.notEqual(
      run(repo.root, argsFor('@t/b', kind)).key,
      zeroIndentKeys[kind],
      `editing zero-indent YAML list pnpmfile invalidates ${kind}`
    );
  }

  // Quoted YAML keys ("pnpmfile", 'globalPnpmfile') are parsed and hashed.
  repo.write('scripts/quoted-key-hook.cjs', 'module.exports = { hooks: {} };\n');
  repo.write(
    'pnpm-workspace.yaml',
    'packages:\n  - apps/*\n  - packages/*\n  - services/*\n"pnpmfile": scripts/quoted-key-hook.cjs\n'
  );
  repo.commit('configure quoted-key pnpmfile');
  const quotedKeyKeys = Object.fromEntries(
    kinds.map(kind => {
      const res = run(repo.root, argsFor('@t/b', kind));
      assert.equal(res.cacheable, 'true', `${kind} is cacheable for quoted YAML key`);
      return [kind, res.key];
    })
  );
  repo.write(
    'scripts/quoted-key-hook.cjs',
    'module.exports = { hooks: { readPackage: p => p } };\n'
  );
  repo.commit('edit quoted-key pnpmfile');
  for (const kind of kinds) {
    assert.notEqual(
      run(repo.root, argsFor('@t/b', kind)).key,
      quotedKeyKeys[kind],
      `editing quoted-key pnpmfile invalidates ${kind}`
    );
  }

  // External, parent-escaping, env-expanded, empty, tagged, or unrecognized pnpmfile
  // configurations must fail closed to uncacheable.
  for (const [file, content] of [
    ['.npmrc', 'pnpmfile=/etc/pnpmfile.cjs\n'],
    ['.npmrc', 'pnpmfile=../outside.cjs\n'],
    ['.npmrc', 'pnpmfile=\n'],
    ['.npmrc', 'global-pnpmfile=${HOME}/hooks.cjs\n'],
    [
      'pnpm-workspace.yaml',
      'packages:\n  - apps/*\n  - packages/*\n  - services/*\npnpmfile:\n  - ../outside.cjs\n',
    ],
    [
      'pnpm-workspace.yaml',
      'packages:\n  - apps/*\n  - packages/*\n  - services/*\npnpmfile: !str scripts/ws-pnpmfile.cjs\n',
    ],
    ['pnpm-workspace.yaml', 'packages:\n  - apps/*\n  - packages/*\n  - services/*\npnpmfile:\n'],
    [
      'pnpm-workspace.yaml',
      'packages:\n  - apps/*\n  - packages/*\n  - services/*\npnpmfile: null\n',
    ],
  ]) {
    repo.write('.npmrc', '');
    repo.write('pnpm-workspace.yaml', 'packages:\n  - apps/*\n  - packages/*\n  - services/*\n');
    repo.write(file, content);
    repo.commit(`external pnpmfile in ${file}`);
    const res = run(repo.root, argsFor('@t/b', 'test'));
    assert.equal(res.cacheable, 'false', `must fail open for ${file}: ${content.trim()}`);
    assert.equal(res.key, '');
  }
});

test('a stale scan keeps the pre-edit key so repo mutation invalidation is load-bearing', t => {
  const repo = createRepo(t);
  seedFixture(repo);
  repo.commit('initial');
  const args = argsFor('@t/b');
  const before = run(repo.root, args);
  assert.equal(before.cacheable, 'true');
  assert.match(before.key, /^ci-check-v1-test-t-b-[0-9a-f]{32}$/);

  const previousCwd = process.cwd();
  process.chdir(repo.root);
  let staleKey;
  try {
    const staleScan = createCheckCacheKeyScan(repo.root);
    assert.ok(staleScan, 'scan builds on the fixture repo');
    const warm = computeCheckCacheKey({
      kind: 'test',
      target: '@t/b',
      os: 'Linux',
      arch: 'X64',
      cwd: repo.root,
      scan: staleScan,
    });
    assert.equal(warm.key, before.key, 'the warmed scan matches the initial key');
    repo.write('packages/b/src/index.ts', 'export const b = 2;\n');
    repo.commit('workspace edit');
    staleKey = computeCheckCacheKey({
      kind: 'test',
      target: '@t/b',
      os: 'Linux',
      arch: 'X64',
      cwd: repo.root,
      scan: staleScan,
    }).key;
  } finally {
    process.chdir(previousCwd);
  }
  assert.equal(staleKey, before.key, 'a deliberately stale scan yields the old key');
  const after = run(repo.root, args);
  assert.equal(after.cacheable, 'true');
  assert.notEqual(after.key, staleKey, 'the invalidated repo scan yields the new key');
});

test('a shared scan yields the same keys as one target at a time', t => {
  const repo = createRepo(t);
  seedFixture(repo);
  repo.commit('initial');
  // relativeReferences scans the process working directory, so the parity
  // comparison must run rooted at the fixture, not in this test process.
  repo.write(
    'parity.mjs',
    `import { computeCheckCacheKey, createCheckCacheKeyScan } from ${JSON.stringify(SCRIPT)};
const scan = createCheckCacheKeyScan(process.cwd());
if (!scan) throw new Error('shared scan failed to build on the fixture repo');
const out = {};
for (const target of ['@t/b', 'reader', 'web', 'kilo-extension', '@t/unrelated']) {
  for (const shard of ['', 'shard-1']) {
    const base = { kind: 'test', target, shard, os: 'Linux', arch: 'X64', cwd: process.cwd() };
    out[target + '#' + shard] = { alone: computeCheckCacheKey(base), shared: computeCheckCacheKey({ ...base, scan }) };
  }
}
console.log(JSON.stringify(out));
`
  );
  const runParity = () => {
    const result = spawnSync(process.execPath, ['parity.mjs'], {
      cwd: repo.root,
      encoding: 'utf8',
      env: { ...process.env },
    });
    assert.equal(result.status, 0, `parity script failed: ${result.stderr}`);
    return JSON.parse(result.stdout.trim().split('\n').at(-1));
  };
  const before = runParity();
  for (const [id, pair] of Object.entries(before)) {
    assert.equal(pair.alone.cacheable, true, `${id} is cacheable in the fixture`);
    assert.deepEqual(pair.shared, pair.alone, id);
  }
  // The reader reaches the peer only through a relative reference; changing
  // the peer must move both reader keys identically.
  repo.write('packages/peer/src/shared.ts', 'export const peer = 2;\n');
  repo.commit('peer change');
  const after = runParity();
  assert.equal(
    after['reader#'].alone.cacheable,
    true,
    'reader stays cacheable after the peer change'
  );
  assert.notEqual(after['reader#'].alone.key, before['reader#'].alone.key);
  assert.deepEqual(after['reader#'].shared, after['reader#'].alone);
});

test('a lazy shared scan matches standalone and eager scans across targets and literal dirs', t => {
  const repo = createRepo(t);
  seedFixture(repo);
  repo.write(
    'apps/[id]/package.json',
    JSON.stringify({ name: '@t/glob', scripts: { test: 'true' } }) + '\n'
  );
  repo.write(
    'apps/[id]/src/index.ts',
    "import '../../../packages/peer/src/shared';\nexport const glob = 1;\n"
  );
  repo.commit('initial');
  repo.write(
    'parity-lazy.mjs',
    `import { computeCheckCacheKey, createCheckCacheKeyScan } from ${JSON.stringify(SCRIPT)};
import { relativeReferences } from ${JSON.stringify(AFFECTED)};
const lazyScan = createCheckCacheKeyScan(process.cwd());
if (!lazyScan) throw new Error('lazy scan failed to build on the fixture repo');
const allRefs = relativeReferences(lazyScan.workspaces.allDirs);
const eagerScan = {
  workspaces: lazyScan.workspaces,
  hashes: new Map(),
  referencesFor: dirs =>
    allRefs.filter(([reader]) => dirs.some(dir => reader === dir || reader.startsWith(dir + '/'))),
};
const cases = [
  ['test', '@t/b'],
  ['test', '@t/unrelated'],
  ['test', 'reader'],
  ['test', 'web'],
  ['test', '@t/glob'],
  ['typecheck', 'web'],
];
const out = {};
for (const [kind, target] of cases) {
  const base = { kind, target, shard: '', os: 'Linux', arch: 'X64', cwd: process.cwd() };
  out[kind + ':' + target] = {
    alone: computeCheckCacheKey(base),
    lazy: computeCheckCacheKey({ ...base, scan: lazyScan }),
    eager: computeCheckCacheKey({ ...base, scan: eagerScan }),
  };
}
const dotRefsLazy = lazyScan.referencesFor(['.']);
const dotRefsStandalone = relativeReferences(['.']);
if (JSON.stringify(dotRefsLazy) !== JSON.stringify(dotRefsStandalone)) {
  throw new Error('lazy referencesFor(["."]) diverged from relativeReferences(["."])');
}
if (dotRefsLazy.length === 0) {
  throw new Error('expected non-empty references for "."');
}
console.log(JSON.stringify(out));
`
  );
  const result = spawnSync(process.execPath, ['parity-lazy.mjs'], {
    cwd: repo.root,
    encoding: 'utf8',
    env: { ...process.env },
  });
  assert.equal(result.status, 0, `parity script failed: ${result.stderr}`);
  const parsed = JSON.parse(result.stdout.trim().split('\n').at(-1));
  for (const [id, pair] of Object.entries(parsed)) {
    assert.equal(pair.alone.cacheable, true, `${id} is cacheable in the fixture`);
    assert.deepEqual(pair.lazy, pair.alone, `${id} lazy scan matches standalone`);
    assert.deepEqual(pair.eager, pair.alone, `${id} eager scan matches standalone`);
  }
});

test('an untracked duplicate workspace manifest cannot move or disable keys', t => {
  const repo = createRepo(t);
  seedFixture(repo);
  repo.commit('initial');
  const args = argsFor('@t/b');
  const clean = run(repo.root, args);
  assert.equal(clean.cacheable, 'true');
  // Untracked twin of @t/a inside the workspace glob: discovery sees it on
  // disk, but the key loader must only read tracked manifests.
  repo.write('packages/evil/package.json', JSON.stringify({ name: '@t/a' }) + '\n');
  repo.write('packages/evil/src/index.ts', 'export const evil = 1;\n');
  const withUntracked = run(repo.root, args);
  assert.deepEqual(withUntracked, clean);
});
