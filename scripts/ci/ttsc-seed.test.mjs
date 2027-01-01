import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import * as T from './ttsc-seed.mjs';

const HEX = value => createHash('sha256').update(value).digest('hex');

function manifestFor(archive, overrides = {}) {
  return {
    version: 1,
    repository: 'Kilo-Org/cloud',
    sourceSha: 'a'.repeat(40),
    generation: '1',
    pnpmKey: 'b'.repeat(64),
    closureKey: 'c'.repeat(64),
    fallbackKey: 'd'.repeat(64),
    platform: 'linux',
    arch: 'x64',
    libc: 'glibc',
    nodeVersion: T.NODE_VERSION,
    goVersion: T.GO_VERSION,
    archiveSha256: HEX(archive),
    compressedBytes: archive.length,
    unpackedBytes: 1,
    fileCount: 1,
    ...overrides,
  };
}

test('manifest-derived archive bound rejects an oversized compressed tar stream', () => {
  const archive = zstdCompressSync(Buffer.alloc(8 * 1024 * 1024));
  const manifest = manifestFor(archive);
  assert.throws(
    () => T.validateTtscArchive(archive, manifest),
    error => error.code === 'archive_too_large'
  );
});

function writeExecutable(path, body) {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

async function withFakePath(bin, callback) {
  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous ?? ''}`;
  try {
    return await callback();
  } finally {
    process.env.PATH = previous;
  }
}

async function archiveFailure({ tool, code, tail, fakeTar, fakeZstd }) {
  const directory = mkdtempSync(join(tmpdir(), 'ttsc-tool-fail-'));
  try {
    const bin = join(directory, 'bin');
    const repo = join(directory, 'repo');
    mkdirSync(bin);
    mkdirSync(repo);
    writeExecutable(join(bin, 'tar'), fakeTar);
    writeExecutable(join(bin, 'zstd'), fakeZstd);
    const error = await withFakePath(bin, () =>
      T.archiveTtscPlugins(repo).catch(caught => caught)
    );
    assert.equal(error.code, 'archive_failed');
    assert.match(error.message, new RegExp(`^${tool} exited ${code}: `));
    assert.ok(error.message.includes(tail));
    assert.ok(error.message.endsWith(tail));
    assert.ok(error.message.length < 3000);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('archive tool failures include the bounded stderr tail', async () => {
  const prefix = 'e'.repeat(3000);
  const writer = (tail, code) =>
    `#!${process.execPath}\nprocess.stderr.write(${JSON.stringify(prefix + tail)});\nprocess.exit(${code});\n`;
  await archiveFailure({
    tool: 'tar',
    code: 7,
    tail: 'TAR_FAIL_TAIL',
    fakeTar: writer('TAR_FAIL_TAIL', 7),
    fakeZstd: `#!${process.execPath}\nprocess.exit(0);\n`,
  });
  await archiveFailure({
    tool: 'zstd',
    code: 9,
    tail: 'ZSTD_FAIL_TAIL',
    fakeTar: `#!${process.execPath}\nprocess.exit(0);\n`,
    fakeZstd: writer('ZSTD_FAIL_TAIL', 9),
  });
});
