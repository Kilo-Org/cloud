#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const EXACT_VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/;
const STALE_TMP_AGE_MS = 60 * 60 * 1000;

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!flag?.startsWith('--') || value === undefined) {
      throw new Error(`unexpected argument: ${flag ?? '<missing>'}`);
    }
    options[flag.slice(2)] = value;
  }
  return options;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function exactOxfmtVersion(workspace) {
  const manifest = readJson(join(workspace, 'package.json'));
  const version = manifest.devDependencies?.oxfmt;
  return typeof version === 'string' && EXACT_VERSION_RE.test(version) ? version : null;
}

function lockfileHash(workspace) {
  const lockPath = join(workspace, 'pnpm-lock.yaml');
  if (!existsSync(lockPath)) return null;
  return createHash('sha256').update(readFileSync(lockPath)).digest('hex').slice(0, 16);
}

function computeCacheKey(workspace, version) {
  const lockHash = lockfileHash(workspace);
  return lockHash === null ? null : `${version}-${lockHash}-${process.platform}-${process.arch}`;
}

function isValidCacheEntry(dest, version) {
  const bin = join(dest, 'node_modules', 'oxfmt', 'bin', 'oxfmt');
  const bindingRoot = join(dest, 'node_modules', '@oxfmt');
  if (
    !existsSync(join(dest, '.ready')) ||
    !existsSync(bin) ||
    !existsSync(join(dest, 'node_modules', 'tinypool', 'package.json')) ||
    !existsSync(bindingRoot)
  ) {
    return false;
  }
  try {
    const bindings = readdirSync(bindingRoot).filter(name => name.startsWith('binding-'));
    const packages = [
      join(dest, 'node_modules', 'oxfmt', 'package.json'),
      ...bindings.map(name => join(bindingRoot, name, 'package.json')),
    ];
    if (bindings.length === 0 || packages.some(path => readJson(path).version !== version)) {
      return false;
    }
    const output = execFileSync(process.execPath, [bin, '--version'], {
      encoding: 'utf8',
      timeout: 5_000,
    });
    return output.includes(version);
  } catch {
    return false;
  }
}

function probe({ 'cache-root': cacheRoot, workspace = process.cwd() }) {
  const version = exactOxfmtVersion(workspace);
  const key = version === null ? null : computeCacheKey(workspace, version);
  if (version === null || key === null) {
    process.stderr.write(
      'oxfmt cache: no exact root oxfmt version or lockfile; installing dependencies\n'
    );
    return { hit: false, key: '', bin: '' };
  }
  const dest = join(cacheRoot, key);
  if (!isValidCacheEntry(dest, version)) {
    return { hit: false, key, bin: '' };
  }
  const bin = join(dest, 'node_modules', 'oxfmt', 'bin', 'oxfmt');
  return { hit: true, key, bin };
}

function save({ 'cache-root': cacheRoot, workspace = process.cwd(), key }) {
  const version = exactOxfmtVersion(workspace);
  const expectedKey = version === null ? null : computeCacheKey(workspace, version);
  if (!key || version === null || expectedKey !== key) {
    process.stderr.write(
      'oxfmt cache: key does not match the root oxfmt version or lockfile; skipping\n'
    );
    return { saved: false, reason: 'key-mismatch' };
  }
  const dest = join(cacheRoot, key);
  if (isValidCacheEntry(dest, version)) {
    return { saved: false, reason: 'already-present' };
  }
  if (existsSync(dest)) {
    rmSync(dest, { recursive: true, force: true });
  }
  mkdirSync(cacheRoot, { recursive: true });
  const require = createRequire(join(workspace, 'package.json'));
  const oxfmtDir = realpathSync(dirname(require.resolve('oxfmt/package.json')));
  const oxfmtRequire = createRequire(join(oxfmtDir, 'package.json'));
  const tinypoolDir = realpathSync(dirname(oxfmtRequire.resolve('tinypool/package.json')));
  const bindingRoot = join(dirname(oxfmtDir), '@oxfmt');
  if (!existsSync(bindingRoot)) {
    process.stderr.write('oxfmt cache: no installed platform binding; skipping\n');
    return { saved: false, reason: 'no-binding' };
  }
  const bindings = readdirSync(bindingRoot)
    .filter(name => name.startsWith('binding-'))
    .map(name => ({ name: `@oxfmt/${name}`, dir: realpathSync(join(bindingRoot, name)) }));
  if (bindings.length === 0) {
    process.stderr.write('oxfmt cache: no installed platform binding; skipping\n');
    return { saved: false, reason: 'no-binding' };
  }

  const tmp = mkdtempSync(join(cacheRoot, `.tmp-${key}-`));
  try {
    const oxfmtTarget = join(tmp, 'node_modules', 'oxfmt');
    mkdirSync(dirname(oxfmtTarget), { recursive: true });
    cpSync(oxfmtDir, oxfmtTarget, { recursive: true, dereference: true });
    const tinypoolTarget = join(tmp, 'node_modules', 'tinypool');
    cpSync(tinypoolDir, tinypoolTarget, {
      recursive: true,
      dereference: true,
    });
    for (const binding of bindings) {
      const target = join(tmp, 'node_modules', binding.name);
      mkdirSync(dirname(target), { recursive: true });
      cpSync(binding.dir, target, { recursive: true, dereference: true });
    }
    writeFileSync(join(tmp, '.ready'), '');
    if (existsSync(dest)) {
      return { saved: false, reason: 'raced' };
    }
    try {
      renameSync(tmp, dest);
    } catch {
      return { saved: false, reason: 'raced' };
    }
    const nowMs = Date.now();
    for (const entry of readdirSync(cacheRoot)) {
      if (entry === key) continue;
      const entryPath = join(cacheRoot, entry);
      if (entry.startsWith('.tmp-')) {
        try {
          if (nowMs - statSync(entryPath).mtimeMs <= STALE_TMP_AGE_MS) continue;
        } catch {
          continue;
        }
      }
      rmSync(entryPath, { recursive: true, force: true });
    }
    return { saved: true, reason: 'populated' };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const [command, ...argv] = process.argv.slice(2);
const options = parseArgs(argv);
if (options.workspace !== undefined) options.workspace = resolve(options.workspace);
if (options['cache-root'] !== undefined) options['cache-root'] = resolve(options['cache-root']);
if (command === 'probe') {
  const result = probe(options);
  process.stdout.write(`hit=${result.hit}\nkey=${result.key}\nbin=${result.bin}\n`);
} else if (command === 'save') {
  const result = save(options);
  process.stderr.write(`oxfmt cache: ${result.reason}\n`);
} else {
  process.stderr.write(
    'usage: oxfmt-cache.mjs probe|save --cache-root DIR [--workspace DIR] [--key KEY]\n'
  );
  process.exit(2);
}
