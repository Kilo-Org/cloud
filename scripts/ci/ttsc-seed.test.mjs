import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
  const archive = zstdCompressSync(Buffer.alloc(4 * 1024 * 1024));
  const manifest = manifestFor(archive);
  assert.throws(
    () => T.validateTtscArchive(archive, manifest),
    error => error.code === 'archive_too_large'
  );
});
