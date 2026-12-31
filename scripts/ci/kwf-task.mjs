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
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import { LINT_GROUPS, PACKAGE_TYPECHECK_GROUPS } from '../affected-workspaces.mjs';
import { isMainModule } from '../validate.mjs';
import { WIRING_SHARD_COUNT } from '../ci-wiring-suites.mjs';
import { CAN_TARGETED_TEST_PATTERNS, isValidCloudAgentRows } from './cloud-agent-plan.mjs';
import { DB_SUITES } from './full-inventory.mjs';
import {
  MAX_BINS,
  MAX_MEMBERS_PER_BIN,
  commandFor,
  installFiltersFor,
} from './pack-selected-tests.mjs';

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
const WEB_INSTALL_FILTERS = Object.freeze(['web...', ROOT_PROJECT]);
const MOBILE_INSTALL_FILTERS = Object.freeze(['kilo-app...', ROOT_PROJECT]);
const MOBILE_TRPC_INSTALL_FILTERS = Object.freeze([
  'kilo-app...',
  '@kilocode/trpc...',
  'web...',
  ROOT_PROJECT,
]);
const EXTENSION_INSTALL_FILTERS = Object.freeze(['kilo-extension...', 'web...', ROOT_PROJECT]);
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

export function computeTtscPluginKeys(workDir) {
  const keys = [];
  const closureKey = closureTtscPluginKey(workDir);
  if (closureKey !== null) keys.push(closureKey);
  const fallbackKey = computeTtscPluginKey(workDir);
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
    case 'mobile-check-unused':
      return { filters: MOBILE_INSTALL_FILTERS, ignoreScripts: true };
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
      if (input.suite === 'session-ingest-do') {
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

function installStepFor(kind, input, options = {}) {
  const plan = installPlanFor(kind, input);
  const seed = seedStatus(options);
  const args = ['install', '--frozen-lockfile'];
  if (plan.ignoreScripts) args.push('--ignore-scripts');
  for (const filter of plan.filters) args.push('--filter', filter);
  args.push('--prefer-offline');
  if (!seed.available) return step('pnpm', args);
  const offlineArgs = [
    ...args.slice(0, -1),
    `--config.store-dir=${seed.storeDir}`,
    '--offline',
    '--prefer-offline',
  ];
  return step('pnpm', offlineArgs, {
    fallback: { command: 'pnpm', args: [...args] },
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
  return value.map((raw, index) => {
    const member = requireObject(raw, `members[${index}]`);
    for (const key of Object.keys(member)) {
      if (!['name', 'dir', 'suite', 'heartbeatResponsible'].includes(key)) {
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
    return out;
  });
}

function validateInputFields(input, allowed) {
  const allowedSet = new Set(['kind', ...allowed]);
  for (const key of Object.keys(input)) {
    if (!allowedSet.has(key)) fail(`unexpected input field ${key} for ${input.kind}`);
  }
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
            step('pnpm', ['--filter', '@kilocode/trpc', 'run', 'build']),
            step('pnpm', ['--filter', '@kilocode/harness-sdk', 'run', 'build']),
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
            step('pnpm', ['--filter', '@kilocode/trpc', 'run', 'build']),
            step('pnpm', ['--filter', '@kilocode/harness-sdk', 'run', 'build']),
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
        if (total !== 56 || shard > total) fail('full web-test-shard must use 1..56 shards');
        return {
          steps: [
            step('node', [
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
              `--shard=${shard}/56`,
            ]),
          ],
        };
      }
      if (mode === 'related') {
        if (!Array.isArray(input.files) || input.files.length === 0 || input.files.length > 128) {
          fail('related web-test-shard needs 1..128 files');
        }
        const files = input.files.map((file, index) => requireSafePath(file, `files[${index}]`));
        const shard = requirePositiveInt(input.shard ?? 1, 'shard');
        const total = requirePositiveInt(input.shardTotal ?? 1, 'shardTotal');
        if (shard > total) fail('web-test-shard shard out of range');
        const shardArgs = total > 1 ? [`--shard=${shard}/${total}`] : [];
        return {
          steps: [
            step('node', [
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
            ]),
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
      if (!DB_SUITES.includes(suite)) fail(`unknown test-scripts-db suite ${suite}`);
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
      const steps = [];
      const runnerTemp = options.runnerTemp ?? tmpdir();
      for (const member of members) {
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
          continue;
        }
        if (member.name === 'kilo-extension' && member.suite?.startsWith('shard-')) {
          const shard = Number(member.suite.slice('shard-'.length));
          if (!Number.isInteger(shard) || shard < 1 || shard > 2) {
            fail(`workspace ${member.name} has invalid suite ${member.suite}`);
          }
          steps.push(
            step('pnpm', [
              '--filter',
              'kilo-extension',
              'exec',
              'vitest',
              'run',
              `--shard=${shard}/2`,
            ])
          );
          continue;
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
        steps.push(step(argv[0], argv.slice(1)));
        if (member.name === '@kilocode/github-egress') {
          steps.push(step('pnpm', ['--filter', '@kilocode/github-egress', 'test:aws-templates']));
        }
        if (member.name === 'kilo-mcp') {
          steps.push(step('pnpm', ['--filter', 'kilo-mcp', 'conformance']));
        }
        if (member.name === 'cloudflare-session-ingest' && member.heartbeatResponsible === true) {
          steps.push(
            step('pnpm', [
              '--filter',
              'cloudflare-session-ingest',
              'run',
              'test:integration',
              'test/integration/user-connection-attachment.test.ts',
            ])
          );
        }
      }
      return { steps };
    }
    case 'mobile-typecheck': {
      validateInputFields(input, ['trpcOnly']);
      const trpcOnly = input.trpcOnly ?? false;
      requireBoolean(trpcOnly, 'trpcOnly');
      const steps = [
        step('pnpm', ['--filter', '@kilocode/trpc', 'run', 'build']),
        step('pnpm', ['--filter', '@kilocode/harness-sdk', 'run', 'build']),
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
      return { steps };
    }
    case 'mobile-lint':
      validateInputFields(input, []);
      return {
        steps: [
          step('pnpm', ['--filter', '@kilocode/trpc', 'run', 'build']),
          step('pnpm', ['--filter', '@kilocode/harness-sdk', 'run', 'build']),
          step('node', [
            'scripts/ci/kwf-oxlint-parallel.mjs',
            '--config',
            'apps/mobile/.oxlintrc.json',
            'apps/mobile/src',
            'apps/mobile/modules',
          ]),
        ],
      };
    case 'mobile-test-shard': {
      const shard = validateShardInput(input, { total: 16, label: 'mobile-test' });
      const steps = [step('pnpm', ['--filter', '@kilocode/harness-sdk', 'run', 'build'])];
      if (shard.shard === 1) {
        steps.push(step('pnpm', ['--filter', 'kilo-app', 'run', 'assert:all']));
      }
      steps.push(
        step('node', [
          'scripts/ci/run-with-flake-telemetry.mjs',
          '--runner',
          'vitest',
          '--root',
          'apps/mobile',
          '--',
          'pnpm',
          '--filter',
          'kilo-app',
          'run',
          'test:vitest',
          `--shard=${shard.shard}/16`,
        ])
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
    case 'mobile-check-unused':
      validateInputFields(input, []);
      return {
        steps: [
          step('pnpm', ['--filter', '@kilocode/harness-sdk', 'run', 'build']),
          step('pnpm', ['--filter', 'kilo-app', 'run', 'check:unused']),
        ],
      };
    case 'extension-verify':
      validateInputFields(input, []);
      return {
        steps: [
          step('pnpm', ['--filter', 'kilo-extension', 'build:firefox']),
          step('pnpm', ['--filter', 'kilo-extension', 'verify']),
        ],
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
  const candidate = path.trim().replace(/^file:\/\//, '');
  if (!candidate || candidate.includes('\0')) return null;
  const root = resolve(repoRoot);
  const absolutePath = candidate.startsWith('/') ? resolve(candidate) : resolve(stepCwd, candidate);
  if (absolutePath !== root && !absolutePath.startsWith(`${root}/`)) return null;
  const relativePath = relative(root, absolutePath);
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

function positivePid(value) {
  const pid = Number(value);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/**
 * Package managers such as pnpm run each script in nested process groups, so
 * signalling the direct child's process group can miss grandchildren. All
 * descendants that stay in the session created by the detached child are
 * enumerated by session, and descendants that leave the session with setsid or
 * detached spawns are tracked through their parent process IDs while the tree
 * is still attached. A descendant that double-forks and is reparented to init
 * before the first signal cannot be tracked without cgroups; it is the known
 * limitation of this best-effort cleanup.
 */
function listProcesses() {
  if (process.platform === 'win32') return [];
  if (process.platform === 'linux') {
    const processes = [];
    let entries;
    try {
      entries = readdirSync('/proc');
    } catch {
      return processes;
    }
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = positivePid(entry);
      if (pid === null) continue;
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const closingParen = stat.lastIndexOf(')');
        if (closingParen === -1) continue;
        const fields = stat.slice(closingParen + 2).split(' ');
        // After comm: state, ppid, pgrp, session.
        processes.push({
          pid,
          ppid: positivePid(fields[1]) ?? 0,
          session: Number(fields[3]),
        });
      } catch {
        // Processes can disappear between readdir and read.
      }
    }
    return processes;
  }
  try {
    // On BSD and macOS `sess` is a kernel session pointer, so compare tokens
    // as strings rather than numeric process IDs.
    const output = execFileSync('ps', ['-eo', 'pid=,ppid=,sess='], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const processes = [];
    for (const line of output.split('\n')) {
      const [rawPid, rawPpid, session] = line.trim().split(/\s+/);
      const pid = positivePid(rawPid);
      if (pid === null || !session) continue;
      processes.push({ pid, ppid: positivePid(rawPpid) ?? 0, session });
    }
    return processes;
  } catch {
    return [];
  }
}

/**
 * Resolve the session token from a process snapshot once the direct child is
 * visible in its own session. A detached child calls setsid asynchronously, so
 * before it does the session still belongs to the launcher; reject that token
 * to avoid signalling the launcher's session members.
 */
function resolveSessionToken(pid, processes = listProcesses()) {
  if (process.platform === 'win32') return null;
  if (process.platform === 'linux') return String(pid);
  const own = processes.find(proc => proc.pid === process.pid);
  const child = processes.find(proc => proc.pid === pid);
  if (!child || !child.session) return null;
  if (own && String(child.session) === String(own.session)) return null;
  return String(child.session);
}

function runStep(
  command,
  args,
  { cwd, env, streamOut, streamErr, timeoutMs, timeoutGraceMs, cleanupOnSignalExit = () => {} }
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
    let sessionPoll = null;
    let cleanupSignals = () => {};
    const stopSessionPoll = () => {
      if (sessionPoll !== null) {
        clearTimeout(sessionPoll);
        sessionPoll = null;
      }
    };
    const finish = outcome => {
      if (settled) return;
      settled = true;
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      clearTimeout(forceTimer);
      clearTimeout(exitTimer);
      stopSessionPoll();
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
    let sessionToken = process.platform === 'linux' && child.pid ? String(child.pid) : null;
    // On BSD/macOS the session token is a kernel pointer that can only be read
    // while the direct child is still visible, and setsid runs asynchronously
    // after spawn. Poll until the child leaves the launcher's session and cache
    // the token so cleanup still finds descendants after the child is reaped.
    const pollSessionToken = () => {
      sessionPoll = null;
      if (settled || sessionToken !== null) return;
      if (!child?.pid || child.pid <= 0) return;
      if (process.platform === 'win32' || process.platform === 'linux') return;
      sessionToken = resolveSessionToken(child.pid);
      if (sessionToken === null) {
        sessionPoll = setTimeout(pollSessionToken, 20);
        sessionPoll.unref?.();
      }
    };
    pollSessionToken();
    const trackedPids = new Set();
    const collectKillTargets = () => {
      const processes = listProcesses();
      if (sessionToken === null && child.pid && process.platform !== 'win32') {
        sessionToken = resolveSessionToken(child.pid, processes);
      }
      const childrenByParent = new Map();
      const stack = [];
      if (child.pid && child.pid > 0) stack.push(child.pid);
      for (const pid of trackedPids) stack.push(pid);
      for (const proc of processes) {
        if (proc.ppid > 0) {
          const children = childrenByParent.get(proc.ppid);
          if (children) children.push(proc.pid);
          else childrenByParent.set(proc.ppid, [proc.pid]);
        }
        if (sessionToken !== null && String(proc.session) === sessionToken) {
          stack.push(proc.pid);
        }
      }
      while (stack.length > 0) {
        const pid = stack.pop();
        if (pid === undefined || pid <= 0) continue;
        trackedPids.add(pid);
        for (const childPid of childrenByParent.get(pid) ?? []) {
          if (!trackedPids.has(childPid)) stack.push(childPid);
        }
      }
      return trackedPids;
    };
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
      if (!child?.pid || child.pid <= 0) return;
      // Snapshot descendants before signalling the process group, so an
      // intermediate process that exits immediately cannot reparent an escaped
      // descendant to init before it is discovered.
      const targets = collectKillTargets();
      if (process.platform !== 'win32') {
        let groupSignaled = false;
        try {
          process.kill(-child.pid, signal);
          groupSignaled = true;
        } catch {
          // Fall back to signalling session members and the direct child below.
        }
        for (const pid of targets) {
          if (pid === process.pid || pid <= 0) continue;
          try {
            process.kill(pid, signal);
          } catch {
            // The process may already be gone.
          }
        }
        if (groupSignaled) return;
      }
      try {
        child.kill(signal);
      } catch {
        // The child may already be gone.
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
    const signalHandlers = [
      ['SIGTERM', 143],
      ['SIGINT', 130],
      ['SIGHUP', 129],
    ].map(([signal, exitCode]) => {
      const handler = () => {
        externalTerminationSignal = signal;
        if (!signaled) {
          signaled = true;
          killTree(signal);
          signalEscalationTimer = setTimeout(() => {
            signalEscalationTimer = null;
            killTree('SIGKILL');
            cleanupOnSignalExit();
            process.exit(exitCode);
          }, SIGNAL_GRACE_MS);
          return;
        }
        if (signalEscalationTimer !== null) {
          clearTimeout(signalEscalationTimer);
          signalEscalationTimer = null;
        }
        killTree('SIGKILL');
        cleanupOnSignalExit();
        process.exit(exitCode);
      };
      process.on(signal, handler);
      return [signal, handler];
    });
    cleanupSignals = () => {
      for (const [signal, handler] of signalHandlers) {
        process.removeListener(signal, handler);
      }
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
      stopSessionPoll();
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
      stopSessionPoll();
      exitResult = { code, signal };
      if (pausedStreams.size === 0) armExitTimer();
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      exitResult = {
        code: code ?? exitResult?.code ?? 1,
        signal: signal ?? exitResult?.signal ?? null,
      };
      if (timedOut || externalTerminationSignal !== null) {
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

export function canExecuteFilesIn(directory, runProbe = execFileSync) {
  // Windows does not use POSIX execute bits and cannot run a shebang script
  // directly, so a probe would always fail without saying anything useful.
  if (process.platform === 'win32') return true;
  let probeDir;
  try {
    probeDir = mkdtempSync(resolve(directory, 'ci-task-exec-probe-'));
    const probe = resolve(probeDir, 'probe');
    writeFileSync(probe, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    runProbe(probe, { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  } finally {
    if (probeDir !== undefined) {
      try {
        rmSync(probeDir, { recursive: true, force: true });
      } catch {
        // A probe directory that cannot be removed is harmless.
      }
    }
  }
}

function removeTempBaseIfEmpty(base) {
  try {
    rmdirSync(base);
  } catch {
    // The base may be blocked by a file or still in use by another task.
  }
}

/**
 * A per-invocation temp directory whose files can be executed by child
 * processes, or null when the inherited temp directory already can.
 */
function taskTempRoot(workDir) {
  if (process.platform === 'win32') return null;
  if (canExecuteFilesIn(tmpdir())) return null;
  // Keep the fallback outside node_modules so a package-manager purge cannot
  // delete the active temp directory. Prefer a sibling of the workspace so
  // repository tooling does not see it as workspace content; when the parent
  // is not writable, use the workspace .git directory, which repository scans
  // and formatters also ignore.
  const baseCandidates = [resolve(dirname(workDir), `.ci-task-tmp-${basename(workDir)}`)];
  const gitDir = resolve(workDir, '.git');
  if (safeLstat(gitDir)?.isDirectory()) {
    baseCandidates.push(resolve(gitDir, 'ci-task-tmp'));
  }
  baseCandidates.push(resolve(workDir, '.ci-task-tmp'));
  for (const base of baseCandidates) {
    try {
      mkdirSync(base, { recursive: true });
    } catch {
      continue;
    }
    let root;
    try {
      root = mkdtempSync(resolve(base, 'run-'));
    } catch {
      removeTempBaseIfEmpty(base);
      continue;
    }
    if (canExecuteFilesIn(root)) return { root, base };
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // Cleanup of an unusable fallback is best effort.
    }
    removeTempBaseIfEmpty(base);
  }
  return null;
}

export async function executeTask(
  rawTask,
  {
    cwd = process.cwd(),
    stream = true,
    timeoutGraceMs = TIMEOUT_GRACE_MS,
    streamOut = process.stdout,
    streamErr = process.stderr,
  } = {}
) {
  const task = validateEnvelope(rawTask);
  const started = Date.now();
  const deadline = task.timeoutSeconds === undefined ? null : started + task.timeoutSeconds * 1000;
  const workDir = resolve(cwd);
  const resolveTask = () =>
    resolveTaskCommand(task, tempRoot === null ? { cwd } : { cwd, runnerTemp: tempRoot });
  let tempRoot = null;
  let tempBase = null;
  const cleanupTempRoot = () => {
    if (tempRoot !== null) {
      try {
        rmSync(tempRoot, { recursive: true, force: true });
      } catch {
        // Cleanup of the task temp directory is best effort.
      }
      tempRoot = null;
    }
    if (tempBase !== null) {
      removeTempBaseIfEmpty(tempBase);
      tempBase = null;
    }
  };
  let resolved;
  try {
    resolved = resolveTaskCommand(task, { cwd });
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
  const tempFallback = taskTempRoot(workDir);
  if (tempFallback !== null) {
    tempRoot = tempFallback.root;
    tempBase = tempFallback.base;
  }
  try {
    if (tempRoot !== null) {
      try {
        resolved = resolveTask();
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
    }
    let combined = '';
    let failureOutput = '';
    let failureCwd = cwd;
    let status = 'success';
    let exitCode = 0;
    let errorMessage = null;
    const binDir = resolve(workDir, 'node_modules', '.bin');
    const inheritedPath = process.env.PATH ?? '';
    const baseEnv = {
      PATH: inheritedPath ? `${binDir}:${inheritedPath}` : binDir,
      CI: 'true',
      COREPACK_ENABLE_STRICT: process.env.COREPACK_ENABLE_STRICT ?? '0',
      ...(tempRoot === null
        ? {}
        : { TMPDIR: tempRoot, TMP: tempRoot, TEMP: tempRoot, RUNNER_TEMP: tempRoot }),
    };
    const pluginCacheDir = ttscPluginCacheDir();
    let pluginCacheAttempted = false;
    for (const current of resolved.steps) {
      if (externalTerminationSignal !== null) {
        status = 'error';
        exitCode = 1;
        errorMessage = `terminated by ${externalTerminationSignal}`;
        break;
      }
      const stepCwd = current.cwd ? resolve(cwd, current.cwd) : cwd;
      const remaining = deadline === null ? undefined : deadline - Date.now();
      if (remaining !== undefined && remaining <= 0) {
        status = 'timed_out';
        exitCode = 124;
        failureCwd = stepCwd;
        failureOutput = '';
        break;
      }
      const stepEnv = { ...baseEnv, ...(current.env ?? {}) };
      let outcome = await runStep(current.command, current.args, {
        cwd: stepCwd,
        env: stepEnv,
        streamOut: stream ? streamOut : null,
        streamErr: stream ? streamErr : null,
        timeoutMs: remaining,
        timeoutGraceMs,
        cleanupOnSignalExit: cleanupTempRoot,
      });
      combined += outcome.output;
      if (Buffer.byteLength(combined, 'utf8') > MAX_CAPTURE_BYTES) {
        combined = truncateUtf8Tail(combined, MAX_CAPTURE_BYTES);
      }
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
          status = 'timed_out';
          exitCode = 124;
          failureCwd = stepCwd;
          failureOutput = '';
          break;
        }
        outcome = await runStep(current.fallback.command, current.fallback.args, {
          cwd: stepCwd,
          env: stepEnv,
          streamOut: stream ? streamOut : null,
          streamErr: stream ? streamErr : null,
          timeoutMs: fallbackRemaining,
          timeoutGraceMs,
          cleanupOnSignalExit: cleanupTempRoot,
        });
        combined += outcome.output;
        if (Buffer.byteLength(combined, 'utf8') > MAX_CAPTURE_BYTES) {
          combined = truncateUtf8Tail(combined, MAX_CAPTURE_BYTES);
        }
      }
      if (externalTerminationSignal !== null) {
        status = 'error';
        exitCode = 1;
        errorMessage = `terminated by ${externalTerminationSignal}`;
        failureOutput = outcome.output;
        failureCwd = stepCwd;
        break;
      }
      if (outcome.timedOut || outcome.error || outcome.code !== 0) {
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
      summary: summarize(status, exitCode, annotations, null, errorMessage, task.timeoutSeconds),
      annotations,
      outputTail: truncateUtf8Tail(combined, 8192),
    });
  } finally {
    cleanupTempRoot();
  }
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
