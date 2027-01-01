#!/usr/bin/env node
// Prepare and publish an immutable pnpm seed using GNU tar and zstd for the
// deterministic archive; a missing tool fails with a named error.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { computePnpmSeedKey } from './pnpm-seed-key.mjs';

const REPO = 'Kilo-Org/cloud',
  PLATFORM = 'linux',
  ARCH = 'x64',
  LIBC = 'glibc';
const STORE_VERSION = 'v11';
export const NODE_VERSION = '24.24.0';
export const PNPM_VERSION = '11.1.2';
export const MAX_COMPRESSED_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_UNPACKED_BYTES = 16 * 1024 * 1024 * 1024;
export const MAX_FILE_COUNT = 1_000_000;
export const CURRENT_POINTER_PATH = 'v1/current.json';
export const COMPLETENESS_GRAPHS = [
  { name: 'full', filters: [] },
  {
    name: 'wiring',
    filters: ['cloudflare-usage-ingest', '@kilocode/env-config', 'kilocode-monorepo'],
  },
  { name: 'web', filters: ['web...', 'ai-gateway...', 'kilocode-monorepo'] },
];
const MANIFEST_FIELDS = (
  'version repository sourceSha key platform arch libc nodeVersion pnpmVersion ' +
  'storeVersion archiveSha256 generation compressedBytes unpackedBytes fileCount'
).split(' ');
const HEX64 = /^[0-9a-f]{64}$/;
const SOURCE_SHA = /^[0-9a-f]{40}$/;
const GENERATION = /^[1-9][0-9]{0,18}$/;
const TAR_ARGS =
  '--sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner --format=posix ' +
  '--pax-option=exthdr.name=%d/PaxHeaders/%f,delete=atime,delete=ctime';
const ZSTD_ARGS = ['-q', '--no-progress', '-9', '-T1', '-c'];

const namedError = (name, code, message) => Object.assign(new Error(message), { name, code });
const seedError = (code, message) => namedError('PnpmSeedError', code, message);
const storeError = (code, reason) => {
  throw namedError('PnpmSeedStoreError', code, reason);
};
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const isText = (value, pattern) => typeof value === 'string' && pattern.test(value);
const lstatOrNull = path => lstatSync(path, { throwIfNoEntry: false }) ?? null;
const dirNames = dir => readdirSync(dir).sort();

function checkName(name) {
  let safe = Boolean(name) && name !== '.' && name !== '..' && !/[\\/]/.test(name);
  for (const character of name ?? '') {
    const code = character.codePointAt(0);
    if (code < 0x20 || code === 0x7f) safe = false;
  }
  if (!safe) storeError('unsafe_name', 'unsafe entry name');
}

function walkFiles(root, relativeDir, entries) {
  for (const name of dirNames(join(root, ...relativeDir.split('/')))) {
    const relativePath = `${relativeDir}/${name}`;
    checkName(name);
    const stat = lstatOrNull(join(root, ...relativePath.split('/')));
    if (!stat) storeError('store_changed', 'store changed while reading');
    if (stat.isSymbolicLink()) storeError('symlink', 'store symbolic link');
    if (stat.isDirectory()) walkFiles(root, relativePath, entries);
    else if (!stat.isFile()) storeError('special_file', 'store special file');
    else entries.push({ path: relativePath, size: stat.size });
  }
}

async function checkSqlite(dbPath) {
  const sqlite = await import('node:sqlite').catch(() => null);
  const Database = sqlite?.Database ?? sqlite?.DatabaseSync;
  if (typeof Database !== 'function') {
    throw namedError('PnpmSeedSqliteUnavailableError', 'sqlite_unavailable', 'node:sqlite');
  }
  const scratch = mkdtempSync(join(tmpdir(), 'seed-sqlite-'));
  const copy = join(scratch, 'index.db');
  let db;
  try {
    copyFileSync(dbPath, copy);
    db = new Database(copy, { readOnly: true });
    const row = db.prepare('PRAGMA integrity_check').get();
    if (!row || Object.values(row)[0] !== 'ok') throw new Error();
  } catch {
    storeError('sqlite_integrity', 'SQLite integrity check failed');
  } finally {
    db?.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Verify only v11/files/** and v11/index.db exist, with no links or pending logs. */
export async function verifyPnpmStore(storeDir) {
  if (typeof storeDir !== 'string' || !storeDir) storeError('invalid_store', 'store required');
  const root = resolve(storeDir);
  const v11 = join(root, 'v11');
  const rootStat = lstatOrNull(root);
  const v11Stat = rootStat ? lstatOrNull(v11) : null;
  const invalid =
    !rootStat ||
    rootStat.isSymbolicLink() ||
    !rootStat.isDirectory() ||
    !v11Stat ||
    v11Stat.isSymbolicLink() ||
    !v11Stat.isDirectory();
  if (invalid) storeError('missing_store', 'store missing or invalid');
  if (dirNames(root).some(name => name !== 'v11')) {
    storeError('unexpected_entry', 'entry outside v11/files and v11/index.db');
  }
  const names = dirNames(v11);
  for (const name of names) checkName(name);
  if (names.some(name => name.startsWith('index.db-'))) {
    storeError('pending_sqlite_log', 'pending SQLite WAL or journal');
  }
  const allowed = new Set(['files', 'index.db', 'projects']);
  if (names.some(name => !allowed.has(name))) {
    storeError('unexpected_entry', 'entry outside v11/files and v11/index.db');
  }
  if (names.includes('projects')) {
    const projectsStat = lstatOrNull(join(v11, 'projects'));
    if (!projectsStat || projectsStat.isSymbolicLink()) {
      storeError('symlink', 'store symbolic link');
    }
    if (!projectsStat.isDirectory()) {
      storeError('unexpected_entry', 'projects not directory');
    }
  }
  if (!names.includes('files')) storeError('missing_files', 'store missing v11/files');
  if (!names.includes('index.db')) storeError('missing_database', 'store missing v11/index.db');
  const filesStat = lstatOrNull(join(v11, 'files'));
  const indexStat = lstatOrNull(join(v11, 'index.db'));
  if (!filesStat || !indexStat || filesStat.isSymbolicLink() || indexStat.isSymbolicLink()) {
    storeError('symlink', 'store symbolic link');
  }
  if (!filesStat.isDirectory()) storeError('unexpected_entry', 'files not directory');
  if (!indexStat.isFile()) storeError('special_file', 'store special file');
  const entries = [];
  walkFiles(root, 'v11/files', entries);
  entries.push({ size: indexStat.size });
  await checkSqlite(join(v11, 'index.db'));
  return {
    unpackedBytes: entries.reduce((total, entry) => total + entry.size, 0),
    fileCount: entries.length,
  };
}

const toolError = (tool, code) =>
  code === 'ENOENT'
    ? namedError(
        tool === 'tar' ? 'PnpmSeedTarUnavailableError' : 'PnpmSeedZstdUnavailableError',
        `${tool}_unavailable`,
        `${tool} unavailable`
      )
    : seedError('archive_failed', `${tool} failed`);

export async function archivePnpmStore(storeDir, options = {}) {
  const maxCompressedBytes = options.maxCompressedBytes ?? MAX_COMPRESSED_BYTES;
  const args = [...TAR_ARGS.split(' '), '-C', storeDir, '-cf', '-', 'v11/files', 'v11/index.db'];
  const tar = spawn('tar', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const zstd = spawn('zstd', ZSTD_ARGS, { stdio: ['pipe', 'pipe', 'pipe'] });
  const chunks = [];
  let total = 0;
  let limitError = null;
  tar.stderr.resume();
  zstd.stderr.resume();
  zstd.stdin.on('error', () => {});
  tar.stdout.on('error', () => {});
  zstd.stdout.on('data', chunk => {
    if (limitError) return;
    total += chunk.length;
    if (total > maxCompressedBytes) {
      limitError = seedError('store_too_large', 'store exceeds bounds');
      tar.kill();
      zstd.kill();
      return;
    }
    chunks.push(chunk);
  });
  tar.stdout.pipe(zstd.stdin);
  const wait = (child, tool) =>
    new Promise((resolveExit, rejectExit) => {
      child.on('error', error => rejectExit(toolError(tool, error.code)));
      child.on('close', code => {
        if (code === 0) resolveExit();
        else rejectExit(seedError('archive_failed', `${tool} exited ${code}`));
      });
    });
  try {
    await Promise.all([wait(tar, 'tar'), wait(zstd, 'zstd')]);
  } catch (error) {
    tar.kill();
    zstd.kill();
    throw limitError ?? error;
  }
  if (limitError) throw limitError;
  return Buffer.concat(chunks);
}

const badManifest = message => {
  throw seedError('invalid_manifest', message);
};

/** Strictly validate the seed manifest and return fields in canonical order. */
export function validatePnpmSeedManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    badManifest('manifest must be object');
  }
  const m = manifest;
  const missing = MANIFEST_FIELDS.find(field => !Object.prototype.hasOwnProperty.call(m, field));
  if (missing) badManifest(`missing field: ${missing}`);
  const extra = Object.keys(m).find(field => !MANIFEST_FIELDS.includes(field));
  if (extra) badManifest(`unexpected field: ${extra}`);
  const check = (ok, field) => ok || badManifest(`invalid ${field}`);
  check(m.version === 1, 'version');
  check(m.repository === REPO, 'repository');
  check(isText(m.sourceSha, SOURCE_SHA), 'sourceSha');
  check(isText(m.key, HEX64), 'key');
  check(m.platform === PLATFORM, 'platform');
  check(m.arch === ARCH, 'arch');
  check(m.libc === LIBC, 'libc');
  check(m.nodeVersion === NODE_VERSION, 'nodeVersion');
  check(m.pnpmVersion === PNPM_VERSION, 'pnpmVersion');
  check(m.storeVersion === STORE_VERSION, 'storeVersion');
  check(isText(m.archiveSha256, HEX64), 'archiveSha256');
  check(isText(m.generation, GENERATION), 'generation');
  const bounded = (value, max) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= max;
  check(bounded(m.compressedBytes, MAX_COMPRESSED_BYTES), 'compressedBytes');
  check(bounded(m.unpackedBytes, MAX_UNPACKED_BYTES), 'unpackedBytes');
  check(bounded(m.fileCount, MAX_FILE_COUNT), 'fileCount');
  return m;
}

export function serializePnpmSeedManifest(manifest) {
  return `${JSON.stringify(validatePnpmSeedManifest(manifest), MANIFEST_FIELDS)}\n`;
}

export function blobObjectPath(archiveSha256) {
  if (!isText(archiveSha256, HEX64)) throw seedError('invalid_archive', 'invalid sha256');
  return `v1/blobs/${archiveSha256}.tar.zst`;
}

export function manifestObjectPath(key) {
  if (!isText(key, HEX64)) throw seedError('invalid_key', 'invalid key');
  return `v1/keys/${key}.json`;
}

/** Preparation half: verify the store, build tar.zst and return the manifest. */
export async function preparePnpmSeed(options) {
  const { storeDir, repositoryRoot = process.cwd(), sourceSha, generation } = options;
  const platform = options.platform ?? PLATFORM;
  const arch = options.arch ?? ARCH;
  const libc = options.libc ?? LIBC;
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const pnpmVersion = options.pnpmVersion;
  if (!isText(sourceSha, SOURCE_SHA)) throw seedError('invalid_source_sha', 'invalid sourceSha');
  if (!isText(generation, GENERATION)) {
    throw seedError('invalid_generation', 'invalid generation');
  }
  const root = resolve(repositoryRoot);
  let key;
  try {
    key = computePnpmSeedKey({
      root,
      platform,
      arch,
      libc,
      nodeVersion,
      pnpmVersion,
    });
  } catch (error) {
    throw seedError('seed_key_failed', error?.message ?? 'cannot compute seed key');
  }
  const packageManager =
    pnpmVersion ?? JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).packageManager;
  const resolvedPnpm = String(packageManager).replace(/^pnpm@/, '');
  const inventory = await verifyPnpmStore(storeDir);
  if (inventory.unpackedBytes > MAX_UNPACKED_BYTES || inventory.fileCount > MAX_FILE_COUNT) {
    throw seedError('store_too_large', 'store exceeds bounds');
  }
  const archive = await archivePnpmStore(resolve(storeDir));
  const manifest = validatePnpmSeedManifest({
    ...{ version: 1, repository: REPO, sourceSha, key, platform },
    ...{ arch, libc, nodeVersion, pnpmVersion: resolvedPnpm, storeVersion: STORE_VERSION },
    ...{ archiveSha256: sha256(archive), generation, compressedBytes: archive.length },
    ...{ unpackedBytes: inventory.unpackedBytes, fileCount: inventory.fileCount },
  });
  return { manifest, archive };
}

const isConflict = error => error?.code === 'precondition_failed';

function runChecked(command, args, options) {
  return new Promise((resolveExit, rejectExit) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: options.inherit ? ['ignore', 'inherit', 'inherit'] : ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    let stdout = '';
    if (!options.inherit) {
      child.stdout?.on('data', chunk => {
        stdout += chunk;
      });
      child.stderr?.on('data', chunk => {
        stderr += chunk;
      });
    }
    child.on('error', error => {
      rejectExit(
        seedError(
          'completeness_failed',
          `${command} unavailable: ${error?.code ?? error?.message ?? 'error'}`
        )
      );
    });
    child.on('close', code => {
      if (code === 0) return resolveExit(stdout);
      const detail = stderr.trim().slice(0, 500);
      rejectExit(
        seedError('completeness_failed', `${command} exited ${code}${detail ? `: ${detail}` : ''}`)
      );
    });
  });
}

const allowedScratchParents = () => {
  const parents = [resolve(tmpdir())];
  if (process.env.RUNNER_TEMP) parents.push(resolve(process.env.RUNNER_TEMP));
  const home = resolve(homedir());
  return [...new Set(parents)].filter(parent => parent !== '/' && parent !== home);
};

/** Refuse a scratch path that deletion must never touch. */
export function assertSafeScratchDir(scratchDir, repoRoot) {
  if (typeof scratchDir !== 'string' || !scratchDir.trim()) {
    throw seedError('invalid_scratch', 'scratch directory required');
  }
  const resolved = resolve(scratchDir);
  const reserved = new Set([resolve('/'), resolve(homedir()), resolve(repoRoot)]);
  if (reserved.has(resolved)) {
    throw seedError('invalid_scratch', 'scratch directory is reserved');
  }
  const allowed = allowedScratchParents().some(
    parent => resolved !== parent && resolved.startsWith(`${parent}${sep}`)
  );
  if (!allowed) {
    throw seedError('invalid_scratch', 'scratch directory outside allowed parent');
  }
  return resolved;
}

/** Validate the archive with clean frozen offline installs of full and filtered graphs. */
export async function validatePnpmSeedCompleteness(options) {
  const { archivePath, repoRoot, scratchDir } = options;
  const archive = resolve(archivePath);
  const root = resolve(repoRoot);
  const scratchBase = assertSafeScratchDir(scratchDir, root);
  const scratch = mkdtempSync(`${scratchBase}-`);
  const repoArchive = join(scratch, 'repo.tar');
  execFileSync('git', ['archive', '--format=tar', '-o', repoArchive, 'HEAD'], { cwd: root });
  const validated = [];
  for (const graph of COMPLETENESS_GRAPHS) {
    const graphDir = join(scratch, graph.name);
    const storeDir = join(graphDir, 'store');
    const treeDir = join(graphDir, 'tree');
    mkdirSync(storeDir, { recursive: true });
    mkdirSync(treeDir, { recursive: true });
    await runChecked('tar', ['--zstd', '-xf', archive, '-C', storeDir], {});
    await verifyPnpmStore(storeDir);
    await runChecked('tar', ['-xf', repoArchive, '-C', treeDir], {});
    const args = [
      'install',
      '--frozen-lockfile',
      '--offline',
      '--ignore-scripts',
      '--ignore-pnpmfile',
      ...graph.filters.flatMap(filter => ['--filter', filter]),
    ];
    await runChecked('pnpm', args, {
      cwd: treeDir,
      env: {
        ...process.env,
        pnpm_config_store_dir: storeDir,
        pnpm_config_side_effects_cache: 'false',
      },
      inherit: true,
    });
    validated.push(graph.name);
  }
  return { validated };
}

function validatePointer(body) {
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(body).toString('utf8'));
  } catch {
    throw seedError('invalid_current_pointer', 'invalid pointer JSON');
  }
  const keys =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? Object.keys(parsed).sort().join(' ')
      : '';
  const valid =
    keys === 'generation key version' &&
    parsed.version === 1 &&
    isText(parsed.key, HEX64) &&
    isText(parsed.generation, GENERATION);
  if (!valid) throw seedError('invalid_current_pointer', 'invalid pointer');
  return parsed;
}

async function storageObjectExists(storage, path) {
  if (typeof storage.objectExists === 'function') return storage.objectExists(path);
  return (await storage.getObject(path)) !== null;
}

function parseExistingManifest(body, key) {
  let raw;
  try {
    raw = JSON.parse(Buffer.from(body).toString('utf8'));
  } catch {
    throw seedError('invalid_manifest', 'invalid manifest JSON');
  }
  const parsed = validatePnpmSeedManifest(raw);
  if (parsed.key !== key) throw seedError('manifest_key_mismatch', 'manifest key differs');
  return parsed;
}

async function readExistingManifest(storage, key) {
  const object = await storage.getObject(manifestObjectPath(key));
  if (!object) return null;
  const parsed = parseExistingManifest(object.body, key);
  if (!(await storageObjectExists(storage, blobObjectPath(parsed.archiveSha256)))) {
    throw seedError('existing_blob_missing', 'manifest blob missing');
  }
  return parsed;
}

async function putImmutableObject(storage, path, bytes, contentType) {
  try {
    await storage.putObject(path, bytes, { contentType, ifGenerationMatch: '0' });
  } catch (error) {
    if (!isConflict(error)) throw error;
    const existing = await storage.getObject(path);
    if (!existing || !Buffer.from(existing.body).equals(bytes)) {
      throw seedError('object_identity_mismatch', 'existing identity differs');
    }
  }
}

async function putBlobCreateOnly(storage, path, bytes) {
  await putImmutableObject(storage, path, bytes, 'application/zstd');
}

async function putManifestCreateOnly(storage, manifest, manifestPath, manifestText) {
  try {
    await storage.putObject(manifestPath, Buffer.from(manifestText), {
      contentType: 'application/json',
      ifGenerationMatch: '0',
    });
    return manifest;
  } catch (error) {
    if (!isConflict(error)) throw error;
    const existing = await readExistingManifest(storage, manifest.key);
    if (!existing) throw seedError('manifest_conflict_missing', 'manifest conflict without object');
    return existing;
  }
}

async function readCurrentPointer(storage) {
  const currentObject = await storage.getObject(CURRENT_POINTER_PATH);
  return { currentObject, current: currentObject ? validatePointer(currentObject.body) : null };
}

function staleResult(current) {
  return { published: false, reason: 'stale', pointer: current };
}

async function updateCurrent(storage, key, order) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const { currentObject, current } = await readCurrentPointer(storage);
    // Pointer generation is the publishing run's ordering value, never the manifest's.
    if (current && BigInt(order) <= BigInt(current.generation)) {
      return staleResult(current);
    }
    const pointer = { version: 1, key, generation: order };
    try {
      await storage.putObject(CURRENT_POINTER_PATH, Buffer.from(`${JSON.stringify(pointer)}\n`), {
        contentType: 'application/json',
        ifGenerationMatch: currentObject ? currentObject.generation : '0',
      });
      return { published: true, reason: 'published', pointer };
    } catch (error) {
      if (!isConflict(error)) throw error;
    }
  }
  throw seedError('pointer_update_conflict', 'pointer conflict');
}

let ttscSeedModule = null;

async function loadTtscSeed() {
  if (!ttscSeedModule) ttscSeedModule = await import('./ttsc-seed.mjs');
  return ttscSeedModule;
}

function assertStorage(storage) {
  if (typeof storage?.getObject !== 'function' || typeof storage?.putObject !== 'function') {
    throw seedError('invalid_storage', 'storage required');
  }
}

async function validateTtscSeedInput(ttsc, order, pnpmManifest) {
  const T = await loadTtscSeed();
  if (!ttsc || typeof ttsc !== 'object' || Array.isArray(ttsc)) {
    throw seedError('invalid_ttsc_seed', 'ttsc seed required');
  }
  const manifest = T.validateTtscSeedManifest(ttsc.manifest);
  if (manifest.generation !== order) {
    throw seedError('ttsc_generation_mismatch', 'ttsc generation differs');
  }
  if (manifest.pnpmKey !== pnpmManifest.key) {
    throw seedError('ttsc_pnpm_key_mismatch', 'ttsc pnpmKey differs');
  }
  if (manifest.sourceSha !== pnpmManifest.sourceSha) {
    throw seedError('ttsc_source_sha_mismatch', 'ttsc sourceSha differs');
  }
  if (ttsc.archive === undefined || ttsc.archive === null) {
    throw seedError('invalid_ttsc_archive', 'ttsc archive required');
  }
  const bytes = Buffer.isBuffer(ttsc.archive) ? ttsc.archive : Buffer.from(ttsc.archive);
  if (bytes.length !== manifest.compressedBytes || sha256(bytes) !== manifest.archiveSha256) {
    throw seedError('ttsc_archive_mismatch', 'ttsc archive mismatch');
  }
  T.validateTtscArchive(bytes, manifest);
  return { T, manifest, bytes, text: T.serializeTtscSeedManifest(manifest) };
}

async function validatePublishInputs({ manifest, archive, order, ttsc }) {
  if (!isText(order, GENERATION)) throw seedError('invalid_order', 'invalid order');
  const validated = validatePnpmSeedManifest(manifest);
  if (archive === undefined || archive === null)
    throw seedError('invalid_archive', 'archive required');
  const bytes = Buffer.isBuffer(archive) ? archive : Buffer.from(archive);
  if (bytes.length !== validated.compressedBytes || sha256(bytes) !== validated.archiveSha256) {
    throw seedError('archive_mismatch', 'archive mismatch');
  }
  const companion = await validateTtscSeedInput(ttsc, order, validated);
  return {
    order,
    validated,
    bytes,
    manifestText: serializePnpmSeedManifest(validated),
    companion,
  };
}

async function putTtscSeedCreateOnly(storage, companion) {
  const { T, manifest, bytes, text } = companion;
  await putImmutableObject(
    storage,
    T.ttscBlobObjectPath(manifest.archiveSha256),
    bytes,
    'application/zstd'
  );
  await putImmutableObject(
    storage,
    T.ttscManifestObjectPath(manifest.generation),
    Buffer.from(text),
    'application/json'
  );
}

async function stagePublication(storage, inputs) {
  const initial = await readCurrentPointer(storage);
  if (initial.current && BigInt(inputs.order) <= BigInt(initial.current.generation)) {
    return { stale: initial.current };
  }
  let activeManifest = await readExistingManifest(storage, inputs.validated.key);
  if (!activeManifest) {
    await putBlobCreateOnly(storage, blobObjectPath(inputs.validated.archiveSha256), inputs.bytes);
    activeManifest = await putManifestCreateOnly(
      storage,
      inputs.validated,
      manifestObjectPath(inputs.validated.key),
      inputs.manifestText
    );
  }
  await putTtscSeedCreateOnly(storage, inputs.companion);
  return { activeManifest };
}

async function finishPublication(entry, order) {
  if (entry.stale) return staleResult(entry.stale);
  const result = await updateCurrent(entry.storage, entry.activeManifest.key, order);
  if (!result.published) {
    return staleResult(result.pointer);
  }
  return {
    published: true,
    reason: result.reason,
    key: entry.activeManifest.key,
    archiveSha256: entry.activeManifest.archiveSha256,
    pointer: result.pointer,
  };
}

export async function publishPnpmSeed({ storage, manifest, archive, order, ttsc }) {
  assertStorage(storage);
  const inputs = await validatePublishInputs({ manifest, archive, order, ttsc });
  const staged = await stagePublication(storage, inputs);
  return finishPublication({ ...staged, storage }, order);
}

export async function publishPnpmSeedBuckets({ storages, manifest, archive, order, ttsc }) {
  if (!Array.isArray(storages) || storages.length === 0) {
    throw seedError('invalid_storage', 'storage required');
  }
  for (const storage of storages) assertStorage(storage);
  const inputs = await validatePublishInputs({ manifest, archive, order, ttsc });
  const staged = [];
  for (const storage of storages) {
    const entry = await stagePublication(storage, inputs);
    staged.push({ ...entry, storage });
  }
  const results = [];
  for (const entry of staged) {
    results.push(await finishPublication(entry, order));
  }
  return results;
}

/** In-memory storage fake enforcing GCS ifGenerationMatch preconditions. */
export function createInMemorySeedStorage() {
  const objects = new Map();
  const operations = [];
  let counter = 0n;
  return {
    operations,
    async getObject(path) {
      const object = objects.get(String(path));
      return object ? { body: Buffer.from(object.body), generation: object.generation } : null;
    },
    async objectExists(path) {
      return objects.has(String(path));
    },
    async putObject(path, body, options = {}) {
      const key = String(path);
      const existing = objects.get(key);
      const precondition = options?.ifGenerationMatch;
      if (precondition !== undefined && precondition !== null) {
        const expected = String(precondition);
        if (expected === '0' ? existing : !existing || existing.generation !== expected) {
          throw namedError('SeedStorageConflictError', 'precondition_failed', `conflict: ${key}`);
        }
      }
      counter += 1n;
      const generation = String(counter);
      objects.set(key, { body: Buffer.from(body ?? ''), generation });
      const match =
        precondition === undefined || precondition === null ? null : String(precondition);
      operations.push({ path: key, ifGenerationMatch: match, generation });
      return { generation };
    },
  };
}

/** GCS JSON API storage adapter; tests point apiBase at a local stand-in. */
export function createGcsSeedStorage(options) {
  const { bucket, accessToken } = options;
  const apiBase = options.apiBase ?? 'https://storage.googleapis.com';
  if (!bucket) throw seedError('invalid_options', 'bucket required');
  if (!accessToken) throw seedError('invalid_options', 'accessToken required');
  if (!/^https?:\/\/[^/]+/i.test(apiBase)) throw seedError('invalid_options', 'invalid apiBase');
  const base = apiBase.replace(/\/+$/, '');
  const bucketPath = encodeURIComponent(bucket);
  const headers = { Authorization: `Bearer ${accessToken}` };
  const gen = value => {
    if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) {
      throw seedError('storage_generation_missing', 'missing generation');
    }
    return value;
  };
  return {
    async getObject(path) {
      const url = `${base}/storage/v1/b/${bucketPath}/o/${encodeURIComponent(path)}?alt=media`;
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(60000) });
      if (response.status === 404) return null;
      if (!response.ok) throw seedError('storage_get_failed', `HTTP ${response.status}`);
      const header = response.headers.get('x-goog-generation');
      return { body: Buffer.from(await response.arrayBuffer()), generation: gen(header) };
    },
    async objectExists(path) {
      const url = `${base}/storage/v1/b/${bucketPath}/o/${encodeURIComponent(path)}`;
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(60000) });
      if (response.status === 404) return false;
      if (!response.ok) throw seedError('storage_get_failed', `HTTP ${response.status}`);
      return true;
    },
    async putObject(path, body, options = {}) {
      const params = new URLSearchParams({ uploadType: 'media', name: path });
      const match = options?.ifGenerationMatch;
      if (match !== undefined && match !== null) params.set('ifGenerationMatch', String(match));
      const url = `${base}/upload/storage/v1/b/${bucketPath}/o?${params}`;
      const headersWithType = {
        ...headers,
        'Content-Type': options?.contentType ?? 'application/octet-stream',
      };
      const response = await fetch(url, {
        method: 'POST',
        headers: headersWithType,
        body,
        signal: AbortSignal.timeout(120000),
      });
      if (response.status === 412 || response.status === 409) {
        throw namedError('SeedStorageConflictError', 'precondition_failed', 'conflict');
      }
      if (response.status === 403 && String(match ?? '') === '0') {
        const existsUrl = `${base}/storage/v1/b/${bucketPath}/o/${encodeURIComponent(path)}`;
        const exists = await fetch(existsUrl, {
          headers,
          signal: AbortSignal.timeout(60000),
        });
        if (exists.ok) {
          throw namedError('SeedStorageConflictError', 'precondition_failed', 'conflict');
        }
        if (exists.status !== 404) {
          throw seedError('storage_get_failed', `HTTP ${exists.status}`);
        }
      }
      if (!response.ok) throw seedError('storage_put_failed', `HTTP ${response.status}`);
      const json = await response.json();
      return { generation: gen(json?.generation) };
    },
  };
}

function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  if (!command) throw seedError('invalid_arguments', 'command required');
  const values = {};
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (!flag?.startsWith('--') || value === undefined) {
      throw seedError('invalid_arguments', 'expected --flag value');
    }
    const name = flag.slice(2);
    if (name === 'bucket') {
      values.bucket = [...(values.bucket ?? []), value];
    } else {
      if (values[name] !== undefined) {
        throw seedError('invalid_arguments', `duplicate --${name}`);
      }
      values[name] = value;
    }
  }
  return { command, values };
}

function requireFlags(values, required, allowed = required) {
  const extra = Object.keys(values).find(name => !allowed.includes(name));
  if (extra) throw seedError('invalid_arguments', `unexpected --${extra}`);
  for (const name of required) {
    if (name === 'bucket') {
      if (!values.bucket?.length) throw seedError('invalid_arguments', 'bucket required');
    } else if (typeof values[name] !== 'string' || !values[name]) {
      throw seedError('invalid_arguments', `--${name} required`);
    }
  }
}

async function runPrepareCli(values) {
  requireFlags(values, [
    'store',
    'repo-root',
    'source-sha',
    'generation',
    'archive-out',
    'manifest-out',
  ]);
  const prepared = await preparePnpmSeed({
    storeDir: values.store,
    repositoryRoot: values['repo-root'],
    sourceSha: values['source-sha'],
    generation: values.generation,
  });
  const archiveOut = resolve(values['archive-out']);
  const manifestOut = resolve(values['manifest-out']);
  mkdirSync(dirname(archiveOut), { recursive: true });
  mkdirSync(dirname(manifestOut), { recursive: true });
  writeFileSync(archiveOut, prepared.archive);
  writeFileSync(manifestOut, serializePnpmSeedManifest(prepared.manifest));
  const { key, archiveSha256, generation, compressedBytes, unpackedBytes, fileCount } =
    prepared.manifest;
  process.stdout.write(
    `${JSON.stringify({ key, archiveSha256, generation, compressedBytes, unpackedBytes, fileCount })}\n`
  );
}

async function runValidateCli(values) {
  requireFlags(values, ['archive', 'repo-root', 'scratch']);
  const result = await validatePnpmSeedCompleteness({
    archivePath: values.archive,
    repoRoot: values['repo-root'],
    scratchDir: values.scratch,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

async function runPublishCli(values) {
  requireFlags(
    values,
    ['manifest', 'archive', 'ttsc-manifest', 'ttsc-archive', 'order', 'bucket'],
    ['manifest', 'archive', 'ttsc-manifest', 'ttsc-archive', 'order', 'bucket', 'api-base']
  );
  const T = await loadTtscSeed();
  const manifest = validatePnpmSeedManifest(
    JSON.parse(readFileSync(resolve(values.manifest), 'utf8'))
  );
  const archive = readFileSync(resolve(values.archive));
  if (archive.length !== manifest.compressedBytes || sha256(archive) !== manifest.archiveSha256) {
    throw seedError('archive_mismatch', 'archive mismatch');
  }
  const ttscManifest = T.validateTtscSeedManifest(
    JSON.parse(readFileSync(resolve(values['ttsc-manifest']), 'utf8'))
  );
  const ttscArchive = readFileSync(resolve(values['ttsc-archive']));
  if (
    ttscArchive.length !== ttscManifest.compressedBytes ||
    sha256(ttscArchive) !== ttscManifest.archiveSha256
  ) {
    throw seedError('ttsc_archive_mismatch', 'ttsc archive mismatch');
  }
  T.validateTtscArchive(ttscArchive, ttscManifest);
  const accessToken = process.env.SEED_ACCESS_TOKEN;
  if (!accessToken) throw seedError('invalid_options', 'SEED_ACCESS_TOKEN required');
  const buckets = [...new Set(values.bucket ?? [])];
  const storages = buckets.map(bucket =>
    createGcsSeedStorage({
      bucket,
      accessToken,
      apiBase: values['api-base'],
    })
  );
  const results = await publishPnpmSeedBuckets({
    storages,
    manifest,
    archive,
    order: values.order,
    ttsc: { manifest: ttscManifest, archive: ttscArchive },
  });
  results.forEach((result, index) => {
    process.stdout.write(`${JSON.stringify({ bucket: buckets[index], ...result })}\n`);
  });
}

async function main(argv) {
  const { command, values } = parseCliArgs(argv);
  if (command === 'prepare') return runPrepareCli(values);
  if (command === 'validate') return runValidateCli(values);
  if (command === 'publish') return runPublishCli(values);
  throw seedError('invalid_arguments', `unknown command: ${command}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    process.stderr.write(`${error?.message ?? String(error)}\n`);
    process.exitCode = 1;
  });
}
