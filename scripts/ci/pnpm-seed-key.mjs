#!/usr/bin/env node
// Compute the content-addressed key for an immutable pnpm seed.
//
// Usage:
//   node scripts/ci/pnpm-seed-key.mjs [--root DIR] [--platform PLATFORM]
//     [--arch ARCH] [--libc LIBC] [--node-version VERSION] [--pnpm-version VERSION]
//
// Prints either the 64-character seed key or `unsupported: <reason>`. The caller
// treats an unsupported result as an ordinary cache miss. The key hashes the
// dependency inputs from the checkout only: it never reads credentials or
// user-global configuration. Unsupported hooks or delegated configuration fail
// closed instead of producing a narrower key.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';

import { workspaceDirs } from '../affected-workspaces.mjs';

export const SEED_KEY_VERSION = 'kwf-pnpm-seed-v1';

export const REQUIRED_SEED_INPUTS = [
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.nvmrc',
  'package.json',
];

export const OPTIONAL_SEED_INPUTS = ['.npmrc', '.pnpmfile.cjs', '.pnpmfile.mjs'];

const UNSUPPORTED_WORKSPACE_KEYS = new Set([
  'configdependencies',
  'include',
  'globalpnpmfile',
  'global-pnpmfile',
]);

const UNSUPPORTED_NPMRC_KEYS = new Set([
  'global-pnpmfile',
  'globalpnpmfile',
  'userconfig',
  'globalconfig',
  'user-config',
  'global-config',
]);

const CREDENTIAL_NPMRC_KEY = /(?:^|[/:_-])_?auth(?:token)?$|^_auth$|^_password$|^password$|^username$|^certfile$|^keyfile$/i;

class UnsupportedInput extends Error {}

function cleanReason(reason) {
  return String(reason ?? 'unknown')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

function unsupported(reason) {
  return { status: 'unsupported', reason: cleanReason(reason) };
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function frameUtf8(value) {
  const bytes = Buffer.from(value, 'utf8');
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(bytes.length));
  return Buffer.concat([length, bytes]);
}

function encodeSeedKey({ platform, architecture, libc, nodeVersion, pnpmVersion, entries }) {
  const chunks = [Buffer.from(SEED_KEY_VERSION, 'utf8')];
  for (const value of [platform, architecture, libc, nodeVersion, pnpmVersion]) {
    chunks.push(frameUtf8(value));
  }
  for (const entry of entries) {
    chunks.push(frameUtf8(entry.path));
    chunks.push(frameUtf8(entry.status));
    if (entry.status === 'present') chunks.push(frameUtf8(entry.sha256));
  }
  return createHash('sha256').update(Buffer.concat(chunks)).digest('hex');
}

function readManifest(root, relativePath) {
  const full = join(root, ...relativePath.split('/'));
  let stat;
  try {
    stat = lstatSync(full);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new UnsupportedInput(`missing required input ${relativePath}`);
    }
    throw new UnsupportedInput(`cannot read ${relativePath}`);
  }
  if (stat.isSymbolicLink()) throw new UnsupportedInput(`${relativePath} is a symbolic link`);
  if (!stat.isFile()) throw new UnsupportedInput(`${relativePath} is not a regular file`);
  let bytes;
  try {
    bytes = readFileSync(full);
  } catch {
    throw new UnsupportedInput(`cannot read ${relativePath}`);
  }
  return bytes;
}

function validateManifestJSON(relativePath, bytes) {
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new UnsupportedInput(`invalid JSON in ${relativePath}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new UnsupportedInput(`invalid manifest shape in ${relativePath}`);
  }
  const pnpm = parsed.pnpm;
  if (pnpm && typeof pnpm === 'object' && !Array.isArray(pnpm)) {
    for (const key of [
      'pnpmfile',
      'globalPnpmfile',
      'global-pnpmfile',
      'configDependencies',
      'include',
    ]) {
      if (key in pnpm) {
        throw new UnsupportedInput(`unsupported pnpm configuration in ${relativePath}: ${key}`);
      }
    }
  }
  return parsed;
}

function normalizeConfiguredPath(raw, source) {
  const trimmed = String(raw ?? '').trim();
  if (trimmed === '') throw new UnsupportedInput(`empty pnpmfile configuration in ${source}`);
  if (trimmed.startsWith('[')) {
    throw new UnsupportedInput(`unsupported pnpmfile list syntax in ${source}`);
  }
  if (
    trimmed.includes('\0') ||
    trimmed.includes('${') ||
    trimmed.startsWith('~') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[A-Za-z]:/.test(trimmed)
  ) {
    throw new UnsupportedInput(`unsupported pnpmfile path in ${source}`);
  }
  const normalized = posix.normalize(trimmed.replace(/\\/g, '/')).replace(/\/+$/, '');
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized === 'node_modules' ||
    normalized.startsWith('node_modules/')
  ) {
    throw new UnsupportedInput(`unsupported pnpmfile path in ${source}`);
  }
  return normalized;
}

function unquoteConfigValue(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0];
    if (trimmed.length < 2 || !trimmed.endsWith(quote)) return null;
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function stripYamlInlineComment(value) {
  let inSingle = false;
  let inDouble = false;
  for (let index = 0; index < value.length; index++) {
    const ch = value[index];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && value[index - 1] !== '\\') {
      inDouble = !inDouble;
    } else if (
      ch === '#' &&
      !inSingle &&
      !inDouble &&
      (index === 0 || /\s/.test(value[index - 1]))
    ) {
      return value.slice(0, index).trim();
    }
  }
  return value.trim();
}

function parseNpmrcHooks(root, paths) {
  const relativePath = '.npmrc';
  const full = join(root, relativePath);
  let stat;
  try {
    stat = lstatSync(full);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw new UnsupportedInput('cannot read .npmrc');
  }
  if (stat.isSymbolicLink()) throw new UnsupportedInput('.npmrc is a symbolic link');
  if (!stat.isFile()) throw new UnsupportedInput('.npmrc is not a regular file');
  let text;
  try {
    text = readFileSync(full, 'utf8');
  } catch {
    throw new UnsupportedInput('cannot read .npmrc');
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const equals = trimmed.indexOf('=');
    const rawKey = (equals === -1 ? trimmed : trimmed.slice(0, equals)).trim();
    const key = rawKey.replace(/^["']|["']$/g, '').replace(/\[\]$/, '');
    const normalizedKey = key.toLowerCase();
    if (CREDENTIAL_NPMRC_KEY.test(normalizedKey)) {
      throw new UnsupportedInput('credential-bearing .npmrc configuration is unsupported');
    }
    if (UNSUPPORTED_NPMRC_KEYS.has(normalizedKey)) {
      throw new UnsupportedInput(`unsupported .npmrc configuration: ${key}`);
    }
    if (normalizedKey !== 'pnpmfile') continue;
    if (equals === -1) throw new UnsupportedInput('unparseable pnpmfile configuration in .npmrc');
    let rawValue = trimmed.slice(equals + 1).trim();
    if (rawValue === '') throw new UnsupportedInput('empty pnpmfile configuration in .npmrc');
    if (rawValue.startsWith('"') || rawValue.startsWith("'")) {
      const unquoted = unquoteConfigValue(rawValue);
      if (unquoted === null) throw new UnsupportedInput('unterminated pnpmfile path in .npmrc');
      rawValue = unquoted;
    } else {
      rawValue = rawValue.replace(/\s+[#;].*$/, '').trim();
    }
    paths.add(normalizeConfiguredPath(rawValue, '.npmrc'));
  }
}

function parseWorkspaceHooks(text, paths) {
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    if (/^\s/.test(line)) continue;
    const keyMatch =
      /^(?:"([^"]+)"|'([^']+)'|([^\s:#][^:]*?))\s*:\s*(.*)$/.exec(line);
    if (!keyMatch) continue;
    const rawKey = (keyMatch[1] ?? keyMatch[2] ?? keyMatch[3] ?? '').trim();
    const normalizedKey = rawKey.toLowerCase();
    if (UNSUPPORTED_WORKSPACE_KEYS.has(normalizedKey)) {
      throw new UnsupportedInput(`unsupported pnpm workspace configuration: ${rawKey}`);
    }
    if (normalizedKey !== 'pnpmfile') continue;
    const rest = stripYamlInlineComment(keyMatch[4] ?? '');
    if (rest === '[]') continue;
    if (rest === '' || rest === 'null' || rest === '~') {
      if (rest !== '') {
        throw new UnsupportedInput('unsupported pnpmfile configuration in pnpm-workspace.yaml');
      }
      let blockCount = 0;
      while (index + 1 < lines.length) {
        const next = lines[index + 1];
        if (/^\s*(?:#.*)?$/.test(next)) {
          index += 1;
          continue;
        }
        const itemMatch = /^\s*-\s+(.*)$/.exec(next);
        if (itemMatch) {
          index += 1;
          const itemValue = stripYamlInlineComment(itemMatch[1]);
          if (itemValue === '' || /^[|>{&*!]/.test(itemValue)) {
            throw new UnsupportedInput(
              'unsupported pnpmfile configuration in pnpm-workspace.yaml'
            );
          }
          const unquoted = unquoteConfigValue(itemValue);
          if (unquoted === null) {
            throw new UnsupportedInput(
              'unsupported pnpmfile configuration in pnpm-workspace.yaml'
            );
          }
          paths.add(normalizeConfiguredPath(unquoted, 'pnpm-workspace.yaml'));
          blockCount += 1;
          continue;
        }
        if (!/^\s/.test(next)) break;
        throw new UnsupportedInput('unsupported pnpmfile configuration in pnpm-workspace.yaml');
      }
      if (blockCount === 0) {
        throw new UnsupportedInput('empty pnpmfile configuration in pnpm-workspace.yaml');
      }
      continue;
    }
    if (rest.startsWith('[')) {
      if (!rest.endsWith(']')) {
        throw new UnsupportedInput('unsupported pnpmfile configuration in pnpm-workspace.yaml');
      }
      const inner = rest.slice(1, -1).trim();
      if (inner === '') continue;
      for (const item of inner.split(',')) {
        const trimmedItem = item.trim();
        if (trimmedItem === '' || /^[|>{&*!\[]/.test(trimmedItem)) {
          throw new UnsupportedInput(
            'unsupported pnpmfile configuration in pnpm-workspace.yaml'
          );
        }
        const unquoted = unquoteConfigValue(trimmedItem);
        if (unquoted === null) {
          throw new UnsupportedInput(
            'unsupported pnpmfile configuration in pnpm-workspace.yaml'
          );
        }
        paths.add(normalizeConfiguredPath(unquoted, 'pnpm-workspace.yaml'));
      }
      continue;
    }
    if (/^[|>{&*!]/.test(rest)) {
      throw new UnsupportedInput('unsupported pnpmfile configuration in pnpm-workspace.yaml');
    }
    const unquoted = unquoteConfigValue(rest);
    if (unquoted === null) {
      throw new UnsupportedInput('unsupported pnpmfile configuration in pnpm-workspace.yaml');
    }
    paths.add(normalizeConfiguredPath(unquoted, 'pnpm-workspace.yaml'));
  }
}

function fileEntry(root, relativePath, required) {
  const full = join(root, ...relativePath.split('/'));
  let stat;
  try {
    stat = lstatSync(full);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      if (required) throw new UnsupportedInput(`missing required input ${relativePath}`);
      return { path: relativePath, status: 'absent' };
    }
    throw new UnsupportedInput(`cannot read ${relativePath}`);
  }
  if (stat.isSymbolicLink()) throw new UnsupportedInput(`${relativePath} is a symbolic link`);
  if (!stat.isFile()) throw new UnsupportedInput(`${relativePath} is not a regular file`);
  let bytes;
  try {
    bytes = readFileSync(full);
  } catch {
    throw new UnsupportedInput(`cannot read ${relativePath}`);
  }
  return { path: relativePath, status: 'present', sha256: sha256Hex(bytes) };
}

function trackedPatchFiles(root) {
  let output;
  try {
    output = execFileSync(
      'git',
      ['-c', 'core.quotePath=false', 'ls-files', '-z', '--', 'patches'],
      {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 16 * 1024 * 1024,
      }
    );
  } catch {
    throw new UnsupportedInput('cannot list tracked patches with git');
  }
  return output
    .split('\0')
    .filter(path => path.startsWith('patches/'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function defaultPnpmVersion(rootManifest) {
  const packageManager = rootManifest.packageManager;
  if (typeof packageManager !== 'string') {
    throw new UnsupportedInput('root package.json does not pin packageManager');
  }
  const match = /^pnpm@([0-9A-Za-z.+-]+)$/.exec(packageManager.trim());
  if (!match) {
    throw new UnsupportedInput('root package.json packageManager does not pin pnpm');
  }
  return match[1];
}

function detectLibc(platform = process.platform) {
  if (platform !== 'linux') return platform;
  try {
    const report = process.report?.getReport?.();
    if (report?.header?.glibcVersionRuntime) return 'glibc';
  } catch {
    // Fall through to musl for an unreadable runtime report.
  }
  return 'musl';
}

function tupleValue(value, name) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 256 ||
    /[\0\r\n]/.test(value)
  ) {
    throw new UnsupportedInput(`invalid ${name}`);
  }
  return value;
}

function collectSeedInputs(root) {
  const rootPackageBytes = readManifest(root, 'package.json');
  const rootManifest = validateManifestJSON('package.json', rootPackageBytes);
  const lockBytes = readManifest(root, 'pnpm-lock.yaml');
  const workspaceBytes = readManifest(root, 'pnpm-workspace.yaml');
  const workspaceText = workspaceBytes.toString('utf8');
  const nvmrcBytes = readManifest(root, '.nvmrc');

  let workspaces;
  try {
    workspaces = workspaceDirs(root);
  } catch (error) {
    throw new UnsupportedInput(`unsupported pnpm workspace: ${error?.message ?? 'invalid'}`);
  }
  const configuredHooks = new Set();
  parseNpmrcHooks(root, configuredHooks);
  parseWorkspaceHooks(workspaceText, configuredHooks);

  const entries = new Map();
  const addEntry = entry => {
    const existing = entries.get(entry.path);
    if (existing && JSON.stringify(existing) !== JSON.stringify(entry)) {
      throw new UnsupportedInput(`conflicting input state for ${entry.path}`);
    }
    entries.set(entry.path, entry);
  };

  addEntry({ path: 'package.json', status: 'present', sha256: sha256Hex(rootPackageBytes) });
  addEntry({ path: 'pnpm-lock.yaml', status: 'present', sha256: sha256Hex(lockBytes) });
  addEntry({ path: 'pnpm-workspace.yaml', status: 'present', sha256: sha256Hex(workspaceBytes) });
  addEntry({ path: '.nvmrc', status: 'present', sha256: sha256Hex(nvmrcBytes) });

  for (const dir of workspaces) {
    const relativePath = `${dir}/package.json`;
    const bytes = readManifest(root, relativePath);
    validateManifestJSON(relativePath, bytes);
    addEntry({ path: relativePath, status: 'present', sha256: sha256Hex(bytes) });
  }

  for (const relativePath of OPTIONAL_SEED_INPUTS) {
    addEntry(fileEntry(root, relativePath, false));
  }
  for (const relativePath of [...configuredHooks].sort()) {
    addEntry(fileEntry(root, relativePath, false));
  }

  const patches = trackedPatchFiles(root);
  if (patches.length === 0) {
    addEntry({ path: 'patches/', status: 'absent' });
  } else {
    for (const relativePath of patches) {
      addEntry(fileEntry(root, relativePath, false));
    }
  }

  const sortedEntries = [...entries.values()].sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0
  );
  return { rootManifest, entries: sortedEntries };
}

/**
 * Compute the pnpm seed key.
 *
 * Returns `{ status: 'valid', key }` or `{ status: 'unsupported', reason }`.
 * Options default to the running toolchain and the root package.json
 * `packageManager` pin.
 */
export function computePnpmSeedKey(options = {}) {
  try {
    const root = resolve(options.root ?? process.cwd());
    const platform = tupleValue(options.platform ?? process.platform, 'platform');
    const architecture = tupleValue(options.arch ?? process.arch, 'arch');
    const libc = tupleValue(options.libc ?? detectLibc(platform), 'libc');
    const nodeVersion = tupleValue(options.nodeVersion ?? process.versions.node, 'nodeVersion');
    const { rootManifest, entries } = collectSeedInputs(root);
    const pnpmVersion = tupleValue(
      options.pnpmVersion ?? defaultPnpmVersion(rootManifest),
      'pnpmVersion'
    );
    const key = encodeSeedKey({
      platform,
      architecture,
      libc,
      nodeVersion,
      pnpmVersion,
      entries,
    });
    return { status: 'valid', key };
  } catch (error) {
    if (error instanceof UnsupportedInput) return unsupported(error.message);
    return unsupported(error?.message ?? 'cannot compute seed key');
  }
}

function parseArgs(argv) {
  const args = {};
  const flags = new Map([
    ['--root', 'root'],
    ['--platform', 'platform'],
    ['--arch', 'arch'],
    ['--libc', 'libc'],
    ['--node-version', 'nodeVersion'],
    ['--pnpm-version', 'pnpmVersion'],
  ]);
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    if (flag === '--help' || flag === '-h') {
      process.stdout.write(
        'usage: pnpm-seed-key.mjs [--root DIR] [--platform PLATFORM] [--arch ARCH] ' +
          '[--libc LIBC] [--node-version VERSION] [--pnpm-version VERSION]\n'
      );
      process.exit(0);
    }
    const key = flags.get(flag);
    if (!key) throw new Error(`unknown argument: ${flag}`);
    const value = argv[++index];
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    args[key] = value;
  }
  return args;
}

function main() {
  let result;
  try {
    result = computePnpmSeedKey(parseArgs(process.argv.slice(2)));
  } catch (error) {
    result = unsupported(error?.message ?? 'invalid arguments');
  }
  if (result.status === 'valid') {
    process.stdout.write(`${result.key}\n`);
  } else {
    process.stdout.write(`unsupported: ${result.reason}\n`);
  }
}

if (import.meta.main) main();
