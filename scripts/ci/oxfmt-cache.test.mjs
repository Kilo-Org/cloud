import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), 'oxfmt-cache.mjs');

function runScript(args) {
  const stdout = execFileSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return Object.fromEntries(
    stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => {
        const idx = line.indexOf('=');
        return [line.slice(0, idx), line.slice(idx + 1)];
      })
  );
}

function makeFakeWorkspace(root, { version = '0.78.0', lockfile = 'lock-v1\n' } = {}) {
  const ws = join(root, 'ws');
  mkdirSync(join(ws, 'node_modules', 'oxfmt', 'bin'), { recursive: true });
  mkdirSync(join(ws, 'node_modules', '@oxfmt', 'binding-linux-x64-gnu'), { recursive: true });
  mkdirSync(join(ws, 'node_modules', 'tinypool'), { recursive: true });
  writeFileSync(
    join(ws, 'package.json'),
    JSON.stringify({ name: 'test-ws', devDependencies: { oxfmt: version } })
  );
  writeFileSync(join(ws, 'pnpm-lock.yaml'), lockfile);
  writeFileSync(
    join(ws, 'node_modules', 'oxfmt', 'package.json'),
    JSON.stringify({ name: 'oxfmt', version })
  );
  const binPath = join(ws, 'node_modules', 'oxfmt', 'bin', 'oxfmt');
  writeFileSync(
    binPath,
    [
      '#!/usr/bin/env node',
      `if (process.argv.includes('--version')) {`,
      `  console.log('oxfmt ${version}');`,
      `  process.exit(0);`,
      `}`,
      'process.exit(0);',
      '',
    ].join('\n')
  );
  chmodSync(binPath, 0o755);
  writeFileSync(
    join(ws, 'node_modules', '@oxfmt', 'binding-linux-x64-gnu', 'package.json'),
    JSON.stringify({ name: '@oxfmt/binding-linux-x64-gnu', version })
  );
  writeFileSync(
    join(ws, 'node_modules', 'tinypool', 'package.json'),
    JSON.stringify({ name: 'tinypool', version: '1.0.0' })
  );
  return ws;
}

test('oxfmt-cache probe/save, lockfile invalidation, pruning, and corrupt-binary repair', () => {
  const root = mkdtempSync(join(tmpdir(), 'oxfmt-cache-test-'));
  try {
    const cacheRoot = join(root, 'cache');
    const ws = makeFakeWorkspace(root, { version: '0.78.0', lockfile: 'lock-v1\n' });

    const cold = runScript(['probe', '--cache-root', cacheRoot, '--workspace', ws]);
    assert.equal(cold.hit, 'false');
    assert.match(cold.key, /^0\.78\.0-[0-9a-f]{16}-/);
    assert.equal(cold.bin, '');

    runScript(['save', '--cache-root', cacheRoot, '--workspace', ws, '--key', cold.key]);
    const warm = runScript(['probe', '--cache-root', cacheRoot, '--workspace', ws]);
    assert.equal(warm.hit, 'true');
    assert.equal(warm.key, cold.key);
    assert.equal(existsSync(warm.bin), true);

    // Corrupt cached binary -> probe must fail closed and save must repair it
    writeFileSync(warm.bin, '');
    const corrupt = runScript(['probe', '--cache-root', cacheRoot, '--workspace', ws]);
    assert.equal(corrupt.hit, 'false');
    assert.equal(corrupt.bin, '');
    runScript(['save', '--cache-root', cacheRoot, '--workspace', ws, '--key', cold.key]);
    const repaired = runScript(['probe', '--cache-root', cacheRoot, '--workspace', ws]);
    assert.equal(repaired.hit, 'true');

    // Lockfile change invalidates key and save prunes stale siblings and >1h-old .tmp-* dirs
    const oldTmp = join(cacheRoot, '.tmp-abandoned-old');
    const freshTmp = join(cacheRoot, '.tmp-inflight-fresh');
    mkdirSync(oldTmp, { recursive: true });
    mkdirSync(freshTmp, { recursive: true });
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(oldTmp, twoHoursAgo, twoHoursAgo);

    writeFileSync(join(ws, 'pnpm-lock.yaml'), 'lock-v2\n');
    const afterLock = runScript(['probe', '--cache-root', cacheRoot, '--workspace', ws]);
    assert.equal(afterLock.hit, 'false');
    assert.notEqual(afterLock.key, cold.key);
    runScript(['save', '--cache-root', cacheRoot, '--workspace', ws, '--key', afterLock.key]);
    const afterSave = runScript(['probe', '--cache-root', cacheRoot, '--workspace', ws]);
    assert.equal(afterSave.hit, 'true');
    assert.deepEqual(readdirSync(cacheRoot).sort(), ['.tmp-inflight-fresh', afterLock.key].sort());
    rmSync(freshTmp, { recursive: true, force: true });

    // Mismatched save key does not write
    runScript(['save', '--cache-root', cacheRoot, '--workspace', ws, '--key', cold.key]);
    assert.deepEqual(readdirSync(cacheRoot), [afterLock.key]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
