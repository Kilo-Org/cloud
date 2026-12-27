#!/usr/bin/env node
// Content-addressed key for an immutable pnpm seed. Prints the key or
// `unsupported: <reason>`. Only checkout inputs are hashed.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { workspaceDirs } from '../affected-workspaces.mjs';
import { configuredPnpmfilePaths } from './check-cache-key.mjs';

const NODE_VERSION_FILE = '.nvmrc';
const ROOT_MANIFEST = 'package.json';
const LOCKFILE = 'pnpm-lock.yaml';
const WORKSPACE_FILE = 'pnpm-workspace.yaml';
const NPMRC = '.npmrc';
const PNPMFILE_CJS = '.pnpmfile.cjs';
const PNPMFILE_MJS = '.pnpmfile.mjs';
const REQUIRED_FILES = [NODE_VERSION_FILE, ROOT_MANIFEST, LOCKFILE, WORKSPACE_FILE];
const OPTIONAL = [NPMRC, PNPMFILE_CJS, PNPMFILE_MJS];
export const SEED_KEY_FILES = [...REQUIRED_FILES, ...OPTIONAL];
export const SEED_KEY_PATTERNS = ['**/package.json', 'patches/**'];
const CREDENTIAL = /(?:^|[/:])_?(?:authtoken|auth|password|username|certfile|keyfile)$/i;
const DELEGATED_NPMRC = new Set([
  'configdependencies',
  'globalconfig',
  'globalpnpmfile',
  'userconfig',
]);
const FORBIDDEN_WORKSPACE = new Set([
  'configdependencies',
  'globalconfig',
  'globalpnpmfile',
  'include',
  'userconfig',
]);
const FORBIDDEN_PACKAGE = new Set([
  'configdependencies',
  'globalconfig',
  'globalpnpmfile',
  'pnpmfile',
  'userconfig',
]);
const HOOK_SOURCE = /\.(?:[cm]?[jt]s|tsx|jsx)$/;
const USAGE =
  'usage: pnpm-seed-key.mjs [--root DIR] [--platform VALUE] [--arch VALUE] ' +
  '[--libc VALUE] [--node-version VALUE] [--pnpm-version VALUE]';

const fail = reason => {
  throw new Error(reason);
};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const clean = reason =>
  String(reason ?? 'unknown')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500) || 'unknown';
const compactKey = value => value.toLowerCase().replace(/[-_]/g, '');
const stripBom = value => (value.charCodeAt(0) === 0xfeff ? value.slice(1) : value);

function frameUtf8(value) {
  const bytes = Buffer.from(value, 'utf8');
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(bytes.length));
  return Buffer.concat([length, bytes]);
}

function encodeSeedKey(platform, architecture, libc, nodeVersion, pnpmVersion, entries) {
  const chunks = [Buffer.from('kwf-pnpm-seed-v1', 'utf8')];
  for (const value of [platform, architecture, libc, nodeVersion, pnpmVersion]) {
    chunks.push(frameUtf8(value));
  }
  for (const entry of entries) {
    chunks.push(frameUtf8(entry.path), frameUtf8(entry.status));
    if (entry.status === 'present') chunks.push(frameUtf8(entry.sha256));
  }
  return createHash('sha256').update(Buffer.concat(chunks)).digest('hex');
}

function tupleValue(value, name) {
  if (typeof value !== 'string' || !value || value.length > 256 || /[\0\r\n]/.test(value)) {
    fail(`unsupported ${name}`);
  }
  return value;
}

function parseManifest(bytes, label) {
  let parsed;
  try {
    parsed = JSON.parse(stripBom(bytes.toString('utf8')));
  } catch {
    fail(`unsupported ${label}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail(`unsupported ${label}`);
  }
  return parsed;
}

function scanPnpmConfig(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_PACKAGE.has(compactKey(key))) fail(`unsupported ${label} pnpm configuration`);
    if (compactKey(key) === 'pnpm') scanPnpmConfig(child, label);
  }
}

function scanPackageManifest(manifest, label) {
  for (const [key, child] of Object.entries(manifest)) {
    if (FORBIDDEN_PACKAGE.has(compactKey(key))) fail(`unsupported ${label} pnpm configuration`);
    if (compactKey(key) === 'pnpm') scanPnpmConfig(child, label);
  }
}

function scanNpmrc(text) {
  let sawPnpmfile = false;
  for (const rawLine of stripBom(text).split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const equals = trimmed.indexOf('=');
    let key = (equals >= 0 ? trimmed.slice(0, equals) : trimmed).trim();
    if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
      key = key.slice(1, -1).trim();
    }
    if (key.endsWith('[]')) key = key.slice(0, -2).trim();
    if (!key) fail('unsupported .npmrc configuration');
    const lower = key.toLowerCase().replace(/^-+/, '');
    if (CREDENTIAL.test(lower)) fail('unsupported credential .npmrc');
    if (DELEGATED_NPMRC.has(compactKey(lower))) {
      fail('unsupported delegated .npmrc configuration');
    }
    if (lower.includes('pnpmfile')) {
      if (key !== 'pnpmfile' || equals < 0) fail('unsupported pnpmfile configuration');
      sawPnpmfile = true;
    }
  }
  return { sawPnpmfile };
}

function decodeYamlDoubleQuoted(value) {
  let out = '';
  for (let index = 0; index < value.length; index++) {
    const character = value[index];
    if (character !== '\\') {
      out += character;
      continue;
    }
    const next = value[++index];
    if (next === undefined) fail('unsupported pnpm workspace configuration');
    if (next === 'x' || next === 'u' || next === 'U') {
      const width = next === 'x' ? 2 : next === 'u' ? 4 : 8;
      const hex = value.slice(index + 1, index + 1 + width);
      if (hex.length !== width || !/^[0-9a-f]+$/i.test(hex)) {
        fail('unsupported pnpm workspace configuration');
      }
      out += String.fromCodePoint(Number.parseInt(hex, 16));
      index += width;
      continue;
    }
    const escapes = { 0: '\0', '\\': '\\', '"': '"', '/': '/', n: '\n', r: '\r', t: '\t' };
    if (next in escapes) {
      out += escapes[next];
      continue;
    }
    fail('unsupported pnpm workspace configuration');
  }
  return out;
}

function decodeYamlKey(rawKey) {
  const key = rawKey.trim();
  if (!key) fail('unsupported pnpm workspace configuration');
  if (key.startsWith('"')) {
    if (key.length < 2 || !key.endsWith('"')) fail('unsupported pnpm workspace configuration');
    return { key: decodeYamlDoubleQuoted(key.slice(1, -1)), raw: key };
  }
  if (key.startsWith("'")) {
    if (key.length < 2 || !key.endsWith("'")) fail('unsupported pnpm workspace configuration');
    return { key: key.slice(1, -1).replace(/''/g, "'"), raw: key };
  }
  if (/["'\\]/.test(key)) fail('unsupported pnpm workspace configuration');
  return { key, raw: key };
}

function topLevelKeyToken(line) {
  if (!line || /^\s/.test(line) || line.startsWith('#')) return null;
  if (/^[{[?&*!]/.test(line) || line.startsWith('- ') || line === '-') {
    fail('unsupported pnpm workspace configuration');
  }
  let quote = null;
  for (let index = 0; index < line.length; index++) {
    const character = line[index];
    if (quote) {
      if (quote === '"' && character === '\\') {
        index++;
        continue;
      }
      if (character === quote) {
        if (quote === "'" && line[index + 1] === "'") {
          index++;
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '#') {
      if (index === 0) return null;
      break;
    }
    if (character === ':') return line.slice(0, index);
  }
  if (quote) fail('unsupported pnpm workspace configuration');
  return null;
}

function scanWorkspace(text) {
  const hadBom = text.charCodeAt(0) === 0xfeff;
  const content = stripBom(text);
  let sawPnpmfile = false;
  for (const line of content.split(/\r?\n/)) {
    const token = topLevelKeyToken(line);
    if (token === null) continue;
    const decoded = decodeYamlKey(token);
    const lower = decoded.key.toLowerCase();
    if (lower.includes('pnpmfile')) {
      if (
        decoded.key !== 'pnpmfile' ||
        hadBom ||
        decoded.raw.includes('\\') ||
        decoded.raw !== token.trim()
      ) {
        fail('unsupported pnpmfile configuration');
      }
      sawPnpmfile = true;
      continue;
    }
    if (FORBIDDEN_WORKSPACE.has(compactKey(lower))) {
      fail('unsupported pnpm workspace configuration');
    }
  }
  return { sawPnpmfile };
}

function trackedPatches(root) {
  const output = execFileSync('git', ['ls-files', '-z', '--', 'patches'], {
    cwd: root,
    encoding: 'utf8',
  });
  return output
    .split('\0')
    .filter(path => path.startsWith('patches/'))
    .sort();
}

function detectLibc(platform) {
  if (platform !== 'linux') return platform;
  return process.report?.getReport?.()?.header?.glibcVersionRuntime ? 'glibc' : 'musl';
}

function collectHookClosure(roots, read) {
  const queue = [...roots];
  const visited = new Set();
  while (queue.length > 0) {
    const path = queue.shift();
    if (visited.has(path)) continue;
    visited.add(path);
    const bytes = read(path, false);
    if (!bytes || !HOOK_SOURCE.test(path)) continue;
    const text = bytes.toString('utf8');
    for (const match of text.matchAll(/['"`](\/?(?:\.\.?\/[^'"`\s]*|\/[^'"`\s]*))['"`]/g)) {
      const specifier = match[1];
      if (specifier.startsWith('/') || specifier.includes('\\')) {
        fail('unsupported hook reference');
      }
      const target = posix.normalize(posix.join(posix.dirname(path), specifier));
      if (
        !target ||
        target === '.' ||
        target === '..' ||
        target.startsWith('../') ||
        target.startsWith('node_modules/') ||
        !/\.[A-Za-z0-9]+$/.test(target)
      ) {
        fail('unsupported hook reference');
      }
      queue.push(target);
    }
  }
}

function collect(root) {
  const files = new Map();
  const read = (relativePath, required = true) => {
    if (files.has(relativePath)) return files.get(relativePath);
    const full = join(root, ...relativePath.split('/'));
    const stat = lstatSync(full, { throwIfNoEntry: false }) ?? null;
    if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
      fail(`unsupported ${relativePath}: not regular`);
    }
    const bytes = stat ? readFileSync(full) : null;
    if (bytes === null && required) fail(`unsupported ${relativePath}: missing`);
    files.set(relativePath, bytes);
    return bytes;
  };
  const rootManifest = parseManifest(read(ROOT_MANIFEST), 'manifest');
  scanPackageManifest(rootManifest, ROOT_MANIFEST);
  read(LOCKFILE);
  const workspaceText = read(WORKSPACE_FILE).toString('utf8');
  read(NODE_VERSION_FILE);
  const npmrc = read(NPMRC, false);
  const npmrcText = npmrc === null ? null : npmrc.toString('utf8');
  const npmrcScan = npmrcText === null ? { sawPnpmfile: false } : scanNpmrc(npmrcText);
  if (npmrcText !== null && npmrcText.startsWith('\uFEFF') && npmrcScan.sawPnpmfile) {
    fail('unsupported pnpmfile configuration');
  }
  const workspace = scanWorkspace(workspaceText);
  let workspaces;
  try {
    workspaces = workspaceDirs(root);
  } catch {
    fail('unsupported pnpm workspace');
  }
  for (const dir of workspaces) {
    const manifest = parseManifest(read(`${dir}/package.json`), `${dir}/package.json`);
    scanPackageManifest(manifest, `${dir}/package.json`);
  }
  const hooks = configuredPnpmfilePaths(root);
  if (!hooks.cacheable) fail('unsupported pnpmfile configuration');
  if ((npmrcScan.sawPnpmfile || workspace.sawPnpmfile) && hooks.paths.length === 0) {
    fail('unsupported pnpmfile configuration');
  }
  for (const path of [...OPTIONAL, ...hooks.paths]) read(path, false);
  collectHookClosure(
    [...OPTIONAL.filter(path => path === PNPMFILE_CJS || path === PNPMFILE_MJS), ...hooks.paths],
    read
  );
  const patches = trackedPatches(root);
  for (const path of patches) read(path, false);
  const paths = new Set(files.keys());
  if (patches.length === 0) paths.add('patches/');
  const entries = [...paths].sort().map(path => {
    const bytes = files.get(path) ?? null;
    return bytes === null
      ? { path, status: 'absent' }
      : { path, status: 'present', sha256: hash(bytes) };
  });
  return { rootManifest, entries };
}

function defaultPnpmVersion(rootManifest) {
  const match = /^pnpm@([0-9A-Za-z.+-]+)$/.exec(String(rootManifest.packageManager ?? '').trim());
  if (!match) fail('unsupported packageManager pin');
  return match[1];
}

export function computePnpmSeedKey(options = {}) {
  try {
    const root = resolve(options.root ?? process.cwd());
    const platform = tupleValue(options.platform ?? process.platform, 'platform');
    const architecture = tupleValue(options.arch ?? process.arch, 'arch');
    const libc = tupleValue(options.libc ?? detectLibc(platform), 'libc');
    const nodeVersion = tupleValue(options.nodeVersion ?? process.versions.node, 'nodeVersion');
    const { rootManifest, entries } = collect(root);
    const pnpmVersion = tupleValue(options.pnpmVersion ?? defaultPnpmVersion(rootManifest), 'pnpm');
    return {
      status: 'valid',
      key: encodeSeedKey(platform, architecture, libc, nodeVersion, pnpmVersion, entries),
    };
  } catch (error) {
    return { status: 'unsupported', reason: clean(error?.message ?? 'cannot compute seed key') };
  }
}

const KEY_FLAGS = new Map([
  ['--root', 'root'],
  ['--platform', 'platform'],
  ['--arch', 'arch'],
  ['--libc', 'libc'],
  ['--node-version', 'nodeVersion'],
  ['--pnpm-version', 'pnpmVersion'],
]);

function parseCliArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (typeof token !== 'string' || !token.startsWith('--')) {
      fail(`unexpected argument: ${String(token)}`);
    }
    const equals = token.indexOf('=');
    const flag = equals >= 0 ? token.slice(0, equals) : token;
    const name = KEY_FLAGS.get(flag);
    if (!name) fail(`unknown option: ${flag}`);
    let value;
    if (equals >= 0) {
      value = token.slice(equals + 1);
    } else {
      value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) fail(`missing value for ${flag}`);
      index++;
    }
    if (!value) fail(`missing value for ${flag}`);
    if (Object.hasOwn(args, name)) fail(`duplicate option: ${flag}`);
    args[name] = value;
  }
  return args;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    const result = computePnpmSeedKey(args);
    const output = result.status === 'valid' ? result.key : `unsupported: ${result.reason}`;
    process.stdout.write(`${output}\n`);
  } catch (error) {
    process.stderr.write(`${USAGE}\n${clean(error?.message ?? 'invalid arguments')}\n`);
    process.exitCode = 2;
  }
}
