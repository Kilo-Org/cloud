#!/usr/bin/env node
// Content-addressed key for an immutable pnpm seed. Prints the key or
// `unsupported: <reason>`. Only checkout inputs are hashed.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { workspaceDirs } from '../affected-workspaces.mjs';
import { configuredPnpmfilePaths } from './check-cache-key.mjs';

const OPTIONAL = ['.npmrc', '.pnpmfile.cjs', '.pnpmfile.mjs'];
const CREDENTIAL = /(?:^|[/:])_?(?:authtoken|auth|password)$|^username$|^certfile$|^keyfile$/i;
const FORBIDDEN_WORKSPACE =
  /^(?:["']?)(?:configdependencies|include|globalpnpmfile|global-pnpmfile)(?:["']?)\s*:/im;

const fail = reason => {
  throw new Error(reason);
};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const clean = reason =>
  String(reason ?? 'unknown')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500) || 'unknown';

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

function parseManifest(bytes) {
  const parsed = JSON.parse(bytes.toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('unsupported manifest');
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
      fail(`unsupported ${relativePath}: not regular`);
    }
    const bytes = stat ? readFileSync(full) : null;
    if (bytes === null && required) fail(`unsupported ${relativePath}: missing`);
    files.set(relativePath, bytes);
    return bytes;
  };
  const rootManifest = parseManifest(read('package.json'));
  read('pnpm-lock.yaml');
  const workspaceText = read('pnpm-workspace.yaml').toString('utf8');
  read('.nvmrc');
  const npmrc = read('.npmrc', false);
  if (npmrc !== null) {
    for (const line of npmrc.toString('utf8').split(/\r?\n/)) {
      const key = line.split('=')[0].trim().toLowerCase();
      if (CREDENTIAL.test(key)) fail('unsupported credential .npmrc');
    }
  }
  if (FORBIDDEN_WORKSPACE.test(workspaceText)) fail('unsupported pnpm workspace configuration');
  let workspaces;
  try {
    workspaces = workspaceDirs(root);
  } catch {
    fail('unsupported pnpm workspace');
  }
  for (const dir of workspaces) read(`${dir}/package.json`);
  const hooks = configuredPnpmfilePaths(root);
  if (!hooks.cacheable) fail('unsupported pnpmfile configuration');
  for (const path of [...OPTIONAL, ...hooks.paths]) read(path, false);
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

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = {};
  for (let index = 2; index < process.argv.length; index += 2) {
    const key = process.argv[index]
      .replace(/^--/, '')
      .replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    args[key] = process.argv[index + 1];
  }
  const result = computePnpmSeedKey(args);
  const output = result.status === 'valid' ? result.key : `unsupported: ${result.reason}`;
  process.stdout.write(`${output}\n`);
}
