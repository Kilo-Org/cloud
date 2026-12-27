#!/usr/bin/env node
// Content-addressed key for an immutable pnpm seed. Prints the 64-hex key.
// Hashes bytes of the fixed checkout input list; never interprets configuration.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { workspaceDirs } from '../affected-workspaces.mjs';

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
    fail(`invalid ${name}`);
  }
  return value;
}

function parseRootManifest(bytes) {
  let parsed;
  try {
    parsed = JSON.parse(stripBom(bytes.toString('utf8')));
  } catch {
    fail('invalid package.json');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail('invalid package.json');
  }
  return parsed;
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

function collect(root) {
  const files = new Map();
  const read = (relativePath, required = true) => {
    if (files.has(relativePath)) return files.get(relativePath);
    const full = join(root, ...relativePath.split('/'));
    const stat = lstatSync(full, { throwIfNoEntry: false }) ?? null;
    if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
      fail(`not a regular file: ${relativePath}`);
    }
    const bytes = stat ? readFileSync(full) : null;
    if (bytes === null && required) fail(`missing ${relativePath}`);
    files.set(relativePath, bytes);
    return bytes;
  };
  const rootManifest = read(ROOT_MANIFEST);
  read(LOCKFILE);
  read(WORKSPACE_FILE);
  read(NODE_VERSION_FILE);
  read(NPMRC, false);
  read(PNPMFILE_CJS, false);
  read(PNPMFILE_MJS, false);
  let workspaces;
  try {
    workspaces = workspaceDirs(root);
  } catch {
    fail('cannot read workspace packages');
  }
  for (const dir of workspaces) read(`${dir}/package.json`);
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
  const manifest = parseRootManifest(rootManifest);
  const match = /^pnpm@([0-9A-Za-z.+-]+)$/.exec(String(manifest.packageManager ?? '').trim());
  if (!match) fail('package.json has no pnpm packageManager pin');
  return match[1];
}

export function computePnpmSeedKey(options = {}) {
  const root = resolve(options.root ?? process.cwd());
  const platform = tupleValue(options.platform ?? process.platform, 'platform');
  const architecture = tupleValue(options.arch ?? process.arch, 'arch');
  const libc = tupleValue(options.libc ?? detectLibc(platform), 'libc');
  const nodeVersion = tupleValue(options.nodeVersion ?? process.versions.node, 'nodeVersion');
  const { rootManifest, entries } = collect(root);
  const pnpmVersion = tupleValue(
    options.pnpmVersion ?? defaultPnpmVersion(rootManifest),
    'pnpmVersion'
  );
  return encodeSeedKey(platform, architecture, libc, nodeVersion, pnpmVersion, entries);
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

function runCli(argv) {
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    process.stderr.write(`${USAGE}\n${clean(error?.message ?? 'invalid arguments')}\n`);
    return 2;
  }
  try {
    process.stdout.write(`${computePnpmSeedKey(args)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`error: ${clean(error?.message ?? 'cannot compute seed key')}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = runCli(process.argv.slice(2));
}
