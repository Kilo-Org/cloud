#!/usr/bin/env node
// Fixed sandbox task dispatcher for NativePlan tasks. The plan may only name
// an allowlisted task kind and validated scalar fields; every command is built
// here as an explicit argv array and spawned with shell: false.
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

import { LINT_GROUPS, PACKAGE_TYPECHECK_GROUPS } from '../affected-workspaces.mjs';
import { isMainModule } from '../validate.mjs';
import { WIRING_SHARD_COUNT } from '../ci-wiring-suites.mjs';
import {
  CAN_TARGETED_TEST_PATTERNS,
  CLOUD_AGENT_WORKERS_SHARD_COUNT,
  isValidCloudAgentRows,
} from './cloud-agent-plan.mjs';
import {
  DB_SUITES,
  MOBILE_RELATED_MAX_FILES,
  MOBILE_RELATED_MAX_GUARD_FILES,
  MOBILE_RELATED_SHARD_COUNT,
} from './full-inventory.mjs';
import { FULL_WEB_SHARDS, MAX_RELATED_WEB_FILES } from './match-path-filters.mjs';
import { discoverMobileFsReadingTestPaths } from './mobile-fs-reading-tests.mjs';
import {
  MOBILE_RELATED_GUARD_FILE_RE,
  MOBILE_RELATED_SOURCE_FILE_RE,
  isMobileRelatedGuardFileList,
  isSafeMobileRelatedPathChars,
} from './mobile-related-input.mjs';
import {
  MAX_BINS,
  MAX_MEMBERS_PER_BIN,
  commandFor,
  installFiltersFor,
} from './pack-selected-tests.mjs';
import { isJestWorkspace, packedWorkerCap } from './run-packed-tests.mjs';

const POLICY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export const MAX_RESULT_BYTES = 64 * 1024;
export const MAX_ANNOTATIONS = 50;
export const MAX_AFFECTED_INPUT_BYTES = 16 * 1024;
const MAX_CAPTURE_BYTES = 256 * 1024;
const SUITE_NAMES = new Set(['ci', 'kilo-app-ci', 'extension-ci', 'kilo-mcp-catalog']);
const PROFILES = new Set(['fast', 'normal', 'postgres', 'isolated', 'hosted']);
const TASK_KEY_RE = /^[a-zA-Z0-9._:/-]{1,256}$/;
const POSTGRES_BASE_URL = 'postgresql://postgres:postgres@localhost:5432/postgres';
const POSTGRES_LABEL_URL =
  'postgresql://postgres:postgres@localhost:5432/manual_request_labels_test';
// Native web-test-shard containers are capped at 8 vCPUs; 6 Jest workers leave
// headroom for Postgres/Redis and Node GC while avoiding host-vCPU oversubscription.
const WEB_TEST_MAX_WORKERS = '6';
const TIMEOUT_GRACE_MS = 5000;
const FORCE_SETTLE_MS = 250;
const EXIT_CLOSE_GRACE_MS = 250;
const SIGNAL_GRACE_MS = 250;
let externalTerminationSignal = null;
const AFFECTED_STRING_FIELDS = [
  'reasons',
  'full_checks',
  'dirs',
  'deploy_dirs',
  'packages',
  'test_only_dirs',
  'test_only_packages',
  'test_only_files',
  'own_test_only_dirs',
  'config_test_dirs',
];
const AFFECTED_KEYS = new Set(['base', 'base_valid', 'full', ...AFFECTED_STRING_FIELDS]);

const KIND_REASONS = Object.freeze({
  'browser-acl': 'requires a Docker-backed privileged PostgreSQL proof',
  'vercel-firewall-rules': 'requires a hosted reusable workflow and OIDC credentials',
  'mobile-ssh-rust': 'requires a hosted Rust toolchain',
  'mobile-ssh-rust-integration': 'requires Docker networks and a privileged hosted runner',
  'mobile-diagram-host': 'requires a hosted Chromium runner',
  'sts-db-lease-postgres': 'requires sudo and a Docker PostgreSQL wrapper',
  'extension-e2e-shard': 'requires a hosted Chromium/xvfb runner',
  'catalog-main': 'requires production catalog and Vectorize credentials',
});

const TYPE_CHECK_GROUPS = new Set(['web', 'storybook', 'trpc', ...PACKAGE_TYPECHECK_GROUPS]);
const LINT_GROUP_SET = new Set(LINT_GROUPS);
// Base-pinned in-flight plans may still name the legacy unsharded suite.
const ACCEPTED_DB_SUITES = new Set([...DB_SUITES, 'session-ingest-do']);
const NO_INSTALL_KINDS = new Set([
  'repo-guards',
  'browser-acl',
  'vercel-firewall-rules',
  'extension-e2e-shard',
]);
const SEED_MANIFEST_ENV = 'KWF_SEED_MANIFEST_PATH';
const SEED_STORE_ENV = 'KWF_SEED_STORE_DIR';
const DEFAULT_SEED_MANIFEST_PATH = '/run/kwf-seed/manifest.json';
const DEFAULT_SEED_STORE_DIR = '/run/kwf-seed/store';
const TTSC_PLUGIN_CACHE_ENV = 'KWF_TTSC_PLUGIN_CACHE_DIR';
const TTSC_PLUGIN_KEY_RE = /^[0-9a-f]{64}$/;
const DIST_MANIFEST_MAX_BYTES = 16 * 1024 * 1024;
const MAX_CACHED_DIST_FILE_BYTES = 32 * 1024 * 1024;
const MAX_CACHED_DIST_TOTAL_BYTES = 128 * 1024 * 1024;
const DIST_KEY_SCRIPT_TIMEOUT_MS = 120000;
const TRPC_PROBE_TIMEOUT_MS = 60000;
const PROBE_BASE_RE = /^[0-9a-f]{40}$/;
const DIST_KEY_SCRIPT_CLOSURES = Object.freeze({
  'scripts/harness-sdk-build-key.mjs': Object.freeze([
    'scripts/harness-sdk-build-key.mjs',
    'scripts/build-key-inputs.mjs',
    'scripts/changed-dependencies.mjs',
  ]),
  'scripts/trpc-declaration-key.mjs': Object.freeze([
    'scripts/trpc-declaration-key.mjs',
    'scripts/build-key-inputs.mjs',
    'scripts/changed-dependencies.mjs',
    'scripts/validate.mjs',
  ]),
});
const PREWARMED_DIST_CACHE = Object.freeze({
  harnessSdk: Object.freeze({
    packageName: '@kilocode/harness-sdk',
    namespace: 'harness-sdk-dist',
    keyScript: 'scripts/harness-sdk-build-key.mjs',
    targetRelDir: 'packages/harness-sdk/dist',
    requiredEntries: Object.freeze(['index.js', 'index.d.ts']),
  }),
  trpc: Object.freeze({
    packageName: '@kilocode/trpc',
    namespace: 'trpc-dist',
    keyScript: 'scripts/trpc-declaration-key.mjs',
    targetRelDir: 'packages/trpc/dist',
    requiredEntries: Object.freeze(['index.d.ts', 'mobile.d.ts']),
  }),
});
// The lockfile-wide fallback key shared with the trusted main pre-warmer.
// Format: sha256 of "platform\0arch\0nodeVersion\0" followed by each path +
// "\0" + file bytes + "\0", in the order below.
const TTSC_KEY_FILES = Object.freeze([
  'pnpm-lock.yaml',
  'scripts/ttsc-plugin-key.mjs',
  'scripts/build-key-inputs.mjs',
  '.github/actions/ttsc-plugin-cache/action.yml',
]);
const ROOT_PROJECT = 'kilocode-monorepo';
// Test selection must stay fixed so shard test sets match the canonical task
// cache key, which binds testSelection: 'disabled' for shard kinds.
const DISABLED_TEST_SELECTION_ENV = Object.freeze({ BLACKSMITH_TEST_SELECTION: '0' });
const WEB_INSTALL_FILTERS = Object.freeze(['web...', ROOT_PROJECT]);
const MOBILE_INSTALL_FILTERS = Object.freeze(['kilo-app...', ROOT_PROJECT]);
const MOBILE_TRPC_INSTALL_FILTERS = Object.freeze([
  'kilo-app...',
  '@kilocode/trpc...',
  'web...',
  ROOT_PROJECT,
]);
const EXTENSION_INSTALL_FILTERS = Object.freeze(['kilo-extension...', 'web...', ROOT_PROJECT]);
const EXTENSION_BUILD_FIREFOX_INSTALL_FILTERS = Object.freeze(['kilo-extension...', ROOT_PROJECT]);
const CLOUD_AGENT_INSTALL_FILTERS = Object.freeze([
  'cloud-agent-next...',
  '@kilocode/cloud-agent-wrapper...',
  'notifications...',
  'cloudflare-git-token-service...',
  'web...',
  'cloudflare-session-ingest...',
  'cloudflare-uts-feed...',
  ROOT_PROJECT,
]);

function seedStatus(options = {}) {
  const manifestPath =
    options.seedManifestPath ?? process.env[SEED_MANIFEST_ENV] ?? DEFAULT_SEED_MANIFEST_PATH;
  const storeDir = options.seedStoreDir ?? process.env[SEED_STORE_ENV] ?? DEFAULT_SEED_STORE_DIR;
  try {
    if (!statSync(storeDir).isDirectory()) return { available: false };
    accessSync(storeDir, constants.R_OK | constants.W_OK | constants.X_OK);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
      return { available: false };
    }
    if (Object.hasOwn(manifest, 'available') && manifest.available !== true) {
      return { available: false };
    }
    const storeVersion = manifest.storeVersion;
    if (
      typeof storeVersion !== 'string' ||
      !/^[A-Za-z0-9._-]+$/.test(storeVersion) ||
      storeVersion === '.' ||
      storeVersion === '..'
    ) {
      return { available: false };
    }
    const versionDir = resolve(storeDir, storeVersion);
    accessSync(versionDir, constants.R_OK | constants.W_OK | constants.X_OK);
    if (!statSync(resolve(versionDir, 'files')).isDirectory()) return { available: false };
    if (!statSync(resolve(versionDir, 'index.db')).isFile()) return { available: false };
    return { available: true, storeDir };
  } catch {
    return { available: false };
  }
}

function safeLstat(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

function ttscPluginCacheDir() {
  const configured = process.env[TTSC_PLUGIN_CACHE_ENV];
  if (typeof configured !== 'string' || configured === '' || !isAbsolute(configured)) return null;
  try {
    const stats = lstatSync(configured);
    if (stats.isSymbolicLink() || !stats.isDirectory()) return null;
    return realpathSync(configured);
  } catch {
    return null;
  }
}

function ttscCacheWarning(message) {
  process.stderr.write(`kwf-task: ttsc plugin cache: ${message}\n`);
}

export function computeTtscPluginKey(workDir) {
  const hash = createHash('sha256');
  hash.update(`${process.platform}\0${process.arch}\0${process.version}\0`);
  for (const relativePath of TTSC_KEY_FILES) {
    const filePath = resolve(workDir, relativePath);
    const stats = safeLstat(filePath);
    if (stats === null || stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error(`${relativePath} must be a regular file in ${workDir}`);
    }
    hash.update(relativePath).update('\0').update(readFileSync(filePath)).update('\0');
  }
  return hash.digest('hex');
}

function closureTtscPluginKey(workDir) {
  const script = resolve(workDir, 'scripts', 'ttsc-plugin-key.mjs');
  const jsYaml = resolve(workDir, 'node_modules', 'js-yaml', 'package.json');
  const scriptStats = safeLstat(script);
  if (
    safeLstat(jsYaml) === null ||
    scriptStats === null ||
    !scriptStats.isFile() ||
    scriptStats.isSymbolicLink()
  ) {
    return null;
  }
  try {
    const stdout = execFileSync(process.execPath, [script], {
      cwd: workDir,
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30000,
    });
    const match = /key=([0-9a-f]{64})/.exec(stdout);
    if (match && TTSC_PLUGIN_KEY_RE.test(match[1])) return match[1];
  } catch {
    // The lockfile fallback key below still covers this workspace.
  }
  return null;
}

export function computeTtscPluginKeyDetails(workDir) {
  const closureKey = closureTtscPluginKey(workDir);
  return { closureKey, fallbackKey: computeTtscPluginKey(workDir) };
}

export function computeTtscPluginKeys(workDir) {
  const { closureKey, fallbackKey } = computeTtscPluginKeyDetails(workDir);
  const keys = [];
  if (closureKey !== null) keys.push(closureKey);
  if (!keys.includes(fallbackKey)) keys.push(fallbackKey);
  return keys;
}

function ensureSafeDirectory(root, parts) {
  let current = root;
  for (const part of parts) {
    current = resolve(current, part);
    const stats = safeLstat(current);
    if (stats === null) {
      mkdirSync(current);
      continue;
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error(`refusing symlink or non-directory at ${current}`);
    }
  }
  return current;
}

function copyTreeSafely(source, destination) {
  const sourceStats = lstatSync(source);
  if (sourceStats.isSymbolicLink() || !sourceStats.isDirectory()) {
    throw new Error(`refusing to copy non-directory ${source}`);
  }
  const destinationStats = safeLstat(destination);
  if (destinationStats === null) {
    mkdirSync(destination);
  } else if (destinationStats.isSymbolicLink() || !destinationStats.isDirectory()) {
    throw new Error(`refusing to copy into symlink or non-directory ${destination}`);
  }
  for (const entry of readdirSync(source)) {
    const sourcePath = resolve(source, entry);
    const destinationPath = resolve(destination, entry);
    const stats = lstatSync(sourcePath);
    if (stats.isSymbolicLink()) {
      throw new Error(`refusing symlink ${entry}`);
    }
    if (stats.isDirectory()) {
      copyTreeSafely(sourcePath, destinationPath);
      continue;
    }
    if (!stats.isFile()) {
      throw new Error(`refusing unsupported entry ${entry}`);
    }
    const existing = safeLstat(destinationPath);
    if (existing !== null && (existing.isSymbolicLink() || !existing.isFile())) {
      throw new Error(`refusing to overwrite non-file ${destinationPath}`);
    }
    copyFileSync(sourcePath, destinationPath);
    chmodSync(destinationPath, stats.mode & 0o777);
  }
}

function ttscEntryReady(entryDir) {
  const entryStats = safeLstat(entryDir);
  if (entryStats === null) return false;
  if (entryStats.isSymbolicLink() || !entryStats.isDirectory()) {
    throw new Error('cache entry is not a real directory');
  }
  const readyStats = safeLstat(resolve(entryDir, '.ready'));
  if (readyStats === null) return false;
  if (readyStats.isSymbolicLink() || !readyStats.isFile()) {
    throw new Error('cache ready marker is not a real file');
  }
  return true;
}

function prewarmedDistCacheWarning(message) {
  process.stderr.write(`kwf-task: prewarmed dist cache: ${message}\n`);
}

function normalizeDistRelativePath(value, label) {
  if (typeof value !== 'string' || value === '') throw new Error(`${label} path is empty`);
  if (
    value.includes('\\') ||
    [...value].some(character => {
      const code = character.charCodeAt(0);
      return code < 0x20 || code === 0x7f;
    })
  ) {
    throw new Error(`${label} path is invalid`);
  }
  let normalized = value;
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  if (
    normalized === '' ||
    normalized.startsWith('/') ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.split('/').some(part => part === '' || part === '.' || part === '..')
  ) {
    throw new Error(`${label} path is unsafe: ${value}`);
  }
  return normalized;
}

function realDirectoryInside(rootReal, path, label) {
  const stats = safeLstat(path);
  if (stats === null) return { exists: false, real: null };
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`${label} is not a real directory`);
  }
  const real = realpathSync(path);
  const rel = relative(rootReal, real);
  if (rel === '' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
    throw new Error(`${label} escapes ${rootReal}`);
  }
  return { exists: true, real };
}

function requireRealFile(path, label) {
  const stats = safeLstat(path);
  if (stats === null) throw new Error(`${label} is missing`);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`${label} is not a real file`);
  }
  return stats;
}

function parseDistManifest(content) {
  if (content === '') throw new Error('manifest is empty');
  const trimmed = content.endsWith('\n') ? content.slice(0, -1) : content;
  const lines = trimmed.split('\n');
  const entries = new Map();
  for (const line of lines) {
    const match = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    if (!match) throw new Error('manifest line is malformed');
    const path = normalizeDistRelativePath(match[2], 'manifest');
    if (entries.has(path)) throw new Error(`manifest lists ${path} twice`);
    entries.set(path, match[1]);
  }
  if (entries.size === 0) throw new Error('manifest is empty');
  return entries;
}

function regularFileDigest(root, relativePath) {
  const rootPath = resolve(root);
  const rootStats = safeLstat(rootPath);
  if (rootStats === null || rootStats.isSymbolicLink() || !rootStats.isDirectory()) return null;
  const normalized = normalizeDistRelativePath(relativePath, 'key script closure');
  const parts = normalized.split('/');
  let current = rootPath;
  for (const part of parts.slice(0, -1)) {
    current = resolve(current, part);
    const stats = safeLstat(current);
    if (stats === null || stats.isSymbolicLink() || !stats.isDirectory()) return null;
  }
  const filePath = resolve(current, parts.at(-1));
  const stats = safeLstat(filePath);
  if (stats === null || stats.isSymbolicLink() || !stats.isFile()) return null;
  if (stats.size > 1024 * 1024) return null;
  const rel = relative(realpathSync(rootPath), realpathSync(filePath));
  if (rel === '' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) return null;
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function computeDistCacheKey(workDir, keyScript, remainingMs, policyRoot = POLICY_ROOT) {
  const normalizedScript = normalizeDistRelativePath(keyScript, 'key script');
  const closure = DIST_KEY_SCRIPT_CLOSURES[normalizedScript];
  if (closure === undefined) return null;
  const workRoot = resolve(workDir);
  const policyRootPath = resolve(policyRoot);
  for (const relativePath of closure) {
    const policyDigest = regularFileDigest(policyRootPath, relativePath);
    if (policyDigest === null) return null;
    const workDigest = regularFileDigest(workRoot, relativePath);
    if (workDigest === null || workDigest !== policyDigest) return null;
  }
  const timeoutMs =
    remainingMs === undefined
      ? DIST_KEY_SCRIPT_TIMEOUT_MS
      : Math.min(DIST_KEY_SCRIPT_TIMEOUT_MS, remainingMs);
  if (timeoutMs <= 0) return null;
  const scriptPath = resolve(workRoot, normalizedScript);
  const stdout = execFileSync(process.execPath, [scriptPath], {
    cwd: workRoot,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
  });
  const matches = [...stdout.matchAll(/^key=([0-9a-f]{64})$/gm)];
  if (matches.length !== 1) throw new Error('key script did not print a single 64-hex key');
  return matches[0][1];
}

function assertDistTreeWithinBounds(rootDir, label) {
  let totalBytes = 0;
  const walk = directory => {
    for (const entry of readdirSync(directory)) {
      const full = resolve(directory, entry);
      const stats = lstatSync(full);
      if (stats.isSymbolicLink()) throw new Error(`symlink in ${label}: ${entry}`);
      if (stats.isDirectory()) {
        walk(full);
        continue;
      }
      if (!stats.isFile()) throw new Error(`unsupported ${label} entry ${entry}`);
      if (stats.size > MAX_CACHED_DIST_FILE_BYTES) {
        throw new Error(`${label} file ${entry} exceeds ${MAX_CACHED_DIST_FILE_BYTES} bytes`);
      }
      totalBytes += stats.size;
      if (totalBytes > MAX_CACHED_DIST_TOTAL_BYTES) {
        throw new Error(`${label} exceeds ${MAX_CACHED_DIST_TOTAL_BYTES} bytes`);
      }
    }
  };
  walk(rootDir);
}

function verifyStagedDist(stagingDir, manifest, requiredEntries) {
  const seen = new Set();
  let totalBytes = 0;
  const walk = (directory, prefix) => {
    for (const entry of readdirSync(directory).sort()) {
      const full = resolve(directory, entry);
      const stats = lstatSync(full);
      if (stats.isSymbolicLink()) throw new Error(`symlink in dist: ${entry}`);
      const rel = prefix === '' ? entry : `${prefix}/${entry}`;
      if (stats.isDirectory()) {
        walk(full, rel);
        continue;
      }
      if (!stats.isFile()) throw new Error(`unsupported dist entry ${rel}`);
      if (stats.size > MAX_CACHED_DIST_FILE_BYTES) {
        throw new Error(`cached dist file ${rel} exceeds ${MAX_CACHED_DIST_FILE_BYTES} bytes`);
      }
      totalBytes += stats.size;
      if (totalBytes > MAX_CACHED_DIST_TOTAL_BYTES) {
        throw new Error(`cached dist exceeds ${MAX_CACHED_DIST_TOTAL_BYTES} bytes`);
      }
      const expected = manifest.get(rel);
      if (expected === undefined) throw new Error(`unlisted dist file ${rel}`);
      const digest = createHash('sha256').update(readFileSync(full)).digest('hex');
      if (digest !== expected) throw new Error(`dist hash mismatch for ${rel}`);
      seen.add(rel);
    }
  };
  walk(stagingDir, '');
  for (const path of manifest.keys()) {
    if (!seen.has(path)) throw new Error(`missing dist file ${path}`);
  }
  for (const entry of requiredEntries) {
    if (!seen.has(entry)) throw new Error(`missing required dist entry ${entry}`);
  }
}

export function tryRestorePrewarmedDist({
  cacheDir,
  namespace,
  keyScript,
  workDir,
  targetRelDir,
  requiredEntries,
  remainingMs,
  policyRoot = POLICY_ROOT,
}) {
  if (remainingMs !== undefined && remainingMs <= 0) {
    return { hit: false, key: null, reason: 'deadline-exceeded' };
  }
  if (typeof cacheDir !== 'string' || !isAbsolute(cacheDir)) {
    return { hit: false, key: null, reason: 'cache-dir-unavailable' };
  }
  if (typeof namespace !== 'string' || !/^[a-z0-9-]+$/.test(namespace)) {
    throw new Error('invalid dist cache namespace');
  }
  const cacheStats = safeLstat(cacheDir);
  if (cacheStats === null) return { hit: false, key: null, reason: 'cache-dir-missing' };
  if (cacheStats.isSymbolicLink() || !cacheStats.isDirectory()) {
    throw new Error('cache directory is not a real directory');
  }
  const cacheRoot = realpathSync(cacheDir);
  const namespaceDir = realDirectoryInside(cacheRoot, resolve(cacheRoot, namespace), 'namespace');
  if (!namespaceDir.exists) {
    return { hit: false, key: null, reason: 'namespace-missing' };
  }
  const workRoot = resolve(workDir);
  let key;
  try {
    key = computeDistCacheKey(workRoot, keyScript, remainingMs, policyRoot);
    if (key === null) return { hit: false, key: null, reason: 'key-script-mismatch' };
    const entryDir = realDirectoryInside(
      namespaceDir.real,
      resolve(namespaceDir.real, key),
      'entry'
    );
    if (!entryDir.exists) return { hit: false, key, reason: 'entry-missing' };
    const readyStats = safeLstat(resolve(entryDir.real, '.ready'));
    if (readyStats === null) return { hit: false, key, reason: 'not-ready' };
    if (readyStats.isSymbolicLink() || !readyStats.isFile()) {
      throw new Error('cache entry ready marker is not a real file');
    }
    const manifestStats = requireRealFile(resolve(entryDir.real, 'manifest.sha256'), 'manifest');
    if (manifestStats.size > DIST_MANIFEST_MAX_BYTES) throw new Error('manifest is too large');
    const manifest = parseDistManifest(
      readFileSync(resolve(entryDir.real, 'manifest.sha256'), 'utf8')
    );
    const distDir = realDirectoryInside(
      entryDir.real,
      resolve(entryDir.real, 'dist'),
      'cached dist'
    );
    if (!distDir.exists) throw new Error('cached dist is missing');
    assertDistTreeWithinBounds(distDir.real, 'cached dist');
    const required = requiredEntries.map(entry =>
      normalizeDistRelativePath(entry, 'required entry')
    );
    const normalizedTarget = normalizeDistRelativePath(targetRelDir, 'target dist');
    const targetDir = resolve(workRoot, normalizedTarget);
    const parts = normalizedTarget.split('/');
    const parentDir = ensureSafeDirectory(workRoot, parts.slice(0, -1));
    const baseName = parts.at(-1);
    const suffix = `${process.pid}-${randomBytes(6).toString('hex')}`;
    const stagingDir = resolve(parentDir, `.${baseName}-restore-${suffix}`);
    const backupDir = resolve(parentDir, `.${baseName}-backup-${suffix}`);
    let backupMoved = false;
    try {
      mkdirSync(stagingDir);
      copyTreeSafely(distDir.real, stagingDir);
      verifyStagedDist(stagingDir, manifest, required);
      const targetStats = safeLstat(targetDir);
      if (targetStats !== null) {
        if (targetStats.isSymbolicLink() || !targetStats.isDirectory()) {
          throw new Error('target dist is not a real directory');
        }
        renameSync(targetDir, backupDir);
        backupMoved = true;
      }
      try {
        renameSync(stagingDir, targetDir);
      } catch (error) {
        if (backupMoved) {
          try {
            renameSync(backupDir, targetDir);
            backupMoved = false;
          } catch {
            // Leave the backup in place if restoring the previous dist failed.
            backupMoved = false;
          }
        }
        throw error;
      }
      try {
        rmSync(backupDir, { recursive: true, force: true });
        backupMoved = false;
      } catch {
        // The finally block retries removing the previous dist backup.
      }
      return { hit: true, key };
    } finally {
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of a failed restore staging directory.
      }
      if (backupMoved) {
        try {
          rmSync(backupDir, { recursive: true, force: true });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          process.stderr.write(
            `[kwf-task] warning: failed to remove dist backup ${backupDir}: ${message}\n`
          );
        }
      }
    }
  } catch (error) {
    if (error && typeof error === 'object' && key !== undefined) error.distCacheKey = key;
    throw error;
  }
}
function restoreTtscPlugins(workDir, cacheDir, keys) {
  let cachedPlugins = null;
  let matchedKey = null;
  for (const key of keys) {
    if (typeof key !== 'string' || !TTSC_PLUGIN_KEY_RE.test(key)) continue;
    const entryDir = resolve(cacheDir, key);
    if (!ttscEntryReady(entryDir)) continue;
    const candidate = resolve(entryDir, 'plugins');
    const stats = safeLstat(candidate);
    if (stats === null) continue;
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error('cached plugins is not a real directory');
    }
    cachedPlugins = candidate;
    matchedKey = key;
    break;
  }
  if (cachedPlugins === null) return null;
  const ttscDir = ensureSafeDirectory(workDir, ['node_modules', '.cache', 'ttsc']);
  const targetDir = resolve(ttscDir, 'plugins');
  const stagingDir = resolve(
    ttscDir,
    `.plugins-restore-${process.pid}-${randomBytes(6).toString('hex')}`
  );
  try {
    copyTreeSafely(cachedPlugins, stagingDir);
    const targetStats = safeLstat(targetDir);
    if (targetStats !== null) {
      if (targetStats.isSymbolicLink() || !targetStats.isDirectory()) {
        throw new Error('plugins target is not a real directory');
      }
      rmSync(targetDir, { recursive: true, force: true });
    }
    renameSync(stagingDir, targetDir);
    return matchedKey;
  } finally {
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of a failed restore staging directory.
    }
  }
}

function trpcInstallFilters(kind, input) {
  const filters = ['@kilocode/trpc...', 'kilo-extension...', 'web...', '@kilocode/harness-sdk...'];
  if (kind === 'lint-group') {
    const affected = input.affected;
    const full = affected.full === true || affected.full_checks.includes('lint');
    if (full) filters.push('kilo-app...');
  }
  filters.push(ROOT_PROJECT);
  return filters;
}

function installPlanFor(kind, input) {
  switch (kind) {
    case 'format-check':
    case 'dependency-cycle-check':
      return { filters: [ROOT_PROJECT], ignoreScripts: true };
    case 'ci-wiring-shard':
      return {
        filters: ['cloudflare-usage-ingest', '@kilocode/env-config', ROOT_PROJECT],
        ignoreScripts: true,
      };
    case 'test-scripts-shard':
    case 'sts-db-lease-postgres':
      return { filters: [], ignoreScripts: true };
    case 'mobile-i18n-leftover':
      return { filters: MOBILE_INSTALL_FILTERS, ignoreScripts: true };
    case 'mobile-check-unused':
      // The probe reads @kilocode/trpc through its declaration program and
      // web through its path aliases, so the probe run installs both closures.
      return {
        filters:
          input.probeBase === undefined ? MOBILE_INSTALL_FILTERS : MOBILE_TRPC_INSTALL_FILTERS,
        ignoreScripts: true,
      };
    case 'web-build':
      return { filters: WEB_INSTALL_FILTERS, ignoreScripts: false };
    case 'lint-group':
      if (input.group === 'web' || input.group === 'web-1' || input.group === 'web-2') {
        return { filters: [], ignoreScripts: true };
      }
      if (input.group === 'trpc') {
        return { filters: trpcInstallFilters(kind, input), ignoreScripts: true };
      }
      return { filters: [], ignoreScripts: true };
    case 'typecheck-group':
      if (input.group === 'web') return { filters: [], ignoreScripts: true };
      if (input.group === 'storybook') {
        return {
          filters: ['@kilocode/storybook...', 'web...', ROOT_PROJECT],
          ignoreScripts: true,
        };
      }
      if (input.group === 'trpc') {
        return { filters: trpcInstallFilters(kind, input), ignoreScripts: true };
      }
      return { filters: [], ignoreScripts: true };
    case 'web-test-shard':
      return { filters: ['web...', 'ai-gateway...', ROOT_PROJECT], ignoreScripts: true };
    case 'test-scripts-db':
      if (input.suite === 'container-usage') {
        return {
          filters: ['container-usage-meter...', '@kilocode/db...', ROOT_PROJECT],
          ignoreScripts: true,
        };
      }
      if (
        input.suite === 'session-ingest-do' ||
        input.suite === 'session-ingest-do-1' ||
        input.suite === 'session-ingest-do-2'
      ) {
        return {
          filters: [
            'cloudflare-session-ingest...',
            'notifications...',
            'cloudflare-security-auto-analysis...',
          ],
          ignoreScripts: true,
        };
      }
      if (input.suite === 'session-ingest-pg') {
        return {
          filters: [
            'cloudflare-session-ingest...',
            'notifications...',
            'cloudflare-security-auto-analysis...',
            '@kilocode/db...',
            ROOT_PROJECT,
          ],
          ignoreScripts: true,
        };
      }
      return {
        filters: ['@kilocode/worker-utils...', '@kilocode/db...', ROOT_PROJECT],
        ignoreScripts: true,
      };
    case 'uts-postgres':
      return { filters: ['cloudflare-uts...'], ignoreScripts: false };
    case 'cloud-agent-row':
      return { filters: CLOUD_AGENT_INSTALL_FILTERS, ignoreScripts: true };
    case 'workspace-packed-bin':
      return {
        filters: installFiltersFor(input.members.map(member => member.name)),
        ignoreScripts: !input.members.some(member => member.name === 'kilo-extension'),
      };
    case 'mobile-typecheck':
    case 'mobile-lint':
      return { filters: MOBILE_TRPC_INSTALL_FILTERS, ignoreScripts: true };
    case 'mobile-test-shard':
    case 'mobile-i18n-catalogs':
    case 'mobile-ssh-rust':
    case 'mobile-ssh-rust-integration':
      return { filters: MOBILE_INSTALL_FILTERS, ignoreScripts: true };
    case 'extension-verify':
      return { filters: EXTENSION_INSTALL_FILTERS, ignoreScripts: false };
    case 'extension-build-firefox':
      return { filters: EXTENSION_BUILD_FIREFOX_INSTALL_FILTERS, ignoreScripts: false };
    case 'catalog-pr':
    case 'catalog-main':
      return {
        filters: ['web...', 'cloud-agent-next', ROOT_PROJECT],
        ignoreScripts: false,
      };
    case 'harness-sdk':
      return { filters: ['@kilocode/harness-sdk...', ROOT_PROJECT], ignoreScripts: false };
    case 'mobile-diagram-host':
      return { filters: WEB_INSTALL_FILTERS, ignoreScripts: false };
    case 'session-sync-postgres':
      return {
        filters: ['cloudflare-session-sync...', 'auto-routing...', '@kilocode/db...', ROOT_PROJECT],
        ignoreScripts: false,
      };
    case 'webhook-execution-callbacks':
      return {
        filters: ['cloud-agent-next...', 'cloudflare-webhook-agent-ingest...', ROOT_PROJECT],
        ignoreScripts: true,
      };
    case 'build-ai-gateway':
      return { filters: ['ai-gateway...', ROOT_PROJECT], ignoreScripts: false };
    case 'build-ai-gateway-secure-proxy':
      return { filters: ['ai-gateway-secure-proxy...', ROOT_PROJECT], ignoreScripts: false };
    case 'drizzle-check':
      return { filters: ['@kilocode/db...', ROOT_PROJECT], ignoreScripts: false };
    default:
      return { filters: [], ignoreScripts: true };
  }
}

const TRANSFORM_CACHE_FAMILY_KINDS = Object.freeze({
  workers: 'cloud-agent-row',
  web: 'web-test-shard',
  mobile: 'mobile-test-shard',
});
export const TRANSFORM_CACHE_FAMILIES = Object.freeze(Object.keys(TRANSFORM_CACHE_FAMILY_KINDS));

export function transformCacheInstallPlan(family) {
  const kind =
    typeof family === 'string' && Object.hasOwn(TRANSFORM_CACHE_FAMILY_KINDS, family)
      ? TRANSFORM_CACHE_FAMILY_KINDS[family]
      : null;
  if (kind === null) fail(`unknown transform cache family ${String(family)}`);
  return installPlanFor(kind, {});
}

export function transformCacheInstallArgs(family, options = {}) {
  const plan = transformCacheInstallPlan(family);
  const seed = seedStatus(options);
  const args = ['install', '--frozen-lockfile'];
  if (plan.ignoreScripts) args.push('--ignore-scripts');
  for (const filter of plan.filters) args.push('--filter', filter);
  if (seed.available) args.push(`--config.store-dir=${seed.storeDir}`);
  args.push('--offline', '--prefer-offline');
  return args;
}

function installStepFor(kind, input, options = {}) {
  const plan = installPlanFor(kind, input);
  const seed = seedStatus(options);
  const args = ['install', '--frozen-lockfile'];
  if (plan.ignoreScripts) args.push('--ignore-scripts');
  for (const filter of plan.filters) args.push('--filter', filter);
  const withArgs = extra => {
    const list = [...args, ...extra];
    const preferIndex = list.indexOf('--prefer-offline');
    return preferIndex === -1
      ? list
      : list.filter((arg, index) => arg !== '--prefer-offline' || index === preferIndex);
  };
  if (!seed.available) return step('pnpm', withArgs(['--prefer-offline']));
  const storeArg = `--config.store-dir=${seed.storeDir}`;
  const offlineArgs = withArgs([storeArg, '--offline', '--prefer-offline']);
  const onlineArgs = withArgs([storeArg, '--prefer-offline']);
  return step('pnpm', offlineArgs, {
    fallback: { command: 'pnpm', args: onlineArgs },
  });
}

function fail(message) {
  throw new TypeError(`kwf task: ${message}`);
}

function requireObject(value, name) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(`${name} must be an object`);
  }
  return value;
}

function requireString(value, name) {
  if (typeof value !== 'string' || value === '') fail(`${name} must be a non-empty string`);
  return value;
}

function requireTaskKey(value, name) {
  if (typeof value !== 'string' || !TASK_KEY_RE.test(value)) {
    fail(`${name} must match ${TASK_KEY_RE}`);
  }
  return value;
}

function requireStringArray(value, name) {
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string')) {
    fail(`${name} must be an array of strings`);
  }
  return value;
}

function validateAffectedSelection(value) {
  const affected = requireObject(value, 'affected');
  for (const key of Object.keys(affected)) {
    if (!AFFECTED_KEYS.has(key)) fail(`affected has unexpected field ${key}`);
  }
  if (typeof affected.base !== 'string') fail('affected.base must be a string');
  requireBoolean(affected.base_valid, 'affected.base_valid');
  requireBoolean(affected.full, 'affected.full');
  for (const field of AFFECTED_STRING_FIELDS) {
    requireStringArray(affected[field], `affected.${field}`);
  }
  if (Buffer.byteLength(JSON.stringify(affected), 'utf8') > MAX_AFFECTED_INPUT_BYTES) {
    fail(`affected selection exceeds ${MAX_AFFECTED_INPUT_BYTES} bytes`);
  }
  return affected;
}

function requireBoolean(value, name) {
  if (typeof value !== 'boolean') fail(`${name} must be a boolean`);
  return value;
}

function requirePositiveInt(value, name) {
  if (!Number.isInteger(value) || value < 1) fail(`${name} must be a positive integer`);
  return value;
}

// A caller may ask for fewer workers than the packed cap, never more: an
// unset, invalid, or looser override keeps the cap.
function envWorkerCap(envName, cap) {
  const raw = process.env[envName];
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw.trim())) return cap;
  const value = Number(raw.trim());
  return Number.isSafeInteger(value) ? Math.min(value, cap) : cap;
}

function requireSafePath(value, name, { allowAt = false } = {}) {
  const pattern = allowAt ? /^[A-Za-z0-9._@()[\]/-]+$/ : /^[A-Za-z0-9._()[\]/-]+$/;
  if (
    typeof value !== 'string' ||
    value === '' ||
    !pattern.test(value) ||
    value.startsWith('/') ||
    value.split('/').includes('..')
  ) {
    fail(`${name} must be a safe relative path`);
  }
  return value;
}

function isValidPackageName(name) {
  if (!/^(?:@[a-z0-9._-]+\/)?[a-zA-Z0-9._-]+$/.test(name) || name.startsWith('-')) {
    return false;
  }
  const segments = name.startsWith('@') ? name.slice(1).split('/') : [name];
  return segments.every(segment => segment !== '.' && segment !== '..' && !segment.startsWith('-'));
}

function requireMembers(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MEMBERS_PER_BIN) {
    fail(`members must contain 1..${MAX_MEMBERS_PER_BIN} entries`);
  }
  const lanesByName = new Map();
  const lanesByDir = new Map();
  return value.map((raw, index) => {
    const member = requireObject(raw, `members[${index}]`);
    for (const key of Object.keys(member)) {
      if (!['name', 'dir', 'suite', 'heartbeatResponsible', 'lane'].includes(key)) {
        fail(`members[${index}] has unexpected field ${key}`);
      }
    }
    const name = requireString(member.name, `members[${index}].name`);
    if (!isValidPackageName(name)) fail(`members[${index}].name is invalid`);
    const dir = requireSafePath(member.dir, `members[${index}].dir`, { allowAt: true });
    const out = { name, dir };
    if (member.suite !== undefined) {
      const suite = requireString(member.suite, `members[${index}].suite`);
      if (!/^[a-z0-9-]+$/.test(suite)) fail(`members[${index}].suite is invalid`);
      out.suite = suite;
    }
    if (member.heartbeatResponsible !== undefined) {
      out.heartbeatResponsible = requireBoolean(
        member.heartbeatResponsible,
        `members[${index}].heartbeatResponsible`
      );
    }
    if (member.lane !== undefined) {
      if (member.lane !== 0 && member.lane !== 1) {
        fail(`members[${index}].lane must be 0 or 1`);
      }
      out.lane = member.lane;
    }
    const lane = out.lane ?? 0;
    for (const [label, key, seen] of [
      ['name', name, lanesByName],
      ['dir', dir, lanesByDir],
    ]) {
      if (seen.has(key) && seen.get(key) !== lane) {
        fail(`members[${index}] ${label} ${key} appears in multiple lanes`);
      }
      seen.set(key, lane);
    }
    return out;
  });
}

function validateInputFields(input, allowed) {
  const allowedSet = new Set(['kind', ...allowed]);
  for (const key of Object.keys(input)) {
    if (!allowedSet.has(key)) fail(`unexpected input field ${key} for ${input.kind}`);
  }
}

function readProbeBase(input) {
  if (input.probeBase === undefined) return null;
  if (typeof input.probeBase !== 'string' || !PROBE_BASE_RE.test(input.probeBase)) {
    fail('probeBase must be a 40-character hex sha');
  }
  return input.probeBase;
}

// Run the declaration-program probe before the heavy mobile work. Only a
// parsed `types_changed=false` skips the gated steps; any probe failure,
// timeout, missing output or absent base leaves every step enabled.
function withTrpcProbe(probeBase, steps) {
  if (probeBase === null) return steps;
  return [
    step('node', ['scripts/ci/trpc-program-probe.mjs'], {
      env: { TRPC_PROBE_BASE: probeBase },
      trpcProbe: true,
    }),
    ...steps.map(entry => ({ ...entry, skipWhenTrpcUnchanged: true })),
  ];
}

function prewarmedDistBuildStep(kind, extra = {}) {
  const descriptor = PREWARMED_DIST_CACHE[kind];
  return step('pnpm', ['--filter', descriptor.packageName, 'run', 'build'], {
    ...extra,
    prewarmDistCache: {
      namespace: descriptor.namespace,
      keyScript: descriptor.keyScript,
      targetRelDir: descriptor.targetRelDir,
      requiredEntries: [...descriptor.requiredEntries],
    },
  });
}

function webTestWorkerEnv() {
  const configured = process.env.JEST_MAX_WORKERS;
  return {
    JEST_MAX_WORKERS:
      typeof configured === 'string' && configured.trim() !== ''
        ? configured.trim()
        : WEB_TEST_MAX_WORKERS,
  };
}

function step(command, args, extra = {}) {
  if (typeof command !== 'string' || command === '') fail('step command must be non-empty');
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) {
    fail('step args must be strings');
  }
  return { command, args, ...extra };
}

function fixedNodeEval(source) {
  return ['node', ['-e', source]];
}

function validateShardInput(input, { total, label }) {
  validateInputFields(input, ['shard', 'total']);
  const shard = requirePositiveInt(input.shard, 'shard');
  const actualTotal = requirePositiveInt(input.total, 'total');
  if (actualTotal !== total) fail(`${label} total must be ${total}`);
  if (shard > actualTotal) fail(`${label} shard out of range`);
  return { shard, total: actualTotal };
}

function buildCommands(kind, input, options = {}) {
  switch (kind) {
    case 'format-check':
      validateInputFields(input, []);
      return { steps: [step('pnpm', ['run', 'format:check'])] };
    case 'repo-guards':
      validateInputFields(input, []);
      return {
        steps: [
          step('bash', ['scripts/sync-plugin-shared.sh', '--check']),
          step('bash', ['scripts/check-plugin-openclaw-pin.sh']),
          step('node', [
            '--test',
            '--test-concurrency=3',
            'scripts/verifier-inventory.test.mjs',
            'scripts/firewall-rule-inventory.test.mjs',
            'scripts/vercel-firewall-rules.test.mjs',
            'scripts/pqc-crypto-guard.test.mjs',
            'scripts/email-literal-guardrail.test.mjs',
            'scripts/spend-writer-audit.test.mjs',
          ]),
        ],
      };
    case 'ci-wiring-shard': {
      const shard = validateShardInput(input, { total: WIRING_SHARD_COUNT, label: 'ci-wiring' });
      return {
        steps: [
          step('node', [
            'scripts/ci-wiring-suites.mjs',
            '--shard',
            `${shard.shard}/${shard.total}`,
          ]),
        ],
      };
    }
    case 'typecheck-group': {
      validateInputFields(input, ['group', 'affected']);
      const group = requireString(input.group, 'group');
      if (!TYPE_CHECK_GROUPS.has(group)) fail(`unknown typecheck group ${group}`);
      const affected = validateAffectedSelection(input.affected);
      const affectedEnv = { KILO_AFFECTED: JSON.stringify(affected) };
      if (group === 'trpc') {
        return {
          steps: [
            prewarmedDistBuildStep('trpc'),
            prewarmedDistBuildStep('harnessSdk'),
            step('scripts/typecheck-all.sh', ['--group', 'trpc'], {
              env: { ...affectedEnv, KILO_TYPECHECK_TRPC_BUILT: '1' },
            }),
          ],
        };
      }
      return {
        steps: [step('scripts/typecheck-all.sh', ['--group', group], { env: affectedEnv })],
      };
    }
    case 'lint-group': {
      validateInputFields(input, ['group', 'affected']);
      const group = requireString(input.group, 'group');
      if (!LINT_GROUP_SET.has(group)) fail(`unknown lint group ${group}`);
      const affected = validateAffectedSelection(input.affected);
      const affectedEnv = { KILO_AFFECTED: JSON.stringify(affected) };
      if (group === 'trpc') {
        return {
          steps: [
            prewarmedDistBuildStep('trpc'),
            prewarmedDistBuildStep('harnessSdk'),
            step('scripts/lint-all.sh', ['--group', 'trpc'], { env: affectedEnv }),
          ],
        };
      }
      return {
        steps: [step('scripts/lint-all.sh', ['--group', group], { env: affectedEnv })],
      };
    }
    case 'web-test-shard': {
      validateInputFields(input, ['mode', 'shard', 'shardTotal', 'files']);
      const mode = input.mode;
      if (mode === 'full') {
        if (input.files !== undefined) fail('full web-test-shard must not carry files');
        const shard = requirePositiveInt(input.shard, 'shard');
        const total = requirePositiveInt(input.shardTotal, 'shardTotal');
        if (total !== FULL_WEB_SHARDS.length || shard > total)
          fail(`full web-test-shard must use 1..${FULL_WEB_SHARDS.length} shards`);
        return {
          steps: [
            step(
              'node',
              [
                'scripts/ci/run-with-flake-telemetry.mjs',
                '--runner',
                'jest',
                '--root',
                'apps/web',
                '--',
                'pnpm',
                '--filter',
                'web',
                'test',
                `--shard=${shard}/${FULL_WEB_SHARDS.length}`,
              ],
              {
                env: { ...DISABLED_TEST_SELECTION_ENV, ...webTestWorkerEnv() },
                annotationCwd: 'apps/web',
              }
            ),
          ],
        };
      }
      if (mode === 'related') {
        if (
          !Array.isArray(input.files) ||
          input.files.length === 0 ||
          input.files.length > MAX_RELATED_WEB_FILES
        ) {
          fail(`related web-test-shard needs 1..${MAX_RELATED_WEB_FILES} files`);
        }
        const files = input.files.map((file, index) => requireSafePath(file, `files[${index}]`));
        const shard = requirePositiveInt(input.shard ?? 1, 'shard');
        const total = requirePositiveInt(input.shardTotal ?? 1, 'shardTotal');
        if (shard > total) fail('web-test-shard shard out of range');
        const shardArgs = total > 1 ? [`--shard=${shard}/${total}`] : [];
        return {
          steps: [
            step(
              'node',
              [
                'scripts/ci/run-with-flake-telemetry.mjs',
                '--runner',
                'jest',
                '--root',
                'apps/web',
                '--',
                'pnpm',
                '--filter',
                'web',
                'test',
                ...shardArgs,
                '--findRelatedTests',
                ...files.map(file => resolve(options.cwd ?? process.cwd(), file)),
                '--passWithNoTests',
              ],
              {
                env: { ...DISABLED_TEST_SELECTION_ENV, ...webTestWorkerEnv() },
                annotationCwd: 'apps/web',
              }
            ),
          ],
        };
      }
      fail('web-test-shard mode must be full or related');
      break;
    }
    case 'test-scripts-shard': {
      const shard = validateShardInput(input, { total: 4, label: 'test-scripts' });
      return {
        steps: [
          step('pnpm', ['run', 'test:scripts', '--', `--shard=${shard.shard}/4`], {
            env: { NODE_ENV: 'test' },
          }),
        ],
      };
    }
    case 'test-scripts-db': {
      validateInputFields(input, ['suite']);
      const suite = requireString(input.suite, 'suite');
      if (!ACCEPTED_DB_SUITES.has(suite)) fail(`unknown test-scripts-db suite ${suite}`);
      const dbEnv = {
        NODE_ENV: 'test',
        POSTGRES_URL: POSTGRES_BASE_URL,
        POSTGRES_CONNECT_TIMEOUT: '30000',
        UPSTASH_REDIS_REST_URL: 'http://localhost:8079',
        UPSTASH_REDIS_REST_TOKEN: 'example_token',
        JEST_MAX_WORKERS: '2',
      };
      const migrate = step('pnpm', ['drizzle', 'migrate'], {
        env: { ...dbEnv, NODE_ENV: 'development' },
      });
      if (suite === 'container-usage') {
        return {
          steps: [
            migrate,
            step('pnpm', ['--filter', 'container-usage-meter', 'test:postgres'], { env: dbEnv }),
          ],
        };
      }
      if (suite === 'session-ingest-do') {
        return {
          steps: [
            step('pnpm', ['--filter', 'cloudflare-session-ingest', 'run', 'test:integration'], {
              env: dbEnv,
            }),
          ],
        };
      }
      const sessionIngestDoShard = /^session-ingest-do-([12])$/.exec(suite);
      if (sessionIngestDoShard) {
        return {
          steps: [
            step(
              'pnpm',
              [
                '--filter',
                'cloudflare-session-ingest',
                'run',
                'test:integration',
                `--shard=${sessionIngestDoShard[1]}/2`,
              ],
              { env: dbEnv }
            ),
          ],
        };
      }
      if (suite === 'session-ingest-pg') {
        return {
          steps: [
            migrate,
            step('pnpm', ['--filter', 'cloudflare-session-ingest', 'test:postgres'], {
              env: dbEnv,
            }),
          ],
        };
      }
      if (suite === 'worker-utils') {
        return {
          steps: [
            migrate,
            step('pnpm', ['--filter', '@kilocode/worker-utils', 'test:postgres'], { env: dbEnv }),
          ],
        };
      }
      fail(`unknown test-scripts-db suite ${suite}`);
      break;
    }
    case 'uts-postgres': {
      validateInputFields(input, ['suite']);
      const suite = requireString(input.suite, 'suite');
      if (suite === 'migration-gate') {
        return {
          steps: [],
          reason: 'migration gate installs a sudo symlink and requires privileged host paths',
        };
      }
      const identity = /^identity-store-([1-4])$/.exec(suite);
      if (identity) {
        return {
          steps: [
            step(
              'node',
              ['--import', 'tsx', 'scripts/ci-postgres.ts', `identity-store-${identity[1]}`],
              { cwd: 'services/uts' }
            ),
          ],
        };
      }
      if (suite === 'issuance-receipts') {
        return {
          steps: [
            step('node', ['--import', 'tsx', 'scripts/ci-postgres.ts', 'issuance-receipts'], {
              cwd: 'services/uts',
            }),
          ],
        };
      }
      fail(`unknown uts-postgres suite ${suite}`);
      break;
    }
    case 'cloud-agent-row': {
      validateInputFields(input, ['row', 'targetedFiles', 'targetedFromTestOnly']);
      const row = requireString(input.row, 'row');
      if (!isValidCloudAgentRows([row])) fail(`invalid Cloud Agent row ${row}`);
      const targetedFiles = input.targetedFiles ?? [];
      if (!Array.isArray(targetedFiles)) fail('targetedFiles must be an array');
      const files = targetedFiles.map((file, index) => {
        const safe = requireSafePath(file, `targetedFiles[${index}]`);
        if (!CAN_TARGETED_TEST_PATTERNS.some(pattern => pattern.test(safe))) {
          fail(`targetedFiles[${index}] is not a Cloud Agent test file`);
        }
        return safe;
      });
      const targetedFromTestOnly = input.targetedFromTestOnly ?? false;
      requireBoolean(targetedFromTestOnly, 'targetedFromTestOnly');
      const workspaceRoot = resolve(options.cwd ?? process.cwd());
      const runnerTemp = options.runnerTemp ?? tmpdir();
      const env = {
        ROW: row,
        RUNNER_TEMP: runnerTemp,
        GITHUB_WORKSPACE: workspaceRoot,
        POSTGRES_URL: POSTGRES_BASE_URL,
        CLOUD_AGENT_WORKERS_SHARD_COUNT: String(CLOUD_AGENT_WORKERS_SHARD_COUNT),
      };
      if (files.length > 0) env.TARGETED_FILES = JSON.stringify(files);
      if (targetedFromTestOnly) env.TARGETED_FROM_TEST_ONLY = 'true';
      return { steps: [step('bash', ['scripts/ci/run-cloud-agent-parts.sh'], { env })] };
    }
    case 'workspace-packed-bin': {
      validateInputFields(input, ['bin', 'members']);
      if (input.bin !== null && input.bin !== undefined) {
        const bin = requirePositiveInt(input.bin, 'bin');
        if (bin > MAX_BINS) fail(`bin must be <= ${MAX_BINS}`);
      }
      const members = requireMembers(input.members);
      const runnerTemp = options.runnerTemp ?? tmpdir();
      const repoCwd = options.cwd ?? process.cwd();
      const stepsForMember = member => {
        const steps = [];
        const workerEnv = {
          VITEST_MAX_WORKERS: String(envWorkerCap('VITEST_MAX_WORKERS', packedWorkerCap(member))),
          ...DISABLED_TEST_SELECTION_ENV,
        };
        if (member.name === 'auto-routing-benchmark' && member.suite === 'python') {
          const venvDir = join(runnerTemp, 'auto-routing-python-venv');
          steps.push(
            step('python3', ['-m', 'venv', venvDir]),
            step(join(venvDir, 'bin', 'pip'), [
              'install',
              '--quiet',
              '-r',
              'services/auto-routing-benchmark/repo-study/requirements.txt',
            ]),
            step('pnpm', ['--filter', 'auto-routing-benchmark', 'run', 'test:python'], {
              env: { AUTO_ROUTING_PYTHON_VENV: venvDir },
            })
          );
          return steps;
        }
        if (member.name === 'kilo-extension' && member.suite?.startsWith('shard-')) {
          const shard = Number(member.suite.slice('shard-'.length));
          if (!Number.isInteger(shard) || shard < 1 || shard > 2) {
            fail(`workspace ${member.name} has invalid suite ${member.suite}`);
          }
          steps.push(
            step(
              'pnpm',
              ['--filter', 'kilo-extension', 'exec', 'vitest', 'run', `--shard=${shard}/2`],
              { env: workerEnv }
            )
          );
          return steps;
        }
        let argv;
        try {
          argv = commandFor(member);
        } catch (error) {
          fail(error instanceof Error ? error.message : String(error));
        }
        if (!Array.isArray(argv) || argv.length < 2 || argv.some(arg => typeof arg !== 'string')) {
          fail(`workspace ${member.name} produced no argv`);
        }
        if (isJestWorkspace(member, repoCwd)) {
          const cap = envWorkerCap('JEST_MAX_WORKERS', Math.min(2, packedWorkerCap(member)));
          argv = [...argv, `--maxWorkers=${cap}`];
        }
        steps.push(step(argv[0], argv.slice(1), { env: workerEnv }));
        if (member.name === '@kilocode/github-egress') {
          steps.push(
            step('pnpm', ['--filter', '@kilocode/github-egress', 'test:aws-templates'], {
              env: workerEnv,
            })
          );
        }
        if (member.name === 'kilo-mcp') {
          steps.push(step('pnpm', ['--filter', 'kilo-mcp', 'conformance'], { env: workerEnv }));
        }
        if (member.name === 'cloudflare-session-ingest' && member.heartbeatResponsible === true) {
          steps.push(
            step(
              'pnpm',
              [
                '--filter',
                'cloudflare-session-ingest',
                'run',
                'test:integration',
                'test/integration/user-connection-attachment.test.ts',
              ],
              { env: workerEnv }
            )
          );
        }
        return steps;
      };
      const lanes = new Map();
      for (const member of members) {
        const lane = member.lane ?? 0;
        if (!lanes.has(lane)) lanes.set(lane, []);
        lanes.get(lane).push(member);
      }
      const orderedLanes = [...lanes.keys()].sort((a, b) => a - b);
      if (orderedLanes.length === 1) {
        return { steps: members.flatMap(stepsForMember) };
      }
      return {
        steps: orderedLanes.flatMap(lane =>
          lanes
            .get(lane)
            .flatMap(member => stepsForMember(member).map(entry => ({ ...entry, lane })))
        ),
      };
    }
    case 'mobile-typecheck': {
      validateInputFields(input, ['trpcOnly', 'probeBase']);
      const trpcOnly = input.trpcOnly ?? false;
      requireBoolean(trpcOnly, 'trpcOnly');
      const probeBase = trpcOnly ? readProbeBase(input) : null;
      const steps = [
        prewarmedDistBuildStep('trpc'),
        prewarmedDistBuildStep('harnessSdk'),
        step('pnpm', ['--filter', 'kilo-app', 'exec', 'expo', 'customize', 'tsconfig.json']),
        step(
          ...fixedNodeEval(
            "const fs=require('node:fs');const t=fs.readFileSync('apps/mobile/.expo/types/router.d.ts','utf8');if(!t.includes('}/login`'))process.exit(1);"
          )
        ),
        step('pnpm', ['--filter', 'kilo-app', 'run', 'typecheck']),
      ];
      if (trpcOnly) {
        steps.push(
          step('pnpm', ['--filter', 'kilo-app', 'exec', 'expo', 'config', '--type', 'public'])
        );
      }
      return { steps: withTrpcProbe(probeBase, steps) };
    }
    case 'mobile-lint': {
      validateInputFields(input, ['probeBase']);
      const probeBase = readProbeBase(input);
      const steps = [
        prewarmedDistBuildStep('trpc'),
        prewarmedDistBuildStep('harnessSdk'),
        step('node', [
          'scripts/ci/kwf-oxlint-parallel.mjs',
          '--config',
          'apps/mobile/.oxlintrc.json',
          'apps/mobile/src',
          'apps/mobile/modules',
        ]),
      ];
      return { steps: withTrpcProbe(probeBase, steps) };
    }
    case 'mobile-test-shard': {
      validateInputFields(input, ['shard', 'total', 'mode', 'files', 'guardFiles']);
      const mode = input.mode ?? 'full';
      if (mode !== 'full' && mode !== 'related') {
        fail('mobile-test-shard mode must be full or related');
      }
      const shard = requirePositiveInt(input.shard, 'shard');
      const total = requirePositiveInt(input.total, 'total');
      let files = null;
      let guardFiles = null;
      if (mode === 'full') {
        if (input.files !== undefined) fail('full mobile-test-shard must not carry files');
        if (input.guardFiles !== undefined) {
          fail('full mobile-test-shard must not carry guardFiles');
        }
        if (total !== 24) fail('mobile-test total must be 24');
        if (shard > total) fail('mobile-test shard out of range');
      } else {
        if (total !== MOBILE_RELATED_SHARD_COUNT) {
          fail(`related mobile-test-shard total must be ${MOBILE_RELATED_SHARD_COUNT}`);
        }
        if (shard > total) fail('related mobile-test-shard shard out of range');
        if (
          !Array.isArray(input.files) ||
          input.files.length === 0 ||
          input.files.length > MOBILE_RELATED_MAX_FILES
        ) {
          fail(`related mobile-test-shard needs 1..${MOBILE_RELATED_MAX_FILES} files`);
        }
        files = input.files.map((file, index) => {
          if (!isSafeMobileRelatedPathChars(file)) {
            fail(`files[${index}] must be a safe relative path`);
          }
          if (!MOBILE_RELATED_SOURCE_FILE_RE.test(file)) {
            fail('related mobile-test-shard files must be under apps/mobile/src/');
          }
          return file;
        });
        const workDir = options.cwd ?? process.cwd();
        if (input.guardFiles !== undefined) {
          if (
            !Array.isArray(input.guardFiles) ||
            input.guardFiles.length > MOBILE_RELATED_MAX_GUARD_FILES
          ) {
            fail(
              `related mobile-test-shard guardFiles must hold 0..${MOBILE_RELATED_MAX_GUARD_FILES} files`
            );
          }
          guardFiles = input.guardFiles.map((file, index) => {
            if (!isSafeMobileRelatedPathChars(file)) {
              fail(`guardFiles[${index}] must be a safe relative path`);
            }
            if (!MOBILE_RELATED_GUARD_FILE_RE.test(file)) {
              fail('related mobile-test-shard guardFiles must be mobile test files');
            }
            return file;
          });
          if (!isMobileRelatedGuardFileList(guardFiles, MOBILE_RELATED_MAX_GUARD_FILES)) {
            fail('related mobile-test-shard guardFiles are invalid');
          }
        } else {
          const mobileRoot = resolve(workDir, 'apps', 'mobile');
          let discovered;
          try {
            if (!statSync(mobileRoot).isDirectory()) {
              throw new Error(`${mobileRoot} is not a directory`);
            }
            discovered = discoverMobileFsReadingTestPaths(mobileRoot);
          } catch (error) {
            fail(
              `related mobile-test-shard guard discovery failed: ${
                error instanceof Error ? error.message : String(error)
              }`
            );
          }
          guardFiles = discovered.map(path => `apps/mobile/${path}`);
          if (!isMobileRelatedGuardFileList(guardFiles, MOBILE_RELATED_MAX_GUARD_FILES)) {
            fail('related mobile-test-shard discovered guard files are invalid');
          }
        }
      }
      const vitestEnv = { VITEST_MAX_WORKERS: process.env.VITEST_MAX_WORKERS || '4' };
      const steps = [prewarmedDistBuildStep('harnessSdk', { env: vitestEnv })];
      if (shard === 1) {
        steps.push(step('pnpm', ['--filter', 'kilo-app', 'run', 'assert:all'], { env: vitestEnv }));
      }
      const workDir = options.cwd ?? process.cwd();
      const relatedPaths =
        mode === 'related'
          ? [...new Set([...files, ...guardFiles])].map(file => resolve(workDir, file))
          : [];
      const testArgs =
        mode === 'related'
          ? [
              'pnpm',
              '--filter',
              'kilo-app',
              'exec',
              'vitest',
              'related',
              ...relatedPaths,
              '--passWithNoTests',
              `--shard=${shard}/${total}`,
            ]
          : ['pnpm', '--filter', 'kilo-app', 'run', 'test:vitest', `--shard=${shard}/24`];
      steps.push(
        step(
          'node',
          [
            'scripts/ci/run-with-flake-telemetry.mjs',
            '--runner',
            'vitest',
            '--root',
            'apps/mobile',
            '--',
            ...testArgs,
          ],
          {
            env: { ...vitestEnv, ...DISABLED_TEST_SELECTION_ENV },
            annotationCwd: 'apps/mobile',
          }
        )
      );
      return { steps };
    }
    case 'mobile-i18n-leftover':
      validateInputFields(input, []);
      return {
        steps: [
          step('pnpm', ['--filter', 'kilo-app', 'run', 'check:i18n']),
          step('pnpm', ['--filter', 'kilo-app', 'run', 'check:classes']),
          step('node', ['--test', 'tools/nativewind/check-classes.test.mjs']),
          step('node', ['--test', 'tools/i18n/check-catalogs.test.mjs']),
          step('node', ['--test', 'tools/i18n/check-plurals.test.mjs']),
          step('node', ['--test', 'tools/lib/source-files.test.mjs']),
        ],
      };
    case 'mobile-i18n-catalogs':
      validateInputFields(input, []);
      return {
        steps: [
          step('node', ['tools/i18n/check-catalogs.mjs']),
          step('node', ['--test', 'tools/i18n/check-catalogs.test.mjs']),
          step('node', ['--test', 'tools/i18n/check-plurals.test.mjs']),
        ],
      };
    case 'mobile-check-unused': {
      validateInputFields(input, ['probeBase']);
      const probeBase = readProbeBase(input);
      const steps = [
        prewarmedDistBuildStep('harnessSdk'),
        step('pnpm', ['--filter', 'kilo-app', 'run', 'check:unused']),
      ];
      return { steps: withTrpcProbe(probeBase, steps) };
    }
    case 'extension-verify':
      validateInputFields(input, []);
      return {
        steps: [step('pnpm', ['--filter', 'kilo-extension', 'verify'])],
      };
    case 'extension-build-firefox':
      validateInputFields(input, []);
      return {
        steps: [step('pnpm', ['--filter', 'kilo-extension', 'build:firefox'])],
      };
    case 'extension-e2e-shard': {
      validateShardInput(input, { total: 4, label: 'extension-e2e' });
      return { steps: [] };
    }
    case 'catalog-pr': {
      validateInputFields(input, ['catalog', 'tooling']);
      const catalog = requireBoolean(input.catalog, 'catalog');
      const tooling = requireBoolean(input.tooling, 'tooling');
      if (!catalog && !tooling) fail('catalog-pr requires catalog or tooling work');
      const steps = [];
      if (catalog) {
        steps.push(
          step('node', ['--test', 'scripts/kilo-mcp-catalog.test.mjs'], {
            env: { CATALOG_TOOLING: String(tooling) },
          })
        );
      }
      if (tooling) {
        steps.push(step('python3', ['scripts/catalog-pr-publish_test.py']));
        steps.push(step('node', ['--test', 'scripts/kilo-mcp-catalog-runtime.test.mjs']));
      }
      if (catalog) {
        steps.push(step('cp', ['apps/web/.env.test', 'apps/web/.env']));
        steps.push(
          step('pnpm', [
            '--filter',
            'web',
            'script',
            'src/scripts/mcp-catalog/dump.ts',
            '--',
            '--require-committed-summaries',
          ])
        );
        steps.push(step('pnpm', ['--filter', 'web', 'script', 'src/scripts/mcp-catalog/skill.ts']));
        steps.push(
          step('git', [
            'diff',
            '--exit-code',
            '--',
            'services/kilo-mcp/catalog.json',
            '.kilo/skills/kilo-mcp/SKILL.md',
          ])
        );
      }
      return { steps };
    }
    case 'catalog-main': {
      validateInputFields(input, ['catalog', 'tooling']);
      requireBoolean(input.catalog, 'catalog');
      requireBoolean(input.tooling, 'tooling');
      return { steps: [] };
    }
    case 'browser-acl':
      validateInputFields(input, []);
      return {
        steps: [step('bash', ['services/sts/sql/browser-acl/check-browser-acl.sh'])],
      };
    case 'vercel-firewall-rules':
      validateInputFields(input, []);
      return { steps: [] };
    case 'harness-sdk':
      validateInputFields(input, []);
      return { steps: [step('pnpm', ['--filter', '@kilocode/harness-sdk', 'check:ci'])] };
    case 'mobile-diagram-host':
      validateInputFields(input, []);
      return { steps: [] };
    case 'session-sync-postgres': {
      validateInputFields(input, ['sessionSync', 'autoRoutingPostgres']);
      const sessionSync = requireBoolean(input.sessionSync, 'sessionSync');
      const autoRoutingPostgres = requireBoolean(input.autoRoutingPostgres, 'autoRoutingPostgres');
      if (!sessionSync && !autoRoutingPostgres) {
        fail('session-sync-postgres requires sessionSync or autoRoutingPostgres');
      }
      const steps = [];
      const baseEnv = { POSTGRES_URL: POSTGRES_BASE_URL };
      const labelEnv = { POSTGRES_URL: POSTGRES_LABEL_URL };
      if (sessionSync) {
        steps.push(
          step('node', ['scripts/ci/prepare-postgres-test-db.mjs', 'reset', 'postgres'], {
            env: baseEnv,
          })
        );
        steps.push(
          step('pnpm', ['drizzle', 'migrate'], {
            env: { ...baseEnv, NODE_ENV: 'development' },
          })
        );
        if (autoRoutingPostgres) {
          steps.push(
            step(
              'node',
              [
                'scripts/ci/prepare-postgres-test-db.mjs',
                'clone',
                'postgres',
                'manual_request_labels_test',
              ],
              { env: baseEnv }
            )
          );
        }
        steps.push(
          step('pnpm', ['--filter', 'cloudflare-session-sync', 'test:postgres'], {
            env: baseEnv,
          })
        );
      }
      if (autoRoutingPostgres) {
        if (!sessionSync) {
          steps.push(
            step(
              'node',
              ['scripts/ci/prepare-postgres-test-db.mjs', 'reset', 'manual_request_labels_test'],
              { env: baseEnv }
            )
          );
          steps.push(
            step('pnpm', ['drizzle', 'migrate'], {
              env: { ...labelEnv, NODE_ENV: 'development' },
            })
          );
        }
        steps.push(step('pnpm', ['--filter', 'auto-routing', 'test:postgres'], { env: labelEnv }));
      }
      return { steps };
    }
    case 'mobile-ssh-rust':
      validateInputFields(input, []);
      return {
        steps: [
          step('cargo', ['fmt', '--check']),
          step('cargo', ['clippy', '--all-targets', '--', '-D', 'warnings']),
          step('cargo', ['test']),
        ],
      };
    case 'mobile-ssh-rust-integration':
      validateInputFields(input, []);
      return { steps: [] };
    case 'sts-db-lease-postgres':
      validateInputFields(input, []);
      return { steps: [] };
    case 'webhook-execution-callbacks':
      validateInputFields(input, []);
      return {
        steps: [
          step(
            'timeout',
            [
              '--signal=TERM',
              '--kill-after=15s',
              '300s',
              './node_modules/.bin/vitest',
              'run',
              '--config',
              'vitest.workers.config.ts',
              'test/integration/execution-callback-settlement.test.ts',
            ],
            {
              cwd: 'services/webhook-agent-ingest',
              env: { WRANGLER_SEND_METRICS: 'false' },
            }
          ),
        ],
      };
    case 'web-build':
      validateInputFields(input, []);
      return {
        steps: [
          step(
            'pnpm',
            ['--filter', 'web', 'script', 'src/scripts/check-admin-allowed-networks.ts'],
            {
              env: {
                NODE_ENV: 'production',
                VERCEL: '1',
                VERCEL_ENV: 'production',
                ADMIN_ALLOWED_NETWORKS: '10.0.0.0/8',
              },
            }
          ),
          step(
            ...fixedNodeEval(
              "const fs=require('node:fs');const p='apps/web/public/kilo-anim.mp4';const st=fs.statSync(p);if(st.size<1024){const m=fs.readFileSync(p,'utf8').match(/^version https:\\/\\/git-lfs\\.github\\.com\\/spec\\/v1\\noid sha256:[0-9a-f]{64}\\nsize (\\d+)\\s*$/);if(!m||Number(m[1])<1024)throw new Error(p+' is not a valid Git LFS pointer');}"
            )
          ),
        ],
      };
    case 'dependency-cycle-check':
      validateInputFields(input, []);
      return { steps: [step('node', ['scripts/check-web-dependency-cycles.mjs'])] };
    case 'build-ai-gateway': {
      validateInputFields(input, []);
      const baseEnv = {
        CI_SKIP_NEXT_TYPECHECK: '1',
        CI_SKIP_SENTRY: '1',
      };
      return {
        steps: [
          step('cp', ['../web/.env', '.env'], { cwd: 'apps/ai-gateway' }),
          step('cp', ['../web/.env.test', '.env.production.local'], { cwd: 'apps/ai-gateway' }),
          step('pnpm', ['--filter', 'ai-gateway', 'run', 'test:vercel-config'], {
            env: baseEnv,
          }),
          step('pnpm', ['--filter', 'ai-gateway', 'run', 'build'], {
            env: {
              ...baseEnv,
              NODE_ENV: 'production',
              VERCEL_ENV: 'production',
              NEXTAUTH_URL: 'https://ci-build.invalid',
              POSTGRES_URL: 'postgres://unused:unused@localhost:5432/unused',
              UPSTASH_REDIS_REST_URL: 'https://redis.test.invalid',
              UPSTASH_REDIS_REST_TOKEN: 'dummy-test-redis-token',
              SENTRY_AUTH_TOKEN: '',
            },
          }),
        ],
      };
    }
    case 'build-ai-gateway-secure-proxy':
      validateInputFields(input, []);
      return {
        steps: [
          step('pnpm', ['--filter', 'ai-gateway-secure-proxy', 'run', 'test:next-config'], {
            env: { CI_SKIP_NEXT_TYPECHECK: '1' },
          }),
          step('pnpm', ['--filter', 'ai-gateway-secure-proxy', 'run', 'build'], {
            env: { CI_SKIP_NEXT_TYPECHECK: '1', NODE_ENV: 'production' },
          }),
        ],
      };
    case 'drizzle-check':
      validateInputFields(input, []);
      return {
        steps: [
          step('pnpm', ['drizzle', 'check'], {
            env: { POSTGRES_URL: 'postgresql://unused:unused@localhost:5432/unused' },
          }),
        ],
      };
    default:
      fail(`unknown task kind ${kind}`);
  }
}

export const TASK_INPUT_KINDS = Object.freeze([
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
  'catalog-pr',
  'catalog-main',
  'browser-acl',
  'vercel-firewall-rules',
  'harness-sdk',
  'mobile-diagram-host',
  'session-sync-postgres',
  'mobile-ssh-rust',
  'mobile-ssh-rust-integration',
  'sts-db-lease-postgres',
  'webhook-execution-callbacks',
  'web-build',
  'dependency-cycle-check',
  'build-ai-gateway',
  'build-ai-gateway-secure-proxy',
  'drizzle-check',
]);

const TASK_KINDS = new Set(TASK_INPUT_KINDS);

export function resolveTaskCommand(task, options = {}) {
  requireObject(task, 'task');
  if (task.version !== undefined && task.version !== 1) fail('version must be 1');
  const taskKey = requireTaskKey(task.taskKey ?? task.key, 'taskKey');
  const suite = requireString(task.suite, 'suite');
  if (!SUITE_NAMES.has(suite)) fail(`unknown suite ${suite}`);
  const profile = requireString(task.profile, 'profile');
  if (!PROFILES.has(profile)) fail(`unknown profile ${profile}`);
  const input = requireObject(task.input, 'input');
  const kind = requireString(input.kind, 'input.kind');
  if (!TASK_KINDS.has(kind)) fail(`unknown task kind ${kind}`);
  const profileReason =
    profile === 'isolated' || profile === 'hosted'
      ? `profile ${profile} requires a capability unavailable to the native shadow sandbox`
      : null;
  if (profileReason) {
    return {
      taskKey,
      suite,
      profile,
      kind,
      supported: false,
      unsupportedReason: profileReason,
      steps: [],
    };
  }
  const built = buildCommands(kind, input, options);
  const unsupportedReason = built.reason ?? KIND_REASONS[kind] ?? null;
  const steps = NO_INSTALL_KINDS.has(kind)
    ? built.steps
    : [installStepFor(kind, input, options), ...built.steps];
  return {
    taskKey,
    suite,
    profile,
    kind,
    supported: unsupportedReason === null,
    unsupportedReason,
    steps,
  };
}

const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g');

function stripAnsi(text) {
  return text.replace(ANSI_RE, '');
}

function normalizeAnnotationPath(path, stepCwd, repoRoot) {
  const candidate = path
    .trim()
    .replace(/^file:\/\//, '')
    .replace(/\\/g, '/');
  if (!candidate || candidate.includes('\0')) return null;
  const root = posix.resolve(repoRoot.replace(/\\/g, '/'));
  const cwd = posix.resolve(stepCwd.replace(/\\/g, '/'));
  const absolutePath = posix.isAbsolute(candidate)
    ? posix.resolve(candidate)
    : posix.resolve(cwd, candidate);
  if (absolutePath !== root && !absolutePath.startsWith(`${root}/`)) return null;
  const relativePath = posix.relative(root, absolutePath);
  if (!relativePath || relativePath.startsWith('..') || relativePath.startsWith('/')) return null;
  if (!/^[A-Za-z0-9._@()[\] /-]+$/.test(relativePath)) return null;
  return relativePath;
}

export function parseFailureAnnotations(output, cwd = process.cwd(), repoRoot = cwd) {
  const annotations = [];
  const seen = new Set();
  const add = (rawPath, line, column, level, message) => {
    if (annotations.length >= MAX_ANNOTATIONS) return;
    const path = normalizeAnnotationPath(rawPath, cwd, repoRoot);
    if (!path) return;
    const lineNumber = Number.isInteger(line) && line > 0 ? line : 1;
    const columnNumber = Number.isInteger(column) && column > 0 ? column : 1;
    const text = stripAnsi(String(message)).trim().slice(0, 512);
    if (!text) return;
    const key = `${path}:${lineNumber}:${columnNumber}:${level}:${text}`;
    if (seen.has(key)) return;
    seen.add(key);
    annotations.push({
      path,
      line: lineNumber,
      column: columnNumber,
      level: level === 'warning' ? 'warning' : 'error',
      message: text,
    });
  };
  let oxlintDiagnostic = null;
  for (const raw of stripAnsi(output).split(/\r?\n/)) {
    const line = raw.trimEnd();
    let match = /^(.+?)\((\d+),(\d+)\):\s*(error|warning)\s+(.+)$/.exec(line);
    if (match) {
      add(match[1], Number(match[2]), Number(match[3]), match[4], match[5]);
      continue;
    }
    match = /^([A-Za-z0-9_.@()[\]/-]+):(\d+):(\d+):\s*(?:(error|warning):?\s*)?(.+)$/i.exec(line);
    if (match) {
      add(match[1], Number(match[2]), Number(match[3]), match[4] ?? 'error', match[5]);
      continue;
    }
    match = /^\s*(×|✗|✖)\s+(.+)$/.exec(line);
    if (match) {
      const target = /([A-Za-z0-9_.@()[\]/-]+\.(?:ts|tsx|js|jsx|mjs|cjs)):(\d+):(\d+)/.exec(line);
      if (target) {
        add(target[1], Number(target[2]), Number(target[3]), 'error', match[2]);
        continue;
      }
    }
    match = /^\s*([x×!⚠])\s+(\S.*)$/.exec(line);
    if (match) {
      oxlintDiagnostic = {
        level: match[1] === '!' || match[1] === '⚠' ? 'warning' : 'error',
        message: match[2],
      };
      continue;
    }
    if (oxlintDiagnostic) {
      const location = /^\s*(?:,-|╭─)\[(.+):(\d+):(\d+)\]$/.exec(line);
      if (location) {
        add(
          location[1],
          Number(location[2]),
          Number(location[3]),
          oxlintDiagnostic.level,
          oxlintDiagnostic.message
        );
        oxlintDiagnostic = null;
        continue;
      }
      if (line.trim() === '') oxlintDiagnostic = null;
    }
    if (/^\s+at\s+/.test(line)) {
      const trimmed = line.trim();
      const location = /:(\d+):(\d+)\)?$/.exec(trimmed);
      if (location) {
        let framePath = trimmed.slice(0, location.index).replace(/^at\s+(?:async\s+)?/, '');
        const openParen = framePath.indexOf(' (');
        if (openParen !== -1) framePath = framePath.slice(openParen + 2);
        else if (framePath.startsWith('(')) framePath = framePath.slice(1);
        add(framePath, Number(location[1]), Number(location[2]), 'error', 'test failure');
      }
      continue;
    }
    match = /^\s*FAIL\s+(.+?)\s*$/.exec(line);
    if (match) {
      const path = match[1].split(/\s+/)[0];
      add(path, 1, 1, 'error', 'test suite failed');
      continue;
    }
  }
  return annotations.slice(0, MAX_ANNOTATIONS);
}

function summarize(status, exitCode, annotations, unsupportedReason, errorMessage, timeoutSeconds) {
  if (status === 'unsupported') return unsupportedReason ?? 'task capability is unsupported';
  if (status === 'success') return 'passed';
  if (status === 'timed_out') {
    return `task timed out${timeoutSeconds === undefined ? '' : ` after ${timeoutSeconds}s`}`;
  }
  if (status === 'error') return errorMessage ?? 'task execution error';
  const first = annotations[0];
  if (first) return `${first.path}:${first.line}:${first.message}`.slice(0, 512);
  return `task failed with exit code ${exitCode ?? 1}`;
}

function truncateUtf8(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return text.slice(0, low);
}

function truncateUtf8Tail(text, maxBytes) {
  if (maxBytes <= 0) return '';
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return text;
  let start = buffer.length - maxBytes;
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start += 1;
  return buffer.subarray(start).toString('utf8');
}

function serializeResult(result) {
  return `${JSON.stringify(result)}\n`;
}

function boundResult(result) {
  const bounded = {
    ...result,
    annotations: result.annotations.slice(0, MAX_ANNOTATIONS).map(annotation => ({
      ...annotation,
      path: annotation.path.slice(0, 200),
      message: annotation.message.slice(0, 512),
    })),
    summary: result.summary.slice(0, 2048),
    outputTail: truncateUtf8Tail(result.outputTail ?? '', 8192),
  };
  while (Buffer.byteLength(serializeResult(bounded), 'utf8') > MAX_RESULT_BYTES) {
    if (bounded.annotations.length > 0) {
      bounded.annotations.pop();
      continue;
    }
    if (bounded.outputTail) {
      bounded.outputTail = truncateUtf8Tail(
        bounded.outputTail,
        Math.max(0, Math.floor(Buffer.byteLength(bounded.outputTail, 'utf8') / 2) - 16)
      );
      continue;
    }
    if (bounded.summary.length > 0) {
      bounded.summary = bounded.summary.slice(0, -1);
      continue;
    }
    delete bounded.outputTail;
    bounded.annotations = [];
    break;
  }
  if (Buffer.byteLength(serializeResult(bounded), 'utf8') > MAX_RESULT_BYTES) {
    return {
      version: 1,
      taskKey: result.taskKey,
      status: result.status,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      summary: 'result truncated',
      annotations: [],
    };
  }
  return bounded;
}

function validateEnvelope(task) {
  requireObject(task, 'task');
  const allowed = new Set(['version', 'taskKey', 'suite', 'profile', 'input', 'timeoutSeconds']);
  for (const key of Object.keys(task)) {
    if (!allowed.has(key)) fail(`unexpected task field ${key}`);
  }
  if (task.version !== 1) fail('version must be 1');
  requireTaskKey(task.taskKey, 'taskKey');
  requireString(task.suite, 'suite');
  requireString(task.profile, 'profile');
  requireObject(task.input, 'input');
  if (task.timeoutSeconds !== undefined) {
    if (
      !Number.isInteger(task.timeoutSeconds) ||
      task.timeoutSeconds < 1 ||
      task.timeoutSeconds > 3600
    ) {
      fail('timeoutSeconds must be an integer between 1 and 3600');
    }
  }
  return task;
}

function createSharedSignalController() {
  const active = new Set();
  const handlers = [];
  let signaled = false;
  let escalationTimer = null;
  let aborted = false;
  let abortGraceTimer = null;
  const killAll = signal => {
    for (const entry of [...active]) {
      try {
        entry.kill(signal);
      } catch {
        // The group may already be gone.
      }
    }
  };
  return {
    isAborted() {
      return aborted;
    },
    add(entry) {
      active.add(entry);
    },
    remove(entry) {
      active.delete(entry);
    },
    abortSiblings() {
      if (aborted) return;
      aborted = true;
      killAll('SIGTERM');
      abortGraceTimer = setTimeout(() => {
        abortGraceTimer = null;
        killAll('SIGKILL');
      }, SIGNAL_GRACE_MS);
      abortGraceTimer.unref?.();
    },
    install() {
      for (const [signal, exitCode] of [
        ['SIGTERM', 143],
        ['SIGINT', 130],
        ['SIGHUP', 129],
      ]) {
        const handler = () => {
          externalTerminationSignal = signal;
          if (!signaled) {
            signaled = true;
            killAll(signal);
            escalationTimer = setTimeout(() => {
              escalationTimer = null;
              killAll('SIGKILL');
              process.exit(exitCode);
            }, SIGNAL_GRACE_MS);
            return;
          }
          if (escalationTimer !== null) {
            clearTimeout(escalationTimer);
            escalationTimer = null;
          }
          killAll('SIGKILL');
          process.exit(exitCode);
        };
        handlers.push([signal, handler]);
        process.on(signal, handler);
      }
    },
    cleanup() {
      for (const [signal, handler] of handlers) {
        process.removeListener(signal, handler);
      }
      handlers.length = 0;
      if (abortGraceTimer !== null) {
        clearTimeout(abortGraceTimer);
        abortGraceTimer = null;
      }
    },
  };
}

// A detached child leads its own session. Some package managers (for example
// pnpm lifecycle runners) start each script in a new process group while
// staying in that session, so killing only the child's process group leaves
// those scripts behind. Walk /proc to signal every process in the session.
export function sessionMemberPids(sessionId, procRoot = '/proc', { excludePgrp = null } = {}) {
  if (process.platform !== 'linux') return [];
  let entries;
  try {
    entries = readdirSync(procRoot);
  } catch {
    return [];
  }
  const pids = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue;
    try {
      const stat = readFileSync(join(procRoot, entry, 'stat'), 'utf8');
      const close = stat.lastIndexOf(')');
      if (close === -1) continue;
      const fields = stat
        .slice(close + 2)
        .trim()
        .split(/\s+/);
      const pgrp = Number(fields[2]);
      const session = Number(fields[3]);
      if (session === sessionId && (excludePgrp === null || pgrp !== excludePgrp)) {
        pids.push(pid);
      }
    } catch {
      // The process may exit between listing and reading its stat entry.
    }
  }
  return pids;
}

function runStep(
  command,
  args,
  { cwd, env, streamOut, streamErr, timeoutMs, timeoutGraceMs, sharedSignals = null }
) {
  return new Promise(resolvePromise => {
    let settled = false;
    let child;
    let termTimer = null;
    let killTimer = null;
    let forceTimer = null;
    let exitTimer = null;
    let timedOut = false;
    let groupKillSent = false;
    let exitResult = null;
    let decodersEnded = false;
    let signaled = false;
    let signalEscalationTimer = null;
    let cleanupSignals = () => {};
    const finish = outcome => {
      if (settled) return;
      settled = true;
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      clearTimeout(forceTimer);
      clearTimeout(exitTimer);
      cleanupSignals();
      resolvePromise(outcome);
    };
    if (timeoutMs !== undefined && timeoutMs <= 0) {
      finish({ code: 124, signal: null, error: null, timedOut: true, output: '' });
      return;
    }
    try {
      child = spawn(command, args, {
        cwd,
        env: { ...process.env, ...env },
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      finish({
        code: 1,
        signal: null,
        error: error instanceof Error ? error.message : String(error),
        timedOut: false,
        output: '',
      });
      return;
    }
    const chunks = [];
    const pausedStreams = new Set();
    let captured = 0;
    let overflowTail = '';
    let overflowed = false;
    const decoders = {
      stdout: new StringDecoder('utf8'),
      stderr: new StringDecoder('utf8'),
    };
    const collect = text => {
      if (!text) return;
      const remaining = MAX_CAPTURE_BYTES - captured;
      if (remaining > 0) {
        const bytes = Buffer.byteLength(text, 'utf8');
        if (bytes <= remaining) {
          chunks.push(text);
          captured += bytes;
          return;
        }
        const piece = truncateUtf8(text, remaining);
        if (piece) {
          chunks.push(piece);
          captured += Buffer.byteLength(piece, 'utf8');
        }
        const rest = text.slice(piece.length);
        if (rest) {
          overflowed = true;
          overflowTail = truncateUtf8Tail(`${overflowTail}${rest}`, 8192);
        }
        return;
      }
      overflowed = true;
      overflowTail = truncateUtf8Tail(`${overflowTail}${text}`, 8192);
    };
    const forward = (source, chunk, target) => {
      if (!target) return;
      let written = true;
      try {
        written = target.write(chunk);
      } catch {
        return;
      }
      if (written === false) {
        pausedStreams.add(source);
        if (exitTimer) {
          clearTimeout(exitTimer);
          exitTimer = null;
        }
        source.pause();
        target.once('drain', () => {
          pausedStreams.delete(source);
          source.resume();
          if (exitResult && pausedStreams.size === 0) armExitTimer();
        });
      }
    };
    child.stdout.on('data', chunk => {
      collect(decoders.stdout.write(chunk));
      forward(child.stdout, chunk, streamOut);
    });
    child.stderr.on('data', chunk => {
      collect(decoders.stderr.write(chunk));
      forward(child.stderr, chunk, streamErr);
    });
    const destroyStreams = () => {
      if (child?.stdout && !child.stdout.destroyed) child.stdout.destroy();
      if (child?.stderr && !child.stderr.destroyed) child.stderr.destroy();
    };
    const finalizeOutput = () => {
      if (!decodersEnded) {
        decodersEnded = true;
        collect(decoders.stdout.end());
        collect(decoders.stderr.end());
      }
      const tail = overflowed && overflowTail ? `\n${overflowTail}` : '';
      return `${chunks.join('')}${tail}`;
    };
    const killTree = signal => {
      if (!child?.pid) return;
      let groupSignaled = false;
      if (process.platform !== 'win32') {
        try {
          process.kill(-child.pid, signal);
          groupSignaled = true;
        } catch {
          // Fall back to the direct child below; session members may remain.
        }
      }
      let childSignaled = groupSignaled;
      const extraPids = sessionMemberPids(child.pid, '/proc', {
        excludePgrp: groupSignaled ? child.pid : null,
      });
      for (const pid of extraPids) {
        try {
          process.kill(pid, signal);
          if (pid === child.pid) childSignaled = true;
        } catch {
          // The process may already be gone.
        }
      }
      if (!childSignaled) {
        try {
          child.kill(signal);
        } catch {
          // The child may already be gone.
        }
      }
    };
    const settleExit = (fallbackCode = null) => {
      const code = exitResult?.code ?? fallbackCode;
      const signal = exitResult?.signal ?? null;
      finish({
        code: code ?? 1,
        signal,
        error: null,
        timedOut,
        output: finalizeOutput(),
      });
    };
    const armExitTimer = () => {
      if (settled || exitTimer || !exitResult || pausedStreams.size > 0) return;
      exitTimer = setTimeout(() => {
        exitTimer = null;
        if (settled) return;
        if (pausedStreams.size > 0) return;
        clearTimeout(killTimer);
        killTimer = null;
        groupKillSent = true;
        killTree('SIGKILL');
        destroyStreams();
        if (timedOut || externalTerminationSignal !== null) {
          finish({
            code: timedOut ? 124 : 1,
            signal: 'SIGKILL',
            error: null,
            timedOut,
            output: finalizeOutput(),
          });
          return;
        }
        settleExit();
      }, EXIT_CLOSE_GRACE_MS);
    };
    const signalHandlers = [];
    let sharedEntry = null;
    if (sharedSignals) {
      sharedEntry = { kill: signal => killTree(signal) };
      sharedSignals.add(sharedEntry);
    } else {
      for (const [signal, exitCode] of [
        ['SIGTERM', 143],
        ['SIGINT', 130],
        ['SIGHUP', 129],
      ]) {
        const handler = () => {
          externalTerminationSignal = signal;
          if (!signaled) {
            signaled = true;
            killTree(signal);
            signalEscalationTimer = setTimeout(() => {
              signalEscalationTimer = null;
              killTree('SIGKILL');
              process.exit(exitCode);
            }, SIGNAL_GRACE_MS);
            return;
          }
          if (signalEscalationTimer !== null) {
            clearTimeout(signalEscalationTimer);
            signalEscalationTimer = null;
          }
          killTree('SIGKILL');
          process.exit(exitCode);
        };
        process.on(signal, handler);
        signalHandlers.push([signal, handler]);
      }
    }
    cleanupSignals = () => {
      for (const [signal, handler] of signalHandlers) {
        process.removeListener(signal, handler);
      }
      if (sharedEntry) sharedSignals.remove(sharedEntry);
    };
    const graceMs =
      Number.isFinite(timeoutGraceMs) && timeoutGraceMs >= 0 ? timeoutGraceMs : TIMEOUT_GRACE_MS;
    if (timeoutMs !== undefined) {
      termTimer = setTimeout(() => {
        termTimer = null;
        timedOut = true;
        killTree('SIGTERM');
        killTimer = setTimeout(() => {
          killTimer = null;
          groupKillSent = true;
          killTree('SIGKILL');
          destroyStreams();
          forceTimer = setTimeout(() => {
            forceTimer = null;
            finish({
              code: 124,
              signal: 'SIGKILL',
              error: null,
              timedOut: true,
              output: finalizeOutput(),
            });
          }, FORCE_SETTLE_MS);
        }, graceMs);
      }, timeoutMs);
    }
    child.on('error', error => {
      if (settled) return;
      finish({
        code: 1,
        signal: null,
        error: error.message,
        timedOut,
        output: finalizeOutput(),
      });
    });
    child.on('exit', (code, signal) => {
      if (settled) return;
      exitResult = { code, signal };
      if (pausedStreams.size === 0) armExitTimer();
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      exitResult = {
        code: code ?? exitResult?.code ?? 1,
        signal: signal ?? exitResult?.signal ?? null,
      };
      const siblingAborted = sharedSignals?.isAborted?.() === true;
      if (timedOut || externalTerminationSignal !== null || siblingAborted) {
        if (!groupKillSent) {
          groupKillSent = true;
          clearTimeout(killTimer);
          killTimer = null;
          killTree('SIGKILL');
        }
        finish({
          code: timedOut ? 124 : 1,
          signal: 'SIGKILL',
          error: null,
          timedOut,
          output: finalizeOutput(),
        });
        return;
      }
      settleExit();
    });
  });
}

export async function executeTask(
  rawTask,
  {
    cwd = process.cwd(),
    stream = true,
    timeoutGraceMs = TIMEOUT_GRACE_MS,
    streamOut = process.stdout,
    streamErr = process.stderr,
    policyRoot = POLICY_ROOT,
  } = {}
) {
  const task = validateEnvelope(rawTask);
  const started = Date.now();
  const deadline = task.timeoutSeconds === undefined ? null : started + task.timeoutSeconds * 1000;
  let resolved;
  try {
    resolved = resolveTaskCommand(task, { cwd, runnerTemp: tmpdir() });
  } catch (error) {
    return boundResult({
      version: 1,
      taskKey: task.taskKey,
      status: 'error',
      exitCode: 1,
      durationMs: Date.now() - started,
      summary: error instanceof Error ? error.message : String(error),
      annotations: [],
      outputTail: '',
    });
  }
  if (!resolved.supported) {
    return boundResult({
      version: 1,
      taskKey: task.taskKey,
      status: 'unsupported',
      exitCode: null,
      durationMs: Date.now() - started,
      summary: resolved.unsupportedReason ?? 'unsupported task capability',
      annotations: [],
      outputTail: '',
    });
  }
  let combined = '';
  let failureOutput = '';
  let failureCwd = cwd;
  let status = 'success';
  let exitCode = 0;
  let errorMessage = null;
  const workDir = resolve(cwd);
  const binDir = resolve(workDir, 'node_modules', '.bin');
  const inheritedPath = process.env.PATH ?? '';
  const baseEnv = {
    PATH: inheritedPath ? `${binDir}:${inheritedPath}` : binDir,
    CI: 'true',
    COREPACK_ENABLE_STRICT: process.env.COREPACK_ENABLE_STRICT ?? '0',
    JEST_MAX_WORKERS: process.env.JEST_MAX_WORKERS ?? '4',
  };
  const appendOutput = text => {
    combined += text;
    if (Buffer.byteLength(combined, 'utf8') > MAX_CAPTURE_BYTES) {
      combined = truncateUtf8Tail(combined, MAX_CAPTURE_BYTES);
    }
  };
  const runStepWithFallback = async (current, stepCwd, remaining, sharedSignals = null) => {
    const stepEnv = { ...baseEnv, ...(current.env ?? {}) };
    let outcome = await runStep(current.command, current.args, {
      cwd: stepCwd,
      env: stepEnv,
      streamOut: stream ? streamOut : null,
      streamErr: stream ? streamErr : null,
      timeoutMs: remaining,
      timeoutGraceMs,
      sharedSignals,
    });
    let output = outcome.output;
    if (
      current.fallback &&
      externalTerminationSignal === null &&
      outcome.signal === null &&
      !outcome.timedOut &&
      !outcome.error &&
      outcome.code !== 0
    ) {
      const fallbackRemaining = deadline === null ? undefined : deadline - Date.now();
      if (fallbackRemaining !== undefined && fallbackRemaining <= 0) {
        return { stepCwd, outcome: null, output, timedOutBeforeRun: true };
      }
      outcome = await runStep(current.fallback.command, current.fallback.args, {
        cwd: stepCwd,
        env: stepEnv,
        streamOut: stream ? streamOut : null,
        streamErr: stream ? streamErr : null,
        timeoutMs: fallbackRemaining,
        timeoutGraceMs,
        sharedSignals,
      });
      output += outcome.output;
    }
    return { stepCwd, outcome, output, timedOutBeforeRun: false };
  };
  const applyFailure = failure => {
    if (!failure) return;
    if (failure.kind === 'terminated') {
      status = 'error';
      exitCode = 1;
      errorMessage = `terminated by ${externalTerminationSignal}`;
      if (failure.outcome) failureOutput = failure.outcome.output;
      if (failure.stepCwd) failureCwd = failure.stepCwd;
      return;
    }
    if (failure.kind === 'remaining') {
      status = 'timed_out';
      exitCode = 124;
      failureCwd = failure.stepCwd;
      failureOutput = '';
      return;
    }
    if (failure.kind === 'aborted') {
      status = 'failure';
      exitCode = 1;
      errorMessage = 'sibling lane aborted the task';
      failureOutput = '';
      return;
    }
    const { outcome, stepCwd } = failure;
    failureOutput = outcome.output;
    failureCwd = stepCwd;
    if (outcome.timedOut) {
      status = 'timed_out';
      exitCode = 124;
    } else if (outcome.error) {
      status = 'error';
      exitCode = outcome.code ?? 1;
      errorMessage = outcome.error;
    } else {
      status = 'failure';
      exitCode = outcome.code ?? 1;
    }
  };
  const runLane = async (laneSteps, sharedSignals) => {
    const parts = [];
    for (const current of laneSteps) {
      if (externalTerminationSignal !== null) {
        return { parts, failure: { kind: 'terminated' } };
      }
      if (sharedSignals.isAborted()) {
        return { parts, failure: { kind: 'aborted' } };
      }
      const stepCwd = current.cwd ? resolve(cwd, current.cwd) : cwd;
      const annotationCwd = current.annotationCwd ? resolve(cwd, current.annotationCwd) : stepCwd;
      const remaining = deadline === null ? undefined : deadline - Date.now();
      if (remaining !== undefined && remaining <= 0) {
        return { parts, failure: { kind: 'remaining', stepCwd: annotationCwd } };
      }
      const run = await runStepWithFallback(current, stepCwd, remaining, sharedSignals);
      parts.push(run.output);
      const { outcome } = run;
      if (externalTerminationSignal !== null) {
        return { parts, failure: { kind: 'terminated', outcome, stepCwd: annotationCwd } };
      }
      if (sharedSignals.isAborted()) {
        return { parts, failure: { kind: 'aborted' } };
      }
      if (run.timedOutBeforeRun) {
        return { parts, failure: { kind: 'remaining', stepCwd: annotationCwd } };
      }
      if (outcome.timedOut || outcome.error || outcome.code !== 0) {
        return { parts, failure: { kind: 'step', outcome, stepCwd: annotationCwd } };
      }
    }
    return { parts, failure: null };
  };
  const pluginCacheDir = ttscPluginCacheDir();
  let pluginCacheAttempted = false;
  let trpcTypesChanged = true;
  let trpcProbeSkipped = false;
  let stepIndex = 0;
  while (stepIndex < resolved.steps.length) {
    const current = resolved.steps[stepIndex];
    if (current.lane !== undefined) {
      const laneGroups = new Map();
      while (stepIndex < resolved.steps.length && resolved.steps[stepIndex].lane !== undefined) {
        const entry = resolved.steps[stepIndex];
        const lane = entry.lane;
        if (!laneGroups.has(lane)) laneGroups.set(lane, []);
        laneGroups.get(lane).push(entry);
        stepIndex++;
      }
      const lanes = [...laneGroups.entries()].sort((a, b) => a[0] - b[0]);
      const sharedSignals = createSharedSignalController();
      sharedSignals.install();
      let results;
      try {
        results = await Promise.all(
          lanes.map(async ([, laneSteps]) => {
            const result = await runLane(laneSteps, sharedSignals);
            if (
              result.failure &&
              result.failure.kind !== 'aborted' &&
              result.failure.kind !== 'terminated'
            ) {
              sharedSignals.abortSiblings();
            }
            return result;
          })
        );
      } finally {
        sharedSignals.cleanup();
      }
      for (const result of results) {
        for (const part of result.parts) appendOutput(part);
      }
      let failure =
        results.find(result => result.failure && result.failure.kind !== 'aborted')?.failure ??
        results.find(result => result.failure)?.failure ??
        null;
      if (externalTerminationSignal !== null) {
        failure = {
          kind: 'terminated',
          outcome: failure?.outcome,
          stepCwd: failure?.stepCwd,
        };
      }
      if (failure) {
        applyFailure(failure);
        break;
      }
      continue;
    }
    if (current.skipWhenTrpcUnchanged === true && trpcTypesChanged === false) {
      appendOutput(
        `kwf-task: skipped ${current.command} ${current.args.join(' ')}: tRPC declaration program unchanged\n`
      );
      trpcProbeSkipped = true;
      stepIndex++;
      continue;
    }
    if (externalTerminationSignal !== null) {
      status = 'error';
      exitCode = 1;
      errorMessage = `terminated by ${externalTerminationSignal}`;
      break;
    }
    const stepCwd = current.cwd ? resolve(cwd, current.cwd) : cwd;
    const annotationCwd = current.annotationCwd ? resolve(cwd, current.annotationCwd) : stepCwd;
    const remaining = deadline === null ? undefined : deadline - Date.now();
    if (remaining !== undefined && remaining <= 0) {
      status = 'timed_out';
      exitCode = 124;
      failureCwd = annotationCwd;
      failureOutput = '';
      break;
    }
    if (current.trpcProbe === true) {
      const probeTimeout =
        remaining === undefined
          ? TRPC_PROBE_TIMEOUT_MS
          : Math.min(remaining, TRPC_PROBE_TIMEOUT_MS);
      const run = await runStepWithFallback(current, stepCwd, probeTimeout);
      appendOutput(run.output);
      stepIndex++;
      if (externalTerminationSignal !== null) {
        status = 'error';
        exitCode = 1;
        errorMessage = `terminated by ${externalTerminationSignal}`;
        failureOutput = run.outcome?.output ?? run.output;
        failureCwd = annotationCwd;
        break;
      }
      const outcome = run.outcome;
      if (
        run.timedOutBeforeRun ||
        !outcome ||
        outcome.timedOut ||
        outcome.error ||
        outcome.code !== 0
      ) {
        trpcTypesChanged = true;
        appendOutput('kwf-task: tRPC declaration probe failed; running the full check\n');
        continue;
      }
      const verdicts = [...run.output.matchAll(/^types_changed=(true|false)\r?$/gm)];
      trpcTypesChanged = !(verdicts.length === 1 && verdicts[0][1] === 'false');
      if (trpcTypesChanged === false) {
        appendOutput('kwf-task: tRPC declaration program unchanged; skipping gated steps\n');
      } else if (verdicts.length !== 1) {
        appendOutput(
          'kwf-task: tRPC declaration probe produced no verdict; running the full check\n'
        );
      }
      continue;
    }
    let remainingAfterRestore = remaining;
    if (current.prewarmDistCache) {
      const descriptor = current.prewarmDistCache;
      if (pluginCacheDir === null) {
        prewarmedDistCacheWarning(
          `miss namespace=${descriptor.namespace} key=none reason=cache-dir-unavailable`
        );
      } else {
        try {
          const restored = tryRestorePrewarmedDist({
            cacheDir: pluginCacheDir,
            namespace: descriptor.namespace,
            keyScript: descriptor.keyScript,
            workDir,
            targetRelDir: descriptor.targetRelDir,
            requiredEntries: descriptor.requiredEntries,
            remainingMs: remaining,
            policyRoot,
          });
          if (restored.hit) {
            prewarmedDistCacheWarning(
              `hit namespace=${descriptor.namespace} key=${restored.key.slice(0, 12)}`
            );
            if (deadline !== null && deadline - Date.now() <= 0) {
              status = 'timed_out';
              exitCode = 124;
              failureCwd = annotationCwd;
              failureOutput = '';
              break;
            }
            stepIndex++;
            continue;
          }
          prewarmedDistCacheWarning(
            `miss namespace=${descriptor.namespace} key=${
              restored.key ? restored.key.slice(0, 12) : 'none'
            } reason=${restored.reason}`
          );
        } catch (error) {
          const key =
            error && typeof error === 'object' && typeof error.distCacheKey === 'string'
              ? error.distCacheKey.slice(0, 12)
              : 'none';
          const message = error instanceof Error ? error.message : String(error);
          prewarmedDistCacheWarning(
            `miss namespace=${descriptor.namespace} key=${key} reason=${message.replace(
              /\s+/g,
              ' '
            )}`
          );
        }
      }
      remainingAfterRestore = deadline === null ? undefined : deadline - Date.now();
      if (remainingAfterRestore !== undefined && remainingAfterRestore <= 0) {
        status = 'timed_out';
        exitCode = 124;
        failureCwd = annotationCwd;
        failureOutput = '';
        break;
      }
    }
    const run = await runStepWithFallback(current, stepCwd, remainingAfterRestore);
    appendOutput(run.output);
    stepIndex++;
    if (run.timedOutBeforeRun) {
      status = 'timed_out';
      exitCode = 124;
      failureCwd = annotationCwd;
      failureOutput = '';
      break;
    }
    const { outcome } = run;
    if (externalTerminationSignal !== null) {
      status = 'error';
      exitCode = 1;
      errorMessage = `terminated by ${externalTerminationSignal}`;
      failureOutput = outcome.output;
      failureCwd = annotationCwd;
      break;
    }
    if (outcome.timedOut || outcome.error || outcome.code !== 0) {
      applyFailure({ kind: 'step', outcome, stepCwd: annotationCwd });
      break;
    }
    if (
      pluginCacheDir !== null &&
      !pluginCacheAttempted &&
      current.command === 'pnpm' &&
      current.args[0] === 'install'
    ) {
      pluginCacheAttempted = true;
      try {
        const keys = computeTtscPluginKeys(workDir);
        const restoredKey = restoreTtscPlugins(workDir, pluginCacheDir, keys);
        if (restoredKey !== null) {
          ttscCacheWarning(`hit key=${restoredKey.slice(0, 12)}`);
        } else {
          ttscCacheWarning(`miss keys=${keys.map(key => key.slice(0, 12)).join(',')}`);
        }
      } catch (error) {
        ttscCacheWarning(
          `restore skipped: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  }
  const annotations =
    status === 'success' ? [] : parseFailureAnnotations(failureOutput, failureCwd, cwd);
  return boundResult({
    version: 1,
    taskKey: resolved.taskKey,
    status,
    exitCode: status === 'success' ? 0 : exitCode,
    durationMs: Date.now() - started,
    summary:
      status === 'success' && trpcProbeSkipped === true
        ? 'passed: tRPC declaration program unchanged; skipped gated steps'
        : summarize(status, exitCode, annotations, null, errorMessage, task.timeoutSeconds),
    annotations,
    outputTail: truncateUtf8Tail(combined, 8192),
  });
}

function parseArgs(argv) {
  let resultOut = null;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--result-out') {
      if (index + 1 >= argv.length) fail('missing value for --result-out');
      resultOut = argv[++index];
    } else if (arg.startsWith('--result-out=')) {
      resultOut = arg.slice('--result-out='.length);
    } else {
      fail(`unknown argument ${arg}`);
    }
  }
  if (resultOut === '') fail('--result-out must not be empty');
  return { resultOut };
}

function readStdinJson() {
  const raw = readFileSync(0, 'utf8').trim();
  if (!raw) throw new Error('stdin JSON must not be empty');
  const parsed = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('stdin JSON must be an object');
  }
  return parsed;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  try {
    const { resultOut } = parseArgs(process.argv.slice(2));
    const task = readStdinJson();
    const result = await executeTask(task, { stream: resultOut !== null });
    const serialized = serializeResult(result);
    if (resultOut) writeFileSync(resultOut, serialized);
    else process.stdout.write(serialized);
    process.exitCode = result.status === 'success' ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
