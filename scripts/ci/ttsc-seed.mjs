#!/usr/bin/env node
// Prepare, replay and validate the immutable ttsc compiler plugin seed. The
// compiled plugin tree is archived relative to the repository root with GNU
// tar and zstd; a missing tool fails with a named error.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';
import { computeTtscPluginKeyDetails } from './kwf-task.mjs';
import { computePnpmSeedKey } from './pnpm-seed-key.mjs';

const REPO = 'Kilo-Org/cloud';
const PLATFORM = 'linux';
const ARCH = 'x64';
const LIBC = 'glibc';
export const NODE_VERSION = '24.24.0';
export const GO_VERSION = 'go1.27.4';
// Producer bounds mirror native-worker-ttsc-gcs-seed.ts in Kilo-Org/kilo-workflow
// so a published seed is always accepted by the KWF GCS seed consumer.
export const MAX_COMPRESSED_BYTES = 512 * 1024 * 1024;
export const MAX_UNPACKED_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_FILE_COUNT = 10_000;
export const MAX_TAR_BYTES = MAX_UNPACKED_BYTES + (MAX_FILE_COUNT + 4) * 4096;
export const PLUGINS_RELATIVE_PATH = 'node_modules/.cache/ttsc/plugins';
// KWF builds the compiler plugins inside its runner image: the Ubuntu 24.04
// base and node:24.24.0-trixie-slim both resolve no C compiler toolchain
// (gcc/g++/ar/pkg-config are absent), so ttsc's hashPluginBuildEnvironment
// records the same CGO_ENABLED=0, bundled Go SDK identity and missing command
// identities on both sides. Keep this digest in sync with the workflow env.
export const BUILD_IMAGE =
  'node:24.24.0-trixie-slim@sha256:b44e0a7ec392495ac86efbc9de372f1924e45c4921257ff8692af039930cd2bb';
export const REPLAY_USER = '1001:1001';
export const SCRATCH_MARKER = '.kwf-ttsc-replay-scratch';
export const BUILD_ENVIRONMENT = Object.freeze({
  CGO_ENABLED: '0',
  CI: 'true',
  COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
  COREPACK_ENABLE_STRICT: '0',
  COREPACK_HOME: '/opt/corepack',
  GOCACHE: '/tmp/go-build',
  HOME: '/tmp',
  TMPDIR: '/tmp',
  pnpm_config_verify_deps_before_run: 'false',
});
const MANIFEST_FIELDS = (
  'version repository sourceSha generation pnpmKey closureKey fallbackKey platform arch libc ' +
  'nodeVersion goVersion archiveSha256 compressedBytes unpackedBytes fileCount'
).split(' ');
const HEX64 = /^[0-9a-f]{64}$/;
const SOURCE_SHA = /^[0-9a-f]{40}$/;
const GENERATION = /^[1-9][0-9]{0,18}$/;
const TAR_ARGS =
  '--sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner --format=posix ' +
  '--pax-option=exthdr.name=%d/PaxHeaders/%f,delete=atime,delete=ctime';
const ZSTD_ARGS = ['-q', '--no-progress', '-9', '-T1', '-c'];
const UNSAFE_MODE_BITS = 0o7002;

const namedError = (name, code, message) => Object.assign(new Error(message), { name, code });
export const ttscError = (code, message) => namedError('TtscSeedError', code, message);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const isText = (value, pattern) => typeof value === 'string' && pattern.test(value);
const lstatOrNull = path => lstatSync(path, { throwIfNoEntry: false }) ?? null;
const dirNames = dir => readdirSync(dir).sort();
const toolError = (tool, code) =>
  code === 'ENOENT'
    ? namedError(
        tool === 'tar' ? 'TtscSeedTarUnavailableError' : 'TtscSeedZstdUnavailableError',
        `${tool}_unavailable`,
        `${tool} unavailable`
      )
    : ttscError('archive_failed', `${tool} failed`);

function checkName(name) {
  let safe = Boolean(name) && name !== '.' && name !== '..' && !/[\\/]/.test(name);
  for (const character of name ?? '') {
    const code = character.codePointAt(0);
    if (code < 0x20 || code === 0x7f) safe = false;
  }
  if (!safe) throw ttscError('unsafe_name', 'unsafe entry name');
}

function checkMode(stat) {
  const mode = stat.mode & 0o7777;
  if ((mode & UNSAFE_MODE_BITS) !== 0) throw ttscError('unsafe_mode', 'unsafe entry mode');
}

function inspectPluginsTree(root) {
  const parts = PLUGINS_RELATIVE_PATH.split('/');
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    const stat = lstatOrNull(current);
    if (!stat) throw ttscError('missing_plugins', 'compiler plugins directory missing');
    if (stat.isSymbolicLink()) throw ttscError('symlink', 'compiler plugins symbolic link');
    if (!stat.isDirectory()) throw ttscError('special_file', 'compiler plugins not directory');
  }
  const state = { fileCount: 0, unpackedBytes: 0, files: 0 };
  const walk = relativeDir => {
    const directory = join(root, ...relativeDir.split('/'));
    for (const name of dirNames(directory)) {
      checkName(name);
      const relativePath = `${relativeDir}/${name}`;
      const stat = lstatOrNull(join(root, ...relativePath.split('/')));
      if (!stat) throw ttscError('plugins_changed', 'compiler plugins changed while reading');
      if (stat.isSymbolicLink()) throw ttscError('symlink', 'compiler plugins symbolic link');
      checkMode(stat);
      if (stat.isDirectory()) {
        walk(relativePath);
        continue;
      }
      if (!stat.isFile()) throw ttscError('special_file', 'compiler plugins special file');
      state.files += 1;
      state.fileCount += 1;
      state.unpackedBytes += stat.size;
      if (state.unpackedBytes > MAX_UNPACKED_BYTES || state.fileCount > MAX_FILE_COUNT) {
        throw ttscError('plugins_too_large', 'compiler plugins exceed bounds');
      }
    }
  };
  walk(PLUGINS_RELATIVE_PATH);
  if (state.files === 0) throw ttscError('empty_plugins', 'compiler plugins directory empty');
  return { fileCount: state.fileCount, unpackedBytes: state.unpackedBytes };
}

function captureStderrTail(stream, limit = 2048) {
  const chunks = [];
  let size = 0;
  stream.on('data', chunk => {
    chunks.push(chunk);
    size += chunk.length;
    while (size > limit) {
      const first = chunks[0];
      const excess = size - limit;
      if (first.length <= excess) {
        chunks.shift();
        size -= first.length;
      } else {
        chunks[0] = first.subarray(excess);
        size -= excess;
      }
    }
  });
  stream.on('error', () => {});
  return () => Buffer.concat(chunks).toString('utf8');
}

export function archiveTtscPlugins(repositoryRoot, options = {}) {
  const maxCompressedBytes = options.maxCompressedBytes ?? MAX_COMPRESSED_BYTES;
  const root = resolve(repositoryRoot);
  const args = [...TAR_ARGS.split(' '), '-C', root, '-cf', '-', PLUGINS_RELATIVE_PATH];
  const tar = spawn('tar', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const zstd = spawn('zstd', ZSTD_ARGS, { stdio: ['pipe', 'pipe', 'pipe'] });
  const chunks = [];
  let total = 0;
  let limitError = null;
  const tarStderr = captureStderrTail(tar.stderr);
  const zstdStderr = captureStderrTail(zstd.stderr);
  zstd.stdin.on('error', () => {});
  tar.stdout.on('error', () => {});
  zstd.stdout.on('data', chunk => {
    if (limitError) return;
    total += chunk.length;
    if (total > maxCompressedBytes) {
      limitError = ttscError('plugins_too_large', 'compiler plugins exceed bounds');
      tar.kill();
      zstd.kill();
      return;
    }
    chunks.push(chunk);
  });
  tar.stdout.pipe(zstd.stdin);
  const wait = (child, tool, readStderr) =>
    new Promise((resolveExit, rejectExit) => {
      child.on('error', error => rejectExit(toolError(tool, error.code)));
      child.on('close', code => {
        if (code === 0) return resolveExit();
        const detail = readStderr().trim();
        rejectExit(
          ttscError('archive_failed', `${tool} exited ${code}${detail ? `: ${detail}` : ''}`)
        );
      });
    });
  return Promise.all([wait(tar, 'tar', tarStderr), wait(zstd, 'zstd', zstdStderr)]).then(
    () => {
      if (limitError) throw limitError;
      return Buffer.concat(chunks);
    },
    error => {
      tar.kill();
      zstd.kill();
      throw limitError ?? error;
    }
  );
}

const badManifest = message => {
  throw ttscError('invalid_manifest', message);
};

export function validateTtscSeedManifest(manifest) {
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
  check(isText(m.generation, GENERATION), 'generation');
  check(isText(m.pnpmKey, HEX64), 'pnpmKey');
  check(isText(m.closureKey, HEX64), 'closureKey');
  check(isText(m.fallbackKey, HEX64), 'fallbackKey');
  check(m.platform === PLATFORM, 'platform');
  check(m.arch === ARCH, 'arch');
  check(m.libc === LIBC, 'libc');
  check(m.nodeVersion === NODE_VERSION, 'nodeVersion');
  check(m.goVersion === GO_VERSION, 'goVersion');
  check(isText(m.archiveSha256, HEX64), 'archiveSha256');
  const bounded = (value, max) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= max;
  check(bounded(m.compressedBytes, MAX_COMPRESSED_BYTES), 'compressedBytes');
  check(bounded(m.unpackedBytes, MAX_UNPACKED_BYTES), 'unpackedBytes');
  check(bounded(m.fileCount, MAX_FILE_COUNT), 'fileCount');
  return m;
}

export function serializeTtscSeedManifest(manifest) {
  return `${JSON.stringify(validateTtscSeedManifest(manifest), MANIFEST_FIELDS)}\n`;
}

export function ttscBlobObjectPath(archiveSha256) {
  if (!isText(archiveSha256, HEX64)) throw ttscError('invalid_archive', 'invalid sha256');
  return `v1/blobs/ttsc/${archiveSha256}.tar.zst`;
}

export function ttscManifestObjectPath(generation) {
  if (!isText(generation, GENERATION)) throw ttscError('invalid_generation', 'invalid generation');
  return `v1/keys/ttsc/${generation}.json`;
}

function parseOctal(field) {
  const text = field.toString('utf8').replace(/\0.*$/s, '').trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw ttscError('invalid_archive', 'invalid tar number');
  return Number.parseInt(text, 8);
}

function checkHeaderChecksum(header) {
  const expected = parseOctal(header.subarray(148, 156));
  let sum = 0;
  for (let index = 0; index < 512; index++) {
    sum += index >= 148 && index < 156 ? 0x20 : header[index];
  }
  if (sum !== expected) throw ttscError('invalid_archive', 'invalid tar checksum');
}

function parsePaxRecords(data) {
  const records = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space < 0) throw ttscError('invalid_archive', 'invalid pax record');
    const lengthText = data.subarray(offset, space).toString('utf8');
    if (!/^[0-9]+$/.test(lengthText)) throw ttscError('invalid_archive', 'invalid pax length');
    const length = Number.parseInt(lengthText, 10);
    if (!Number.isSafeInteger(length) || length <= space - offset + 1) {
      throw ttscError('invalid_archive', 'invalid pax length');
    }
    const end = offset + length;
    if (end > data.length || data[end - 1] !== 0x0a) {
      throw ttscError('invalid_archive', 'invalid pax record');
    }
    const record = data.subarray(space + 1, end - 1).toString('utf8');
    const equals = record.indexOf('=');
    if (equals <= 0) throw ttscError('invalid_archive', 'invalid pax record');
    const key = record.slice(0, equals);
    if (key !== 'path' && key !== 'size') {
      throw ttscError('invalid_archive', 'unsupported pax record');
    }
    const value = record.slice(equals + 1);
    if (key === 'size') {
      if (!/^(?:0|[1-9]\d*)$/.test(value)) {
        throw ttscError('invalid_archive', 'invalid pax size');
      }
      const size = Number(value);
      if (!Number.isSafeInteger(size) || size < 0) {
        throw ttscError('invalid_archive', 'invalid pax size');
      }
      records.size = size;
      offset = end;
      continue;
    }
    records.path = value;
    offset = end;
  }
  return records;
}

function validateArchivePath(rawPath, isDirectory) {
  const path = rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath;
  if (!path.startsWith(`${PLUGINS_RELATIVE_PATH}/`) && path !== PLUGINS_RELATIVE_PATH) {
    throw ttscError('path_traversal', 'archive entry outside compiler plugins');
  }
  const parts = path.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') {
      throw ttscError('path_traversal', 'unsafe archive path');
    }
    for (const character of part) {
      const code = character.codePointAt(0);
      if (code < 0x20 || code === 0x7f || character === '/' || character === '\\') {
        throw ttscError('path_traversal', 'unsafe archive path');
      }
    }
  }
  if (path === PLUGINS_RELATIVE_PATH && !isDirectory) {
    throw ttscError('invalid_archive', 'plugin file at archive root');
  }
  return path;
}

export function inspectTtscArchive(archiveBytes, options = {}) {
  const maxOutputLength = options.maxOutputLength ?? MAX_TAR_BYTES;
  let tar;
  try {
    tar = zstdDecompressSync(archiveBytes, { maxOutputLength });
  } catch (error) {
    if (error?.code === 'ERR_BUFFER_TOO_LARGE' || error instanceof RangeError) {
      throw ttscError('archive_too_large', 'decompressed archive exceeds bounds');
    }
    throw ttscError('invalid_archive', 'cannot decompress archive');
  }
  let offset = 0;
  let terminated = false;
  let pending = {};
  const seenPaths = new Set();
  let fileCount = 0;
  let unpackedBytes = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) {
      terminated = true;
      break;
    }
    checkHeaderChecksum(header);
    offset += 512;
    const type = String.fromCharCode(header[156] || 0x30);
    const headerSize = parseOctal(header.subarray(124, 136));
    const paxSize = pending.size === undefined ? headerSize : pending.size;
    if (!Number.isSafeInteger(paxSize) || paxSize < 0) {
      throw ttscError('invalid_archive', 'invalid tar size');
    }
    const padded = Math.ceil(paxSize / 512) * 512;
    if (offset + padded > tar.length) throw ttscError('invalid_archive', 'truncated tar entry');
    const body = tar.subarray(offset, offset + paxSize);
    offset += padded;
    if (type === 'x') {
      pending = parsePaxRecords(body);
      continue;
    }
    if (type === 'g' || type === 'L' || type === 'K') {
      throw ttscError('invalid_archive', 'unsupported tar header');
    }
    if (type === '1' || type === '2') {
      throw ttscError('symlink', 'archive link entry');
    }
    if (type === '3' || type === '4' || type === '6' || type === '7') {
      throw ttscError('special_file', 'archive special entry');
    }
    if (type !== '0' && type !== '\0' && type !== '5') {
      throw ttscError('invalid_archive', 'unsupported tar entry type');
    }
    const nameField = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
    const prefixField = header.subarray(345, 500).toString('utf8').replace(/\0.*$/s, '');
    const rawName = pending.path ?? (prefixField ? `${prefixField}/${nameField}` : nameField);
    const isDirectory = type === '5';
    const path = validateArchivePath(rawName, isDirectory);
    if (seenPaths.has(path)) throw ttscError('invalid_archive', 'duplicate archive entry');
    seenPaths.add(path);
    const mode = parseOctal(header.subarray(100, 108));
    if (!Number.isSafeInteger(mode) || mode > 0o777 || (mode & UNSAFE_MODE_BITS) !== 0) {
      throw ttscError('unsafe_mode', 'unsafe archive entry mode');
    }
    if (isDirectory) {
      if (paxSize !== 0) throw ttscError('invalid_archive', 'directory with payload');
    } else {
      fileCount += 1;
      unpackedBytes += paxSize;
      if (unpackedBytes > MAX_UNPACKED_BYTES || fileCount > MAX_FILE_COUNT) {
        throw ttscError('invalid_archive', 'archive exceeds bounds');
      }
    }
    pending = {};
  }
  if (!terminated) throw ttscError('invalid_archive', 'unterminated tar archive');
  if (offset < tar.length && tar.subarray(offset).some(byte => byte !== 0)) {
    throw ttscError('invalid_archive', 'trailing tar data');
  }
  if (fileCount === 0) throw ttscError('empty_plugins', 'archive contains no plugin files');
  return { fileCount, unpackedBytes };
}

export function validateTtscArchive(archive, manifest) {
  const validated = validateTtscSeedManifest(manifest);
  if (archive === undefined || archive === null) {
    throw ttscError('invalid_archive', 'archive required');
  }
  const bytes = Buffer.isBuffer(archive) ? archive : Buffer.from(archive);
  if (bytes.length !== validated.compressedBytes || sha256(bytes) !== validated.archiveSha256) {
    throw ttscError('archive_mismatch', 'archive mismatch');
  }
  const maxTarBytes = Math.min(
    MAX_TAR_BYTES,
    validated.unpackedBytes + (validated.fileCount + 2) * 4096 + 4 * 1024 * 1024
  );
  const inventory = inspectTtscArchive(bytes, { maxOutputLength: maxTarBytes });
  if (
    inventory.fileCount !== validated.fileCount ||
    inventory.unpackedBytes !== validated.unpackedBytes
  ) {
    throw ttscError('archive_inventory_mismatch', 'archive inventory differs');
  }
  return inventory;
}

function bundledGoBinary(root) {
  const bases = [join(root, 'packages', 'harness-sdk', 'package.json'), join(root, 'package.json')];
  for (const base of bases) {
    let ttscPackage;
    try {
      ttscPackage = createRequire(base).resolve('ttsc/package.json');
    } catch {
      continue;
    }
    const platformPackage = `@ttsc/${process.platform}-${process.arch}`;
    try {
      const resolved = createRequire(ttscPackage).resolve(`${platformPackage}/package.json`);
      const binary = join(
        dirname(resolved),
        'bin',
        'go',
        'bin',
        process.platform === 'win32' ? 'go.exe' : 'go'
      );
      const stat = lstatOrNull(binary);
      if (stat && stat.isFile()) return binary;
    } catch {
      continue;
    }
  }
  return null;
}

function goVersionOf(binary, cwd) {
  try {
    const output = execFileSync(binary, ['env', 'GOVERSION'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60000,
    }).trim();
    const match = /(go1\.[0-9]+(?:\.[0-9]+)?)/.exec(output);
    if (match) return match[1];
  } catch {
    return null;
  }
  return null;
}

export function resolveTtscGoVersion(repositoryRoot) {
  const root = resolve(repositoryRoot);
  const override = process.env.TTSC_GO_BINARY;
  const bundled = override ? null : bundledGoBinary(root);
  if (bundled) {
    const versionFile = join(dirname(bundled), '..', 'VERSION');
    const stat = lstatOrNull(versionFile);
    if (stat && stat.isFile()) {
      const match = /(go1\.[0-9]+(?:\.[0-9]+)?)/.exec(readFileSync(versionFile, 'utf8'));
      if (match) return match[1];
    }
  }
  const binary = override || bundled || 'go';
  const version = goVersionOf(binary, root);
  if (version) return version;
  throw ttscError('go_toolchain_missing', `cannot resolve Go toolchain version with ${binary}`);
}

export async function prepareTtscSeed(options) {
  const {
    repositoryRoot = process.cwd(),
    sourceSha,
    generation,
    pnpmManifest,
    platform = PLATFORM,
    arch = ARCH,
    libc = LIBC,
    nodeVersion = process.versions.node,
    pnpmVersion,
  } = options;
  if (!isText(sourceSha, SOURCE_SHA)) throw ttscError('invalid_source_sha', 'invalid sourceSha');
  if (!isText(generation, GENERATION)) {
    throw ttscError('invalid_generation', 'invalid generation');
  }
  const root = resolve(repositoryRoot);
  const goVersion = options.goVersion ?? resolveTtscGoVersion(root);
  if (goVersion !== GO_VERSION) {
    throw ttscError('go_version_mismatch', `Go ${goVersion} does not match ${GO_VERSION}`);
  }
  const { closureKey, fallbackKey } = computeTtscPluginKeyDetails(root);
  if (typeof closureKey !== 'string' || !HEX64.test(closureKey)) {
    throw ttscError('missing_closure_key', 'cannot compute the compiler plugin closure key');
  }
  const pnpmKey = computePnpmSeedKey({
    root,
    platform,
    arch,
    libc,
    nodeVersion,
    pnpmVersion,
  });
  if (pnpmManifest !== undefined) {
    if (
      !pnpmManifest ||
      typeof pnpmManifest !== 'object' ||
      pnpmManifest.key !== pnpmKey ||
      pnpmManifest.sourceSha !== sourceSha ||
      pnpmManifest.generation !== generation
    ) {
      throw ttscError('pnpm_manifest_mismatch', 'pnpm seed manifest differs');
    }
  }
  const inventory = inspectPluginsTree(root);
  if (inventory.unpackedBytes > MAX_UNPACKED_BYTES || inventory.fileCount > MAX_FILE_COUNT) {
    throw ttscError('plugins_too_large', 'compiler plugins exceed bounds');
  }
  const archive = await archiveTtscPlugins(root);
  const manifest = validateTtscSeedManifest({
    version: 1,
    repository: REPO,
    sourceSha,
    generation,
    pnpmKey,
    closureKey,
    fallbackKey,
    platform,
    arch,
    libc,
    nodeVersion,
    goVersion,
    archiveSha256: sha256(archive),
    compressedBytes: archive.length,
    unpackedBytes: inventory.unpackedBytes,
    fileCount: inventory.fileCount,
  });
  validateTtscArchive(archive, manifest);
  return { manifest, archive };
}

const REPLAY_IMAGE_PATTERN = /^[^\s@]+@sha256:[0-9a-f]{64}$/;
const REPLAY_OK = 'kwf-ttsc-replay-ok';
const RECOMPILE_PATTERN = /ttsc: building\b/;
const MAX_TOOL_OUTPUT = 64 * 1024 * 1024;
const MAX_DETAIL = 2048;

const runToolSync = (command, args, options = {}) => {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: MAX_TOOL_OUTPUT,
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || '').trim();
    const suffix = detail.length > MAX_DETAIL ? detail.slice(-MAX_DETAIL) : detail;
    throw ttscError('replay_setup_failed', `${command} failed${suffix ? `: ${suffix}` : ''}`);
  }
  return result;
};

const replayScript = closureKey =>
  [
    'set -euo pipefail',
    'prewarm_store_dir=/run/kwf-seed/store',
    `corepack pnpm --filter kilocode-monorepo --filter '@kilocode/harness-sdk...' install --frozen-lockfile --ignore-scripts --ignore-pnpmfile --offline --store-dir "$prewarm_store_dir"`,
    'cache_dir=/run/kwf-ttsc-cache',
    'plugin_key="$(node scripts/ttsc-plugin-key.mjs | sed -n "s/^key=//p")"',
    `test "$plugin_key" = '${closureKey}'`,
    'test ! -e node_modules/.cache/ttsc/go-build',
    'test ! -e /tmp/go-build',
    'copied=0',
    'for candidate in "$plugin_key" $KWF_TTSC_SEED_PLUGIN_KEYS; do',
    '  if [[ "$candidate" =~ ^[0-9a-f]{64}$ ]] && [ -f "$cache_dir/$candidate/.ready" ] && [ -d "$cache_dir/$candidate/plugins" ]; then',
    '    mkdir -p node_modules/.cache/ttsc',
    '    rm -rf node_modules/.cache/ttsc/plugins',
    '    cp -r --no-preserve=ownership "$cache_dir/$candidate/plugins" node_modules/.cache/ttsc/plugins',
    '    copied=1',
    '    break',
    '  fi',
    'done',
    'test "$copied" = 1',
    'corepack pnpm --filter @kilocode/harness-sdk run build',
    'test -s packages/harness-sdk/dist/index.js',
    'test -s packages/harness-sdk/dist/index.d.ts',
    `printf "%s\\n" "${REPLAY_OK}"`,
  ].join('\n');

const replayOwnershipScript = [
  'set -euo pipefail',
  'test "$(stat -c %u /work)" = 1001 || chown -R 1001:1001 /work',
  'test "$(stat -c %u /store)" = 1001 || chown -R 1001:1001 /store',
  'test "$(stat -c %u /store/v11 2>/dev/null || echo 1001)" = 1001 || chown -R 1001:1001 /store/v11',
  'test "$(stat -c %u /cache)" = 1001 || chown -R 1001:1001 /cache',
  'chmod -R a+rX /cache /corepack',
].join('\n');

export function buildReplayDockerArgs(options) {
  const {
    image = BUILD_IMAGE,
    workDir,
    storeDir,
    cacheDir,
    corepackDir,
    closureKey,
    fallbackKey,
  } = options ?? {};
  if (!isText(image, REPLAY_IMAGE_PATTERN)) {
    throw ttscError('invalid_image', 'replay image must be digest pinned');
  }
  if (!isText(closureKey, HEX64) || !isText(fallbackKey, HEX64)) {
    throw ttscError('invalid_manifest', 'invalid compiler plugin keys');
  }
  for (const [name, directory] of Object.entries({ workDir, storeDir, cacheDir, corepackDir })) {
    if (!isText(directory, /^\//)) {
      throw ttscError('invalid_arguments', `--${name} must be an absolute path`);
    }
  }
  const args = [
    'run',
    '--rm',
    '--init',
    '--name',
    'kwf-ttsc-replay',
    '--network',
    'none',
    '--pull=never',
    '--user',
    REPLAY_USER,
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    '--tmpfs=/tmp:rw,exec,nosuid,nodev,mode=1777,size=6g',
    '-v',
    `${workDir}:/work`,
    '-v',
    `${storeDir}:/run/kwf-seed/store`,
    '-v',
    `${cacheDir}:/run/kwf-ttsc-cache:ro`,
    '-v',
    `${corepackDir}:/opt/corepack:ro`,
    '--workdir',
    '/work',
  ];
  for (const [key, value] of Object.entries(BUILD_ENVIRONMENT)) {
    args.push('-e', `${key}=${value}`);
  }
  args.push('-e', `KWF_TTSC_SEED_PLUGIN_KEYS=${closureKey} ${fallbackKey}`);
  args.push('--entrypoint', 'bash', image, '-c', replayScript(closureKey));
  return args;
}

const allowedScratchParents = () => {
  const parents = [resolve(tmpdir())];
  if (process.env.RUNNER_TEMP) parents.push(resolve(process.env.RUNNER_TEMP));
  const home = resolve(homedir());
  const allowed = [];
  for (const parent of new Set(parents)) {
    if (parent === '/' || parent === home) continue;
    allowed.push(parent);
    try {
      const realParent = realpathSync(parent);
      if (realParent !== parent && realParent !== '/' && realParent !== home) {
        allowed.push(realParent);
      }
    } catch {
      // A missing allowed parent cannot contain this existing ancestor.
    }
  }
  return allowed;
};

const nearestExistingRealPath = directory => {
  const tail = [];
  let current = directory;
  for (;;) {
    if (lstatOrNull(current) !== null) {
      const base = realpathSync(current);
      return tail.length === 0 ? base : join(base, ...tail);
    }
    const parent = dirname(current);
    if (parent === current) return directory;
    tail.unshift(basename(current));
    current = parent;
  }
};

const assertAllowedReplayPath = (directory, repoRoot, code, label) => {
  if (typeof directory !== 'string' || !directory.trim()) {
    throw ttscError(code, `${label} required`);
  }
  const resolved = resolve(directory);
  let real;
  try {
    real = nearestExistingRealPath(resolved);
  } catch {
    throw ttscError(code, `${label} cannot be resolved`);
  }
  const repo = resolve(repoRoot);
  let repoReal = repo;
  try {
    repoReal = nearestExistingRealPath(repo);
  } catch {
    repoReal = repo;
  }
  const reserved = new Set([resolve('/'), resolve(homedir())]);
  if (process.env.RUNNER_TEMP) {
    reserved.add(resolve(process.env.RUNNER_TEMP));
    try {
      reserved.add(nearestExistingRealPath(resolve(process.env.RUNNER_TEMP)));
    } catch {
      // The lexical RUNNER_TEMP remains reserved.
    }
  }
  const repoRoots = new Set([repo, repoReal]);
  const isReservedOrRepo = candidate =>
    reserved.has(candidate) ||
    [...repoRoots].some(root => candidate === root || candidate.startsWith(`${root}${sep}`));
  if (isReservedOrRepo(resolved) || isReservedOrRepo(real)) {
    throw ttscError(code, `${label} is reserved`);
  }
  const allowedParents = allowedScratchParents();
  const withinAllowed = candidate =>
    allowedParents.some(parent => candidate !== parent && candidate.startsWith(`${parent}${sep}`));
  if (!withinAllowed(resolved) || !withinAllowed(real)) {
    throw ttscError(code, `${label} outside allowed parent`);
  }
  return resolved;
};

export function assertSafeScratchDir(scratchDir, repoRoot) {
  const resolved = assertAllowedReplayPath(
    scratchDir,
    repoRoot,
    'invalid_scratch',
    'scratch directory'
  );
  const stat = lstatOrNull(resolved);
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw ttscError('invalid_scratch', 'scratch path is not a directory');
    }
    const marker = lstatOrNull(join(resolved, SCRATCH_MARKER));
    if (!marker || marker.isSymbolicLink() || !marker.isFile()) {
      throw ttscError('invalid_scratch', 'refusing to remove a non-scratch directory');
    }
  }
  return resolved;
}

export function assertSafeReplayDir(directory, repoRoot, label) {
  const name = typeof label === 'string' && label ? label : 'replay';
  const resolved = assertAllowedReplayPath(
    directory,
    repoRoot,
    'invalid_arguments',
    `${name} directory`
  );
  const stat = lstatOrNull(resolved);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw ttscError('invalid_arguments', `${name} directory required`);
  }
  return resolved;
}

export function buildReplayOwnershipDockerArgs(options) {
  const { image = BUILD_IMAGE, workDir, storeDir, cacheDir, corepackDir } = options ?? {};
  if (!isText(image, REPLAY_IMAGE_PATTERN)) {
    throw ttscError('invalid_image', 'replay image must be digest pinned');
  }
  for (const [name, directory] of Object.entries({ workDir, storeDir, cacheDir, corepackDir })) {
    if (!isText(directory, /^\//)) {
      throw ttscError('invalid_arguments', `--${name} must be an absolute path`);
    }
  }
  return [
    'run',
    '--rm',
    '--network',
    'none',
    '--user',
    '0:0',
    '--cap-drop=ALL',
    '--cap-add=CHOWN',
    '--cap-add=FOWNER',
    '--cap-add=DAC_OVERRIDE',
    '--security-opt=no-new-privileges:true',
    '-v',
    `${workDir}:/work`,
    '-v',
    `${storeDir}:/store`,
    '-v',
    `${cacheDir}:/cache`,
    '-v',
    `${corepackDir}:/corepack`,
    '--entrypoint',
    'bash',
    image,
    '-c',
    replayOwnershipScript,
  ];
}

export function verifyReplayResult(result) {
  const output = String(result?.output ?? '');
  if (RECOMPILE_PATTERN.test(output)) {
    throw ttscError('replay_recompiled', 'ttsc attempted to recompile compiler plugins');
  }
  if (result?.status !== 0) {
    const detail = output.trim();
    const suffix = detail.length > MAX_DETAIL ? detail.slice(-MAX_DETAIL) : detail;
    throw ttscError('replay_failed', `offline harness build failed${suffix ? `: ${suffix}` : ''}`);
  }
  if (!output.includes(REPLAY_OK)) {
    throw ttscError('replay_incomplete', 'offline harness build did not finish');
  }
}

export function replayTtscSeed(options = {}) {
  const {
    repositoryRoot = process.cwd(),
    sourceSha,
    archive,
    manifest,
    store,
    corepack,
    scratch,
    image = BUILD_IMAGE,
  } = options;
  const validated = validateTtscSeedManifest(manifest);
  if (!isText(sourceSha, SOURCE_SHA) || validated.sourceSha !== sourceSha) {
    throw ttscError('invalid_source_sha', 'sourceSha differs from manifest');
  }
  if (!isText(image, REPLAY_IMAGE_PATTERN)) {
    throw ttscError('invalid_image', 'replay image must be digest pinned');
  }
  const root = resolve(repositoryRoot);
  const scratchDir = assertSafeScratchDir(scratch, root);
  const storeDir = assertSafeReplayDir(store, root, 'store');
  const corepackDir = assertSafeReplayDir(corepack, root, 'corepack');
  const bytes = Buffer.isBuffer(archive) ? archive : Buffer.from(archive ?? '');
  validateTtscArchive(bytes, validated);
  const { closureKey, fallbackKey } = computeTtscPluginKeyDetails(root);
  if (closureKey !== validated.closureKey || fallbackKey !== validated.fallbackKey) {
    throw ttscError('replay_key_mismatch', 'producer keys differ from consumer keys');
  }
  rmSync(scratchDir, { recursive: true, force: true });
  mkdirSync(scratchDir, { recursive: true });
  writeFileSync(join(scratchDir, SCRATCH_MARKER), '');
  const workDir = join(scratchDir, 'work');
  const cacheDir = join(scratchDir, 'cache');
  const extractDir = join(scratchDir, 'extract');
  for (const directory of [workDir, cacheDir, extractDir]) {
    mkdirSync(directory, { recursive: true });
  }
  const archiveFile = join(scratchDir, 'ttsc-archive.tar.zst');
  writeFileSync(archiveFile, bytes);
  runToolSync('tar', [
    '--zstd',
    '-xf',
    archiveFile,
    '-C',
    extractDir,
    '--no-same-owner',
    '--no-same-permissions',
  ]);
  const extractedPlugins = join(extractDir, ...PLUGINS_RELATIVE_PATH.split('/'));
  const closureEntry = join(cacheDir, validated.closureKey);
  mkdirSync(closureEntry, { recursive: true });
  renameSync(extractedPlugins, join(closureEntry, 'plugins'));
  writeFileSync(join(closureEntry, '.ready'), '');
  if (validated.fallbackKey !== validated.closureKey) {
    runToolSync('cp', ['-al', closureEntry, join(cacheDir, validated.fallbackKey)]);
  }
  const repoArchive = join(scratchDir, 'repo.tar');
  runToolSync('git', ['-C', root, 'archive', '--format=tar', `--output=${repoArchive}`, sourceSha]);
  runToolSync('tar', ['-xf', repoArchive, '-C', workDir]);
  runToolSync(
    'docker',
    buildReplayOwnershipDockerArgs({ image, workDir, storeDir, cacheDir, corepackDir })
  );
  const run = spawnSync(
    'docker',
    buildReplayDockerArgs({
      image,
      workDir,
      storeDir,
      cacheDir,
      corepackDir,
      closureKey: validated.closureKey,
      fallbackKey: validated.fallbackKey,
    }),
    { encoding: 'utf8', maxBuffer: MAX_TOOL_OUTPUT }
  );
  if (run.error) throw run.error;
  verifyReplayResult({
    status: run.status ?? 1,
    output: `${run.stdout ?? ''}${run.stderr ?? ''}`,
  });
  const files = ['packages/harness-sdk/dist/index.js', 'packages/harness-sdk/dist/index.d.ts'];
  for (const relative of files) {
    const stat = lstatOrNull(join(workDir, ...relative.split('/')));
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) {
      throw ttscError('replay_dist_invalid', `missing or empty ${relative}`);
    }
  }
  return {
    closureKey: validated.closureKey,
    fallbackKey: validated.fallbackKey,
    archiveSha256: validated.archiveSha256,
    files,
  };
}

export function checkTtscToolchain(repositoryRoot) {
  if (process.versions.node !== NODE_VERSION) {
    throw ttscError(
      'node_version_mismatch',
      `Node ${process.versions.node} does not match ${NODE_VERSION}`
    );
  }
  const goVersion = resolveTtscGoVersion(repositoryRoot);
  if (goVersion !== GO_VERSION) {
    throw ttscError('go_version_mismatch', `Go ${goVersion} does not match ${GO_VERSION}`);
  }
  return { nodeVersion: process.versions.node, goVersion };
}

function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  if (!command) throw ttscError('invalid_arguments', 'command required');
  const values = {};
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (!flag?.startsWith('--') || value === undefined) {
      throw ttscError('invalid_arguments', 'expected --flag value');
    }
    const name = flag.slice(2);
    if (values[name] !== undefined) {
      throw ttscError('invalid_arguments', `duplicate --${name}`);
    }
    values[name] = value;
  }
  return { command, values };
}

function requireFlags(values, required, allowed = required) {
  const extra = Object.keys(values).find(name => !allowed.includes(name));
  if (extra) throw ttscError('invalid_arguments', `unexpected --${extra}`);
  for (const name of required) {
    if (typeof values[name] !== 'string' || !values[name]) {
      throw ttscError('invalid_arguments', `--${name} required`);
    }
  }
}

async function runPrepareCli(values) {
  requireFlags(
    values,
    ['repo-root', 'source-sha', 'generation', 'archive-out', 'manifest-out'],
    [
      'repo-root',
      'source-sha',
      'generation',
      'archive-out',
      'manifest-out',
      'pnpm-manifest',
      'platform',
      'arch',
      'libc',
      'node-version',
      'pnpm-version',
      'go-version',
    ]
  );
  const pnpmManifest = values['pnpm-manifest']
    ? JSON.parse(readFileSync(resolve(values['pnpm-manifest']), 'utf8'))
    : undefined;
  const prepared = await prepareTtscSeed({
    repositoryRoot: values['repo-root'],
    sourceSha: values['source-sha'],
    generation: values.generation,
    pnpmManifest,
    platform: values.platform,
    arch: values.arch,
    libc: values.libc,
    nodeVersion: values['node-version'],
    pnpmVersion: values['pnpm-version'],
    goVersion: values['go-version'],
  });
  const archiveOut = resolve(values['archive-out']);
  const manifestOut = resolve(values['manifest-out']);
  mkdirSync(dirname(archiveOut), { recursive: true });
  mkdirSync(dirname(manifestOut), { recursive: true });
  writeFileSync(archiveOut, prepared.archive);
  writeFileSync(manifestOut, serializeTtscSeedManifest(prepared.manifest));
  const {
    pnpmKey,
    closureKey,
    fallbackKey,
    generation,
    archiveSha256,
    compressedBytes,
    unpackedBytes,
    fileCount,
    goVersion,
  } = prepared.manifest;
  process.stdout.write(
    `${JSON.stringify({
      pnpmKey,
      closureKey,
      fallbackKey,
      generation,
      archiveSha256,
      compressedBytes,
      unpackedBytes,
      fileCount,
      goVersion,
    })}\n`
  );
}

function runCheckToolchainCli(values) {
  requireFlags(values, ['repo-root']);
  process.stdout.write(`${JSON.stringify(checkTtscToolchain(values['repo-root']))}\n`);
}

function runReplayCli(values) {
  requireFlags(
    values,
    ['repo-root', 'source-sha', 'archive', 'manifest', 'store', 'corepack', 'scratch'],
    ['repo-root', 'source-sha', 'archive', 'manifest', 'store', 'corepack', 'scratch', 'image']
  );
  const archive = readFileSync(resolve(values.archive));
  const manifest = JSON.parse(readFileSync(resolve(values.manifest), 'utf8'));
  const summary = replayTtscSeed({
    repositoryRoot: values['repo-root'],
    sourceSha: values['source-sha'],
    archive,
    manifest,
    store: values.store,
    corepack: values.corepack,
    scratch: values.scratch,
    image: values.image ?? process.env.TTSC_SEED_BUILD_IMAGE ?? BUILD_IMAGE,
  });
  process.stdout.write(`${JSON.stringify(summary)}\n`);
}

async function main(argv) {
  const { command, values } = parseCliArgs(argv);
  if (command === 'prepare') return runPrepareCli(values);
  if (command === 'check-toolchain') return runCheckToolchainCli(values);
  if (command === 'replay') return runReplayCli(values);
  throw ttscError('invalid_arguments', `unknown command: ${command}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    process.stderr.write(`${error?.message ?? String(error)}\n`);
    process.exitCode = 1;
  });
}
