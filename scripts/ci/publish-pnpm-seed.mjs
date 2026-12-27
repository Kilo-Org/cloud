#!/usr/bin/env node
// Prepare and publish an immutable pnpm seed.
//
// Preparation verifies a closed pnpm store, writes a deterministic tar.zst
// archive (USTAR headers built here; compressed with Node's node:zlib zstd at
// level 19, falling back to the zstd CLI when the runtime lacks it; when both
// are missing it fails with PnpmSeedZstdUnavailableError rather than writing an
// uncompressed archive) and emits the manifest. Publication uploads the blob
// and manifest create-only and moves current last under a generation
// precondition. Storage is injected through a small interface; tests use the
// in-memory fake and no test contacts a real bucket.
//
// Usage:
//   node scripts/ci/publish-pnpm-seed.mjs prepare --store DIR --source-sha SHA
//     --generation DEC [--repository-root DIR] [--archive-out FILE]
//     [--manifest-out FILE] [--platform linux] [--arch x64] [--libc glibc]
//     [--node-version VERSION] [--pnpm-version VERSION]
//   node scripts/ci/publish-pnpm-seed.mjs publish --manifest FILE
//     --archive FILE --bucket NAME
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { computePnpmSeedKey } from './pnpm-seed-key.mjs';

export const SEED_REPOSITORY = 'Kilo-Org/cloud';
export const SEED_PLATFORM = 'linux';
export const SEED_ARCH = 'x64';
export const SEED_LIBC = 'glibc';
export const SEED_STORE_VERSION = 'v11';
export const SUPPORTED_NODE_VERSIONS = ['24.24.0'];
export const SUPPORTED_PNPM_VERSIONS = ['11.1.2'];
export const MAX_COMPRESSED_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_UNPACKED_BYTES = 16 * 1024 * 1024 * 1024;
export const MAX_FILE_COUNT = 1_000_000;
export const CURRENT_POINTER_PATH = 'v1/current.json';
export const MANIFEST_FIELDS = [
  'version',
  'repository',
  'sourceSha',
  'key',
  'platform',
  'arch',
  'libc',
  'nodeVersion',
  'pnpmVersion',
  'storeVersion',
  'archiveSha256',
  'generation',
  'compressedBytes',
  'unpackedBytes',
  'fileCount',
];

const HEX64 = /^[0-9a-f]{64}$/;
const SHA128 = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const GENERATION = /^(?:0|[1-9][0-9]{0,31})$/;
const POINTER_FIELDS = ['version', 'key', 'archiveSha256', 'generation'];
const MAX_POINTER_ATTEMPTS = 8;
const TAR_BLOCK = 512;

export class PnpmSeedError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PnpmSeedError';
    this.code = code;
  }
}

export class PnpmSeedStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PnpmSeedStoreError';
    this.code = code;
  }
}

export class PnpmSeedSqliteUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PnpmSeedSqliteUnavailableError';
    this.code = 'sqlite_unavailable';
  }
}

export class PnpmSeedZstdUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PnpmSeedZstdUnavailableError';
    this.code = 'zstd_unavailable';
  }
}

export class SeedStorageConflictError extends Error {
  constructor(path) {
    super(`storage precondition failed: ${path}`);
    this.name = 'SeedStorageConflictError';
    this.code = 'precondition_failed';
    this.path = path;
  }
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function sanitizeEntryName(value) {
  return String(value ?? '').replace(/[\x00-\x1f\x7f]/g, '?');
}

function storeError(code, reason, entry) {
  return new PnpmSeedStoreError(
    code,
    entry === undefined ? reason : `${reason}: ${sanitizeEntryName(entry)}`
  );
}

function validateEntryName(name) {
  if (
    !name ||
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('\0')
  ) {
    throw storeError('unsafe_name', 'store contains an unsafe entry name', name);
  }
  for (const character of name) {
    const code = character.codePointAt(0);
    if (code < 0x20 || code === 0x7f) {
      throw storeError('unsafe_name', 'store contains an unsafe entry name', name);
    }
  }
}

function walkFilesTree(storeDir, relativeDir, entries) {
  const fullDir = join(storeDir, ...relativeDir.split('/'));
  let names;
  try {
    names = readdirSync(fullDir).sort();
  } catch {
    throw storeError('store_unreadable', 'store directory could not be read', relativeDir);
  }
  for (const name of names) {
    validateEntryName(name);
    const relativePath = `${relativeDir}/${name}`;
    const fullPath = join(storeDir, ...relativePath.split('/'));
    let stat;
    try {
      stat = lstatSync(fullPath);
    } catch {
      throw storeError('store_changed', 'store changed while reading', relativePath);
    }
    if (stat.isSymbolicLink()) {
      throw storeError('symlink', 'store contains a symbolic link', relativePath);
    }
    if (stat.isDirectory()) {
      walkFilesTree(storeDir, relativePath, entries);
      continue;
    }
    if (!stat.isFile()) {
      throw storeError('special_file', 'store contains a device or special file', relativePath);
    }
    entries.push({
      path: relativePath,
      size: stat.size,
      mode: stat.mode & 0o777,
      fullPath,
    });
  }
}

async function checkSqliteIntegrity(dbPath) {
  let sqlite = null;
  try {
    sqlite = await import('node:sqlite');
  } catch {
    sqlite = null;
  }
  const Database = sqlite?.Database ?? sqlite?.DatabaseSync;
  if (typeof Database === 'function') {
    let db;
    try {
      db = new Database(dbPath, { readOnly: true });
      const rows = db.prepare('PRAGMA integrity_check').all();
      const values = rows.flatMap(row =>
        row && typeof row === 'object' ? Object.values(row) : [row]
      );
      if (values.length !== 1 || values[0] !== 'ok') {
        throw storeError(
          'sqlite_integrity',
          'store database failed SQLite integrity check',
          'v11/index.db'
        );
      }
      return;
    } catch (error) {
      if (error instanceof PnpmSeedStoreError) throw error;
      throw storeError(
        'sqlite_integrity',
        'store database failed SQLite integrity check',
        'v11/index.db'
      );
    } finally {
      try {
        db?.close();
      } catch {
        // The database is already closed or failed to open.
      }
    }
  }
  const result = spawnSync('sqlite3', ['-batch', dbPath, 'PRAGMA integrity_check;'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) {
    if (result.error.code === 'ENOENT') {
      throw new PnpmSeedSqliteUnavailableError(
        'SQLite integrity check unavailable: neither node:sqlite nor sqlite3 CLI is available'
      );
    }
    throw new PnpmSeedSqliteUnavailableError(
      `SQLite integrity check unavailable: ${result.error.code ?? 'sqlite3 failed to start'}`
    );
  }
  if (result.status !== 0 || result.stdout.trim() !== 'ok') {
    throw storeError(
      'sqlite_integrity',
      'store database failed SQLite integrity check',
      'v11/index.db'
    );
  }
}

/**
 * Verify that a pnpm store contains only v11/files/** and v11/index.db, with
 * regular files and directories only, no pending SQLite WAL or journal files,
 * and an index database that passes SQLite integrity_check.
 */
export async function verifyPnpmStore(storeDir) {
  if (typeof storeDir !== 'string' || storeDir === '') {
    throw new PnpmSeedStoreError('invalid_store', 'store directory is required');
  }
  const storePath = resolve(storeDir);
  let rootStat;
  try {
    rootStat = lstatSync(storePath);
  } catch {
    throw storeError('missing_store', 'store directory does not exist', 'store');
  }
  if (rootStat.isSymbolicLink()) {
    throw storeError('symlink', 'store contains a symbolic link', 'store');
  }
  if (!rootStat.isDirectory()) {
    throw storeError('unexpected_entry', 'store path is not a directory', 'store');
  }

  const entries = [];
  let indexEntry = null;
  let sawFiles = false;
  let rootEntries;
  try {
    rootEntries = readdirSync(storePath).sort();
  } catch {
    throw storeError('store_unreadable', 'store directory could not be read', 'store');
  }
  for (const name of rootEntries) {
    validateEntryName(name);
    if (name !== 'v11') {
      throw storeError(
        'unexpected_entry',
        'store contains an entry outside v11/files and v11/index.db',
        name
      );
    }
  }
  if (rootEntries.length !== 1) {
    throw storeError(
      'missing_store',
      'store is missing v11/files and v11/index.db',
      'v11'
    );
  }
  const v11Path = join(storePath, 'v11');
  let v11Stat;
  try {
    v11Stat = lstatSync(v11Path);
  } catch {
    throw storeError('missing_store', 'store is missing v11/files and v11/index.db', 'v11');
  }
  if (v11Stat.isSymbolicLink()) {
    throw storeError('symlink', 'store contains a symbolic link', 'v11');
  }
  if (!v11Stat.isDirectory()) {
    throw storeError('unexpected_entry', 'store v11 is not a directory', 'v11');
  }
  let v11Entries;
  try {
    v11Entries = readdirSync(v11Path).sort();
  } catch {
    throw storeError('store_unreadable', 'store directory could not be read', 'v11');
  }
  for (const name of v11Entries) {
    validateEntryName(name);
    const relativePath = `v11/${name}`;
    if (name.startsWith('index.db-')) {
      throw storeError(
        'pending_sqlite_log',
        'store contains a pending SQLite WAL or journal file',
        relativePath
      );
    }
    if (name !== 'files' && name !== 'index.db') {
      throw storeError(
        'unexpected_entry',
        'store contains an entry outside v11/files and v11/index.db',
        relativePath
      );
    }
    const fullPath = join(storePath, 'v11', name);
    let stat;
    try {
      stat = lstatSync(fullPath);
    } catch {
      throw storeError('store_changed', 'store changed while reading', relativePath);
    }
    if (stat.isSymbolicLink()) {
      throw storeError('symlink', 'store contains a symbolic link', relativePath);
    }
    if (name === 'files') {
      if (!stat.isDirectory()) {
        throw storeError('unexpected_entry', 'store v11/files is not a directory', relativePath);
      }
      sawFiles = true;
      walkFilesTree(storePath, 'v11/files', entries);
      continue;
    }
    if (!stat.isFile()) {
      throw storeError(
        'special_file',
        'store contains a device or special file',
        relativePath
      );
    }
    indexEntry = { path: relativePath, size: stat.size, mode: stat.mode & 0o777, fullPath };
  }
  if (!indexEntry) {
    throw storeError('missing_database', 'store is missing v11/index.db', 'v11/index.db');
  }
  if (!sawFiles) {
    throw storeError('missing_files', 'store is missing v11/files', 'v11/files');
  }
  entries.push(indexEntry);
  entries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));

  await checkSqliteIntegrity(indexEntry.fullPath);

  let unpackedBytes = 0;
  for (const entry of entries) unpackedBytes += entry.size;
  return { storeDir: storePath, entries, unpackedBytes, fileCount: entries.length };
}

function writeOctal(buffer, offset, length, value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new PnpmSeedError('invalid_tar_value', 'tar numeric field is out of range');
  }
  const octal = value.toString(8);
  if (octal.length > length - 1) {
    throw storeError('unsafe_name', 'store entry value is too large for the archive', String(value));
  }
  buffer.write(octal.padStart(length - 1, '0'), offset, length - 1, 'ascii');
  buffer[offset + length - 1] = 0;
}

function tarHeader(name, typeflag, mode, size) {
  if (Buffer.byteLength(name, 'utf8') > 100) {
    throw storeError('unsafe_name', 'store entry name is too long for the archive', name);
  }
  const header = Buffer.alloc(TAR_BLOCK);
  header.write(name, 0, 100, 'utf8');
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  writeOctal(header, 329, 8, 0);
  writeOctal(header, 337, 8, 0);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

function tarEntryMap(inventory) {
  const entries = new Map();
  for (const entry of inventory.entries) {
    const segments = entry.path.split('/');
    for (let index = 1; index < segments.length; index++) {
      const directory = `${segments.slice(0, index).join('/')}/`;
      if (!entries.has(directory)) {
        entries.set(directory, { type: 'dir', mode: 0o755, size: 0 });
      }
    }
    entries.set(entry.path, {
      type: 'file',
      mode: entry.mode || 0o644,
      size: entry.size,
      fullPath: entry.fullPath,
    });
  }
  return [...entries.entries()].sort(([left], [right]) => {
    const a = Buffer.from(left, 'utf8');
    const b = Buffer.from(right, 'utf8');
    return Buffer.compare(a, b);
  });
}

function* tarChunks(inventory) {
  for (const [name, entry] of tarEntryMap(inventory)) {
    if (entry.type === 'dir') {
      yield tarHeader(name, '5', entry.mode, 0);
      continue;
    }
    yield tarHeader(name, '0', entry.mode, entry.size);
    let bytes;
    try {
      bytes = readFileSync(entry.fullPath);
    } catch {
      throw storeError('store_changed', 'store file changed while archiving', name);
    }
    if (bytes.length !== entry.size) {
      throw storeError('store_changed', 'store file changed while archiving', name);
    }
    if (bytes.length > 0) yield bytes;
    const padding = (TAR_BLOCK - (bytes.length % TAR_BLOCK)) % TAR_BLOCK;
    if (padding > 0) yield Buffer.alloc(padding);
  }
  yield Buffer.alloc(TAR_BLOCK * 2);
}

async function compressTarChunks(chunks) {
  let zlib = null;
  try {
    zlib = await import('node:zlib');
  } catch {
    zlib = null;
  }
  if (typeof zlib?.createZstdCompress === 'function') {
    const level = zlib.constants?.ZSTD_c_compressionLevel;
    const options = level === undefined ? undefined : { params: { [level]: 19 } };
    const output = [];
    try {
      await pipeline(
        Readable.from(chunks),
        zlib.createZstdCompress(options),
        new Writable({
          write(chunk, _encoding, callback) {
            output.push(chunk);
            callback();
          },
        })
      );
    } catch (error) {
      if (error instanceof PnpmSeedError || error instanceof PnpmSeedStoreError) throw error;
      throw new PnpmSeedError('zstd_failed', 'zstd compression failed');
    }
    return Buffer.concat(output);
  }
  const tar = Buffer.concat([...chunks]);
  const result = spawnSync('zstd', ['-q', '-19', '--threads=1', '--no-progress', '-c'], {
    input: tar,
    maxBuffer: MAX_COMPRESSED_BYTES * 2,
  });
  if (result.error) {
    if (result.error.code === 'ENOENT') {
      throw new PnpmSeedZstdUnavailableError(
        'zstd compression unavailable: node:zlib zstd and zstd CLI are both missing'
      );
    }
    throw new PnpmSeedZstdUnavailableError(
      `zstd compression unavailable: ${result.error.code ?? 'zstd failed to start'}`
    );
  }
  if (result.status !== 0) {
    throw new PnpmSeedError('zstd_failed', 'zstd compression failed');
  }
  return Buffer.from(result.stdout);
}

function invalidManifest(message) {
  return new PnpmSeedError('invalid_manifest', message);
}

function boundedPositiveInteger(value, field, max) {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > max
  ) {
    throw invalidManifest(`manifest ${field} must be a positive integer no greater than ${max}`);
  }
}

/**
 * Strictly validate the seed manifest schema and return it with canonical field
 * order. Rejects missing, extra and malformed fields.
 */
export function validatePnpmSeedManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw invalidManifest('manifest must be an object');
  }
  for (const field of MANIFEST_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(manifest, field)) {
      throw invalidManifest(`manifest is missing field: ${field}`);
    }
  }
  for (const field of Object.keys(manifest)) {
    if (!MANIFEST_FIELDS.includes(field)) {
      throw invalidManifest(`manifest has unexpected field: ${field}`);
    }
  }
  if (manifest.version !== 1) throw invalidManifest('manifest version must be 1');
  if (manifest.repository !== SEED_REPOSITORY) {
    throw invalidManifest(`manifest repository must be "${SEED_REPOSITORY}"`);
  }
  if (typeof manifest.sourceSha !== 'string' || !SHA128.test(manifest.sourceSha)) {
    throw invalidManifest('manifest sourceSha must be 40 or 64 lowercase hex characters');
  }
  if (typeof manifest.key !== 'string' || !HEX64.test(manifest.key)) {
    throw invalidManifest('manifest key must be 64 lowercase hex characters');
  }
  if (manifest.platform !== SEED_PLATFORM) {
    throw invalidManifest(`manifest platform must be "${SEED_PLATFORM}"`);
  }
  if (manifest.arch !== SEED_ARCH) {
    throw invalidManifest(`manifest arch must be "${SEED_ARCH}"`);
  }
  if (manifest.libc !== SEED_LIBC) {
    throw invalidManifest(`manifest libc must be "${SEED_LIBC}"`);
  }
  if (
    typeof manifest.nodeVersion !== 'string' ||
    !SUPPORTED_NODE_VERSIONS.includes(manifest.nodeVersion)
  ) {
    throw invalidManifest('manifest nodeVersion is not supported');
  }
  if (
    typeof manifest.pnpmVersion !== 'string' ||
    !SUPPORTED_PNPM_VERSIONS.includes(manifest.pnpmVersion)
  ) {
    throw invalidManifest('manifest pnpmVersion is not supported');
  }
  if (manifest.storeVersion !== SEED_STORE_VERSION) {
    throw invalidManifest(`manifest storeVersion must be "${SEED_STORE_VERSION}"`);
  }
  if (typeof manifest.archiveSha256 !== 'string' || !HEX64.test(manifest.archiveSha256)) {
    throw invalidManifest('manifest archiveSha256 must be 64 lowercase hex characters');
  }
  if (typeof manifest.generation !== 'string' || !GENERATION.test(manifest.generation)) {
    throw invalidManifest('manifest generation must be a canonical decimal string');
  }
  boundedPositiveInteger(manifest.compressedBytes, 'compressedBytes', MAX_COMPRESSED_BYTES);
  boundedPositiveInteger(manifest.unpackedBytes, 'unpackedBytes', MAX_UNPACKED_BYTES);
  boundedPositiveInteger(manifest.fileCount, 'fileCount', MAX_FILE_COUNT);
  return Object.fromEntries(MANIFEST_FIELDS.map(field => [field, manifest[field]]));
}

export function serializePnpmSeedManifest(manifest) {
  const validated = validatePnpmSeedManifest(manifest);
  return `${JSON.stringify(validated)}\n`;
}

export function blobObjectPath(archiveSha256) {
  if (typeof archiveSha256 !== 'string' || !HEX64.test(archiveSha256)) {
    throw new PnpmSeedError('invalid_archive_sha256', 'archiveSha256 must be 64 lowercase hex');
  }
  return `v1/blobs/${archiveSha256}.tar.zst`;
}

export function manifestObjectPath(key) {
  if (typeof key !== 'string' || !HEX64.test(key)) {
    throw new PnpmSeedError('invalid_key', 'key must be 64 lowercase hex');
  }
  return `v1/keys/${key}.json`;
}

function resolvePnpmVersionFromRoot(root) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  } catch {
    throw new PnpmSeedError('seed_key_unsupported', 'root package.json could not be read');
  }
  const packageManager = parsed?.packageManager;
  if (typeof packageManager !== 'string') {
    throw new PnpmSeedError('seed_key_unsupported', 'root package.json does not pin pnpm');
  }
  const match = /^pnpm@([0-9A-Za-z.+-]+)$/.exec(packageManager.trim());
  if (!match) {
    throw new PnpmSeedError('seed_key_unsupported', 'root package.json does not pin pnpm');
  }
  return match[1];
}

/**
 * Preparation half: verify the store, build a deterministic tar.zst archive and
 * produce a strictly validated manifest.
 */
export async function preparePnpmSeed({
  storeDir,
  repositoryRoot = process.cwd(),
  sourceSha,
  generation,
  platform = SEED_PLATFORM,
  arch = SEED_ARCH,
  libc = SEED_LIBC,
  nodeVersion = process.versions.node,
  pnpmVersion,
}) {
  if (typeof sourceSha !== 'string' || !SHA128.test(sourceSha)) {
    throw new PnpmSeedError(
      'invalid_source_sha',
      'sourceSha must be 40 or 64 lowercase hex characters'
    );
  }
  if (typeof generation !== 'string' || !GENERATION.test(generation)) {
    throw new PnpmSeedError('invalid_generation', 'generation must be a canonical decimal string');
  }
  const root = resolve(repositoryRoot);
  const resolvedPnpmVersion = pnpmVersion ?? resolvePnpmVersionFromRoot(root);
  const keyResult = computePnpmSeedKey({
    root,
    platform,
    arch,
    libc,
    nodeVersion,
    pnpmVersion: resolvedPnpmVersion,
  });
  if (keyResult.status !== 'valid') {
    throw new PnpmSeedError('seed_key_unsupported', `seed key unavailable: ${keyResult.reason}`);
  }
  const inventory = await verifyPnpmStore(storeDir);
  if (inventory.unpackedBytes > MAX_UNPACKED_BYTES || inventory.fileCount > MAX_FILE_COUNT) {
    throw new PnpmSeedError('store_too_large', 'store exceeds the manifest size or file-count bound');
  }
  const archive = await compressTarChunks(tarChunks(inventory));
  const manifest = validatePnpmSeedManifest({
    version: 1,
    repository: SEED_REPOSITORY,
    sourceSha,
    key: keyResult.key,
    platform,
    arch,
    libc,
    nodeVersion,
    pnpmVersion: resolvedPnpmVersion,
    storeVersion: SEED_STORE_VERSION,
    archiveSha256: sha256Hex(archive),
    generation,
    compressedBytes: archive.length,
    unpackedBytes: inventory.unpackedBytes,
    fileCount: inventory.fileCount,
  });
  return { manifest, archive };
}

function isPreconditionConflict(error) {
  return (
    error instanceof SeedStorageConflictError ||
    error?.name === 'SeedStorageConflictError' ||
    error?.code === 'precondition_failed' ||
    error?.code === 'PRECONDITION_FAILED'
  );
}

function validateCurrentPointer(body) {
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(body).toString('utf8'));
  } catch {
    throw new PnpmSeedError('invalid_current_pointer', 'current pointer is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PnpmSeedError('invalid_current_pointer', 'current pointer must be an object');
  }
  const keys = Object.keys(parsed).sort();
  const expected = [...POINTER_FIELDS].sort();
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) {
    throw new PnpmSeedError('invalid_current_pointer', 'current pointer has unexpected fields');
  }
  if (parsed.version !== 1) {
    throw new PnpmSeedError('invalid_current_pointer', 'current pointer version must be 1');
  }
  if (typeof parsed.key !== 'string' || !HEX64.test(parsed.key)) {
    throw new PnpmSeedError('invalid_current_pointer', 'current pointer key is invalid');
  }
  if (typeof parsed.archiveSha256 !== 'string' || !HEX64.test(parsed.archiveSha256)) {
    throw new PnpmSeedError('invalid_current_pointer', 'current pointer archiveSha256 is invalid');
  }
  if (typeof parsed.generation !== 'string' || !GENERATION.test(parsed.generation)) {
    throw new PnpmSeedError('invalid_current_pointer', 'current pointer generation is invalid');
  }
  return {
    version: 1,
    key: parsed.key,
    archiveSha256: parsed.archiveSha256,
    generation: parsed.generation,
  };
}

function compareGenerations(left, right) {
  const a = BigInt(left);
  const b = BigInt(right);
  return a === b ? 0 : a < b ? -1 : 1;
}

async function putCreateOnly(storage, path, body, contentType, verifyExisting) {
  try {
    await storage.putObject(path, body, { contentType, ifGenerationMatch: '0' });
  } catch (error) {
    if (!isPreconditionConflict(error)) throw error;
    const existing = await storage.getObject(path);
    if (!existing) {
      throw new PnpmSeedError(
        'storage_conflict',
        `create-only upload conflicted but no existing object was found: ${path}`
      );
    }
    if (!verifyExisting(existing.body)) {
      throw new PnpmSeedError(
        'object_identity_mismatch',
        `existing object has a different identity: ${path}`
      );
    }
  }
}

async function updateCurrentPointer(storage, manifest) {
  for (let attempt = 0; attempt < MAX_POINTER_ATTEMPTS; attempt++) {
    const currentObject = await storage.getObject(CURRENT_POINTER_PATH);
    const current = currentObject ? validateCurrentPointer(currentObject.body) : null;
    if (current) {
      const order = compareGenerations(manifest.generation, current.generation);
      if (order < 0) {
        return { published: false, reason: 'stale_generation', pointer: current };
      }
      if (order === 0) {
        if (
          current.key === manifest.key &&
          current.archiveSha256 === manifest.archiveSha256
        ) {
          return { published: false, reason: 'already_current', pointer: current };
        }
        throw new PnpmSeedError(
          'generation_conflict',
          'current pointer has a different seed at the same generation'
        );
      }
    }
    const pointer = {
      version: 1,
      key: manifest.key,
      archiveSha256: manifest.archiveSha256,
      generation: manifest.generation,
    };
    const body = Buffer.from(`${JSON.stringify(pointer)}\n`, 'utf8');
    const options = {
      contentType: 'application/json',
      ifGenerationMatch: currentObject ? currentObject.generation : '0',
    };
    try {
      await storage.putObject(CURRENT_POINTER_PATH, body, options);
      return { published: true, reason: 'published', pointer };
    } catch (error) {
      if (!isPreconditionConflict(error)) throw error;
    }
  }
  throw new PnpmSeedError(
    'pointer_update_conflict',
    'current pointer changed concurrently too many times'
  );
}

/**
 * Publication half: upload the blob and manifest create-only, then move the
 * current pointer last under a generation precondition.
 */
export async function publishPnpmSeed({ storage, manifest, archive }) {
  if (
    !storage ||
    typeof storage.getObject !== 'function' ||
    typeof storage.putObject !== 'function'
  ) {
    throw new PnpmSeedError(
      'invalid_storage',
      'storage must implement getObject and putObject'
    );
  }
  const validated = validatePnpmSeedManifest(manifest);
  if (archive === undefined || archive === null) {
    throw new PnpmSeedError('invalid_archive', 'archive bytes are required');
  }
  const bytes = Buffer.isBuffer(archive) ? archive : Buffer.from(archive);
  if (bytes.length !== validated.compressedBytes) {
    throw new PnpmSeedError(
      'archive_size_mismatch',
      'archive byte length does not match manifest compressedBytes'
    );
  }
  if (sha256Hex(bytes) !== validated.archiveSha256) {
    throw new PnpmSeedError(
      'archive_digest_mismatch',
      'archive SHA-256 does not match manifest archiveSha256'
    );
  }
  const blobPath = blobObjectPath(validated.archiveSha256);
  const manifestPath = manifestObjectPath(validated.key);
  const manifestText = serializePnpmSeedManifest(validated);
  const manifestBytes = Buffer.from(manifestText, 'utf8');

  await putCreateOnly(
    storage,
    blobPath,
    bytes,
    'application/zstd',
    existingBody =>
      existingBody.length === bytes.length && sha256Hex(existingBody) === validated.archiveSha256
  );
  await putCreateOnly(
    storage,
    manifestPath,
    manifestBytes,
    'application/json',
    existingBody => {
      try {
        const existing = validatePnpmSeedManifest(
          JSON.parse(Buffer.from(existingBody).toString('utf8'))
        );
        return serializePnpmSeedManifest(existing) === manifestText;
      } catch {
        return false;
      }
    }
  );
  const pointer = await updateCurrentPointer(storage, validated);
  return {
    key: validated.key,
    archiveSha256: validated.archiveSha256,
    generation: validated.generation,
    published: pointer.published,
    reason: pointer.reason,
    pointer: pointer.pointer,
  };
}

/**
 * In-memory storage fake enforcing the same preconditions as the real service:
 * ifGenerationMatch=0 creates only when the object is absent; a nonzero value
 * must equal the existing object's generation; omitting it overwrites.
 */
export function createInMemorySeedStorage() {
  const objects = new Map();
  const operations = [];
  let generationCounter = 0n;
  return {
    operations,
    async getObject(path) {
      const object = objects.get(String(path));
      return object
        ? { body: Buffer.from(object.body), generation: object.generation }
        : null;
    },
    async putObject(path, body, options = {}) {
      const key = String(path);
      const bytes = Buffer.isBuffer(body) ? Buffer.from(body) : Buffer.from(body ?? '');
      const existing = objects.get(key);
      const precondition = options?.ifGenerationMatch;
      if (precondition !== undefined && precondition !== null) {
        const expected = String(precondition);
        if (expected === '0') {
          if (existing) throw new SeedStorageConflictError(key);
        } else if (!existing || existing.generation !== expected) {
          throw new SeedStorageConflictError(key);
        }
      }
      generationCounter += 1n;
      const generation = String(generationCounter);
      objects.set(key, {
        body: bytes,
        generation,
        contentType: options?.contentType ?? null,
      });
      operations.push({
        path: key,
        ifGenerationMatch:
          precondition === undefined || precondition === null ? null : String(precondition),
        generation,
      });
      return { generation };
    },
  };
}

/**
 * GCS JSON API storage adapter for the later publication workflow. Tests never
 * construct it; all bucket access stays behind the storage interface.
 */
export function createGcsSeedStorage({ bucket, accessToken, fetchImpl = globalThis.fetch }) {
  if (typeof bucket !== 'string' || bucket === '') {
    throw new PnpmSeedError('invalid_options', 'bucket is required');
  }
  if (typeof accessToken !== 'string' || accessToken === '') {
    throw new PnpmSeedError('invalid_options', 'accessToken is required');
  }
  if (typeof fetchImpl !== 'function') {
    throw new PnpmSeedError('invalid_options', 'fetch implementation is required');
  }
  const encodedBucket = encodeURIComponent(bucket);
  const headers = { Authorization: `Bearer ${accessToken}` };
  return {
    async getObject(path) {
      const url =
        `https://storage.googleapis.com/storage/v1/b/${encodedBucket}/o/` +
        `${encodeURIComponent(path)}?alt=media`;
      const response = await fetchImpl(url, {
        headers,
        signal: AbortSignal.timeout(60_000),
      });
      if (response.status === 404) return null;
      if (!response.ok) {
        throw new PnpmSeedError(
          'storage_get_failed',
          `storage get failed with HTTP ${response.status}`
        );
      }
      const body = Buffer.from(await response.arrayBuffer());
      const generation = response.headers.get('x-goog-generation');
      if (typeof generation !== 'string' || !/^[0-9]+$/.test(generation)) {
        throw new PnpmSeedError('storage_generation_missing', 'storage get returned no generation');
      }
      return { body, generation };
    },
    async putObject(path, body, options = {}) {
      const params = new URLSearchParams({ uploadType: 'media', name: path });
      if (options?.ifGenerationMatch !== undefined && options?.ifGenerationMatch !== null) {
        params.set('ifGenerationMatch', String(options.ifGenerationMatch));
      }
      const url =
        `https://storage.googleapis.com/upload/storage/v1/b/${encodedBucket}/o?` +
        params.toString();
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': options?.contentType ?? 'application/octet-stream',
        },
        body,
        signal: AbortSignal.timeout(120_000),
      });
      if (response.status === 412 || response.status === 409) {
        throw new SeedStorageConflictError(path);
      }
      if (!response.ok) {
        throw new PnpmSeedError(
          'storage_put_failed',
          `storage put failed with HTTP ${response.status}`
        );
      }
      const json = await response.json();
      if (
        !json ||
        typeof json.generation !== 'string' ||
        !/^[0-9]+$/.test(json.generation)
      ) {
        throw new PnpmSeedError('storage_generation_missing', 'storage put returned no generation');
      }
      return { generation: json.generation };
    },
  };
}

function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') {
    process.stdout.write(
      'usage: publish-pnpm-seed.mjs prepare|publish [options]\n' +
        '  prepare --store DIR --source-sha SHA --generation DEC ' +
        '[--repository-root DIR] [--archive-out FILE] [--manifest-out FILE]\n' +
        '  publish --manifest FILE --archive FILE --bucket NAME\n'
    );
    process.exit(0);
  }
  const flags = new Map([
    ['--store', 'store'],
    ['--repository-root', 'repositoryRoot'],
    ['--source-sha', 'sourceSha'],
    ['--generation', 'generation'],
    ['--archive-out', 'archiveOut'],
    ['--manifest-out', 'manifestOut'],
    ['--platform', 'platform'],
    ['--arch', 'arch'],
    ['--libc', 'libc'],
    ['--node-version', 'nodeVersion'],
    ['--pnpm-version', 'pnpmVersion'],
    ['--manifest', 'manifest'],
    ['--archive', 'archive'],
    ['--bucket', 'bucket'],
  ]);
  const args = {};
  for (let index = 0; index < rest.length; index++) {
    const flag = rest[index];
    const key = flags.get(flag);
    if (!key) throw new Error(`unknown argument: ${flag}`);
    const value = rest[++index];
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    args[key] = value;
  }
  return { command, args };
}

async function main() {
  const { command, args } = parseCliArgs(process.argv.slice(2));
  if (command === 'prepare') {
    if (!args.store || !args.sourceSha || args.generation === undefined) {
      throw new Error('prepare requires --store, --source-sha and --generation');
    }
    const { manifest, archive } = await preparePnpmSeed({
      storeDir: args.store,
      repositoryRoot: args.repositoryRoot ?? process.cwd(),
      sourceSha: args.sourceSha,
      generation: args.generation,
      platform: args.platform ?? SEED_PLATFORM,
      arch: args.arch ?? SEED_ARCH,
      libc: args.libc ?? SEED_LIBC,
      nodeVersion: args.nodeVersion,
      pnpmVersion: args.pnpmVersion,
    });
    if (args.archiveOut) {
      const directory = posix.dirname(args.archiveOut);
      if (directory && directory !== '.') mkdirSync(directory, { recursive: true });
      writeFileSync(args.archiveOut, archive);
    }
    if (args.manifestOut) {
      const directory = posix.dirname(args.manifestOut);
      if (directory && directory !== '.') mkdirSync(directory, { recursive: true });
      writeFileSync(args.manifestOut, serializePnpmSeedManifest(manifest));
    }
    process.stdout.write(
      `${JSON.stringify({
        key: manifest.key,
        archiveSha256: manifest.archiveSha256,
        generation: manifest.generation,
      })}\n`
    );
    return;
  }
  if (command === 'publish') {
    if (!args.manifest || !args.archive || !args.bucket) {
      throw new Error('publish requires --manifest, --archive and --bucket');
    }
    const manifest = JSON.parse(readFileSync(args.manifest, 'utf8'));
    const archive = readFileSync(args.archive);
    const accessToken = process.env.GCS_ACCESS_TOKEN ?? process.env.ACCESS_TOKEN;
    if (!accessToken) throw new Error('missing GCS_ACCESS_TOKEN or ACCESS_TOKEN');
    const storage = createGcsSeedStorage({ bucket: args.bucket, accessToken });
    const result = await publishPnpmSeed({ storage, manifest, archive });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  throw new Error(`unknown command: ${command}`);
}

if (import.meta.main) {
  main().catch(error => {
    process.stderr.write(`${error?.message ?? error}\n`);
    process.exit(1);
  });
}
