import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  FAMILY_WARMERS,
  inspectOutputTree,
  parsePrewarmArgs,
  publishWarmedCache,
} from './kwf-prewarm-transforms.mjs';

const scriptPath = fileURLToPath(new URL('./kwf-prewarm-transforms.mjs', import.meta.url));
const repoRoot = resolve(dirname(scriptPath), '..', '..');

function writeFile(path, body = 'x') {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

function writeExecutable(path, body) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function makeTempDir(t, name = 'kwf-prewarm-test-') {
  const dir = mkdtempSync(join(tmpdir(), name));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('parsePrewarmArgs accepts only the allowlisted family flag and normalized out', () => {
  assert.deepEqual(parsePrewarmArgs(['--family', 'web', '--out', '/tmp/transforms']), {
    family: 'web',
    out: '/tmp/transforms',
  });
  assert.deepEqual(parsePrewarmArgs(['--out=/tmp/transforms', '--family=workers']), {
    family: 'workers',
    out: '/tmp/transforms',
  });
  assert.throws(
    () => parsePrewarmArgs(['--family', 'other', '--out', '/tmp/transforms']),
    /unknown family other/
  );
  assert.throws(
    () => parsePrewarmArgs(['--family', 'web', '--out', 'relative/transforms']),
    /normalized absolute path/
  );
  assert.throws(
    () => parsePrewarmArgs(['--family', 'web', '--out', '/tmp/../tmp/transforms']),
    /normalized absolute path/
  );
  assert.throws(
    () => parsePrewarmArgs(['--family', 'web', '--out', '/tmp/transforms', '--bogus']),
    /unknown argument --bogus/
  );
  assert.throws(
    () => parsePrewarmArgs(['--family', 'web', '--out', '/tmp/transforms', '--family', 'mobile']),
    /duplicate --family/
  );
});

test('the CLI rejects unknown arguments, non-allowlisted families, and relative output paths', () => {
  const cases = [
    { args: ['--family', 'other', '--out', '/tmp/out'], message: /unknown family other/ },
    { args: ['--family', 'web'], message: /--out is required/ },
    { args: ['--out=/tmp/out'], message: /--family is required/ },
    { args: ['--family', 'web', '--out', 'relative/out'], message: /normalized absolute path/ },
    { args: ['--family', 'web', '--out', '/tmp/../tmp/out'], message: /normalized absolute path/ },
    {
      args: ['--family', 'web', '--out', '/tmp/out', '--bogus'],
      message: /unknown argument --bogus/,
    },
    {
      args: ['--family', 'web', '--out', '/tmp/out', '--family', 'mobile'],
      message: /duplicate --family/,
    },
  ];
  for (const { args, message } of cases) {
    const result = spawnSync(process.execPath, [scriptPath, ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.notEqual(result.status, 0, args.join(' '));
    assert.match(result.stderr, message);
    assert.equal(result.stdout, '', 'failed parse must not emit a JSON summary');
  }
});

test('publishWarmedCache publishes only jest transform cache entries including maps', t => {
  const root = makeTempDir(t);
  const cacheRoot = join(root, 'cache');
  writeFile(
    join(cacheRoot, 'jest', 'jest-transform-cache-abc', 'ab', 'transformed.js'),
    'transform'
  );
  writeFile(join(cacheRoot, 'jest', 'jest-transform-cache-abc', 'ab', 'transformed.js.map'), 'map');
  writeFile(join(cacheRoot, 'jest', 'jest-transform-cache-extra'), 'single');
  writeFile(join(cacheRoot, 'jest', 'haste-map-abc'), 'haste');
  writeFile(join(cacheRoot, 'jest', 'perf-cache-abc'), 'perf');
  const out = join(root, 'transforms');
  const counts = publishWarmedCache('web', cacheRoot, out);
  assert.deepEqual(readdirSync(out), ['jest']);
  assert.deepEqual(readdirSync(join(out, 'jest')).sort(), [
    'jest-transform-cache-abc',
    'jest-transform-cache-extra',
  ]);
  assert.equal(counts.files, 3);
  assert.equal(
    counts.bytes,
    Buffer.byteLength('transform') + Buffer.byteLength('map') + Buffer.byteLength('single')
  );
  assert.equal(
    readFileSync(join(out, 'jest', 'jest-transform-cache-abc', 'ab', 'transformed.js'), 'utf8'),
    'transform'
  );
  assert.equal(
    readFileSync(join(out, 'jest', 'jest-transform-cache-abc', 'ab', 'transformed.js.map'), 'utf8'),
    'map'
  );
  assert.throws(() => publishWarmedCache('web', cacheRoot, out), /output path already exists/);
});

test('publishWarmedCache preserves workers SSR optimizer cache entries', t => {
  const root = makeTempDir(t);
  const cacheRoot = join(root, 'cache');
  writeFile(
    join(cacheRoot, 'vite-cloud-agent-next', 'vitest', 'deadbeef', 'deps_ssr', '_metadata.json'),
    '{}'
  );
  writeFile(
    join(cacheRoot, 'vite-cloud-agent-next', 'vitest', 'deadbeef', 'deps_ssr', 'chunk.js'),
    'export const chunk = true;\n'
  );
  writeFile(
    join(cacheRoot, 'vite-cloud-agent-next', 'vitest', 'deadbeef', 'results.json'),
    '{"stale":true}\n'
  );
  writeFile(
    join(cacheRoot, 'vite-cloud-agent-next', 'vitest', 'deadbeef', 'deps_ssr_other.js'),
    'stale'
  );
  const out = join(root, 'transforms');
  const counts = publishWarmedCache('workers', cacheRoot, out);
  assert.deepEqual(readdirSync(out), ['vite-cloud-agent-next']);
  assert.equal(
    readFileSync(
      join(out, 'vite-cloud-agent-next', 'vitest', 'deadbeef', 'deps_ssr', '_metadata.json'),
      'utf8'
    ),
    '{}'
  );
  assert.deepEqual(readdirSync(join(out, 'vite-cloud-agent-next', 'vitest', 'deadbeef')), [
    'deps_ssr',
  ]);
  assert.equal(counts.files, 2);
});

test('publishWarmedCache requires workers deps_ssr output', t => {
  const root = makeTempDir(t);
  const cacheRoot = join(root, 'cache');
  mkdirSync(join(cacheRoot, 'vite-cloud-agent-next', 'vitest', 'deadbeef', 'deps_ssr'), {
    recursive: true,
  });
  writeFile(
    join(cacheRoot, 'vite-cloud-agent-next', 'vitest', 'deadbeef', 'other', 'chunk.js'),
    'chunk'
  );
  assert.throws(
    () => publishWarmedCache('workers', cacheRoot, join(root, 'transforms')),
    /no SSR optimizer deps_ssr cache/
  );
});

test('publishWarmedCache preserves mobile metadata and rejects missing metadata', t => {
  const root = makeTempDir(t);
  const cacheRoot = join(root, 'cache');
  writeFile(join(cacheRoot, 'mobile', '_metadata.json'), '{"version":"1"}');
  writeFile(join(cacheRoot, 'mobile', 'files', 'entry.json'), '{"id":1}');
  const out = join(root, 'transforms');
  const counts = publishWarmedCache('mobile', cacheRoot, out);
  assert.deepEqual(readdirSync(out), ['mobile']);
  assert.equal(readFileSync(join(out, 'mobile', '_metadata.json'), 'utf8'), '{"version":"1"}');
  assert.equal(readFileSync(join(out, 'mobile', 'files', 'entry.json'), 'utf8'), '{"id":1}');
  assert.equal(counts.files, 2);

  const missingRoot = join(root, 'missing-cache');
  writeFile(join(missingRoot, 'mobile', 'files', 'entry.json'), '{}');
  assert.throws(
    () => publishWarmedCache('mobile', missingRoot, join(root, 'missing-out')),
    /no _metadata\.json/
  );
});

test('publishWarmedCache rejects a mobile cache with only metadata', t => {
  const root = makeTempDir(t);
  const cacheRoot = join(root, 'cache');
  writeFile(join(cacheRoot, 'mobile', '_metadata.json'), '{"version":"1"}');
  const out = join(root, 'transforms');
  assert.throws(
    () => publishWarmedCache('mobile', cacheRoot, out),
    /mobile warm produced no module cache entries/
  );
  assert.equal(existsSync(join(out, 'mobile')), false, 'empty mobile cache must not publish');
  assert.equal(existsSync(out), false, 'failed publish must remove a newly created out directory');
});

test('publishWarmedCache preserves a pre-existing out directory on failure', t => {
  const root = makeTempDir(t);
  const cacheRoot = join(root, 'missing-cache');
  const newOut = join(root, 'new-out');
  assert.throws(
    () => publishWarmedCache('mobile', cacheRoot, newOut),
    /no mobile fs module cache directory/
  );
  assert.equal(
    existsSync(newOut),
    false,
    'failed publish must remove a newly created out directory'
  );

  const existingOut = join(root, 'existing-out');
  mkdirSync(existingOut);
  assert.throws(
    () => publishWarmedCache('mobile', cacheRoot, existingOut),
    /no mobile fs module cache directory/
  );
  assert.equal(existsSync(existingOut), true, 'pre-existing out directory must be preserved');
});

test('inspectOutputTree rejects symlinks and hardlinked output files', t => {
  const root = makeTempDir(t);
  const symlinked = join(root, 'symlinked');
  writeFile(join(symlinked, 'file'), 'x');
  symlinkSync(join(symlinked, 'file'), join(symlinked, 'link'));
  assert.throws(() => inspectOutputTree(symlinked), /symlink not allowed in output/);

  const hardlinked = join(root, 'hardlinked');
  writeFile(join(hardlinked, 'one'), 'x');
  linkSync(join(hardlinked, 'one'), join(hardlinked, 'two'));
  assert.throws(() => inspectOutputTree(hardlinked), /hardlinked file not allowed in output/);
});

test('publishWarmedCache fails closed on symlinks in warmed caches', t => {
  const root = makeTempDir(t);
  const cacheRoot = join(root, 'cache');
  writeFile(join(cacheRoot, 'mobile', '_metadata.json'), '{}');
  symlinkSync('/etc/passwd', join(cacheRoot, 'mobile', 'linked'));
  const out = join(root, 'transforms');
  assert.throws(() => publishWarmedCache('mobile', cacheRoot, out), /symlink in warmed cache/);
  assert.equal(existsSync(join(out, 'mobile')), false, 'failed publish must not leave a target');
});

test('the CLI warms each allowlisted family offline and emits a JSON summary', t => {
  const root = makeTempDir(t);
  const repo = join(root, 'repo');
  writeFile(
    join(repo, 'package.json'),
    `${JSON.stringify({ name: 'kilocode-monorepo', private: true }, null, 2)}\n`
  );
  writeFile(join(repo, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n");
  const binDir = join(root, 'bin');
  const logPath = join(root, 'pnpm.log');
  writeExecutable(
    join(binDir, 'pnpm'),
    `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_PNPM_LOG, JSON.stringify({
  args,
  cwd: process.cwd(),
  env: {
    KWF_NATIVE: process.env.KWF_NATIVE ?? null,
    KWF_TRANSFORM_CACHE_DIR: process.env.KWF_TRANSFORM_CACHE_DIR ?? null,
    CLOUD_AGENT_VITE_CACHE_SUFFIX: process.env.CLOUD_AGENT_VITE_CACHE_SUFFIX ?? null,
    CI: process.env.CI ?? null,
    BLACKSMITH_TEST_SELECTION: process.env.BLACKSMITH_TEST_SELECTION ?? null,
  },
}) + '\\n');
process.stdout.write('fake pnpm stdout\\n');
if (args[0] === 'install') process.exit(0);
const root = process.env.KWF_TRANSFORM_CACHE_DIR;
const filterIndex = args.indexOf('--filter');
const filter = filterIndex === -1 ? '' : args[filterIndex + 1];
const write = (rel, body) => {
  const target = path.join(root, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, body);
};
if (filter === 'web') {
  write('jest/jest-transform-cache-one/ab/entry.js', 'transform');
  write('jest/jest-transform-cache-one/ab/entry.js.map', 'map');
  write('jest/haste-map-one', 'haste');
} else if (filter === 'cloud-agent-next') {
  write('vite-cloud-agent-next/vitest/deadbeef/deps_ssr/_metadata.json', '{}');
  write('vite-cloud-agent-next/vitest/deadbeef/deps_ssr/chunk.js', 'chunk');
} else if (filter === 'kilo-app') {
  write('mobile/_metadata.json', '{}');
  write('mobile/files/abc', '{"module":"x"}');
}
process.exit(0);
`
  );

  const families = ['workers', 'web', 'mobile'];
  const expectedOutputs = {
    workers: { dir: 'vite-cloud-agent-next', files: 2 },
    web: { dir: 'jest', files: 2 },
    mobile: { dir: 'mobile', files: 2 },
  };
  for (const family of families) {
    const out = join(root, `out-${family}`);
    const result = spawnSync(process.execPath, [scriptPath, '--family', family, '--out', out], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        FAKE_PNPM_LOG: logPath,
        KWF_SEED_MANIFEST_PATH: join(root, 'absent-seed', 'manifest.json'),
        KWF_SEED_STORE_DIR: join(root, 'absent-seed', 'store'),
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(summary), ['family', 'files', 'bytes', 'durationMs']);
    assert.equal(summary.family, family);
    assert.equal(summary.files, expectedOutputs[family].files);
    assert.ok(summary.bytes > 0);
    assert.ok(Number.isInteger(summary.durationMs) && summary.durationMs >= 0);
    assert.deepEqual(readdirSync(out), [expectedOutputs[family].dir]);
    if (family === 'web') {
      assert.deepEqual(readdirSync(join(out, 'jest')), ['jest-transform-cache-one']);
    }
  }

  const log = readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
  assert.equal(log.length, 6, 'one install and one warm command per family');
  families.forEach((family, index) => {
    const install = log[index * 2];
    const warm = log[index * 2 + 1];
    assert.equal(install.args[0], 'install');
    assert.ok(install.args.includes('--frozen-lockfile'));
    assert.ok(install.args.includes('--ignore-scripts'));
    assert.ok(install.args.includes('--offline'));
    assert.equal(install.cwd, repo);
    assert.deepEqual(warm.args, [...FAMILY_WARMERS[family].args]);
    assert.equal(warm.cwd, repo);
    assert.equal(warm.env.KWF_NATIVE, '1');
    assert.equal(warm.env.CI, 'true');
    assert.equal(warm.env.BLACKSMITH_TEST_SELECTION, '0');
    assert.ok(warm.env.KWF_TRANSFORM_CACHE_DIR);
    assert.notEqual(warm.env.KWF_TRANSFORM_CACHE_DIR, join(root, `out-${family}`));
    if (family === 'workers') assert.equal(warm.env.CLOUD_AGENT_VITE_CACHE_SUFFIX, '');
  });
});
