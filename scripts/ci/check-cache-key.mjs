#!/usr/bin/env node
// Compute the content-addressed key for a CI check cache entry.
//
// Usage:
//   node scripts/ci/check-cache-key.mjs --kind <test|typecheck|lint|build> \
//     --target <workspace-or-group> --os <os> --arch <arch> \
//     [--shard <shard>] [--dirs <json-array>]
//   node scripts/ci/check-cache-key.mjs --batch-workspaces --kind <kind> \
//     --os <os> --arch <arch> [--workspaces <json-array>] [--shard <shard>]
//
// Prints `key=<cache-key>` and `cacheable=true|false` to stdout. In
// `--batch-workspaces` mode it prints one JSON array of `{target, key, cacheable}`
// entries, one per workspace (all workspaces when `--workspaces` is omitted), so
// a per-workspace pass cache computes every key in one process. The key hashes
// the check kind, target, shard, runner OS and architecture, the root inputs
// every check reads, and `git rev-parse HEAD:<dir>` for the target workspace's
// transitive dependency closure (including cross-workspace relative references
// and root files read through them). An unresolved target, malformed manifest
// or failed git lookup exits 0 with `cacheable=false` so the caller runs the
// check without a cache entry. Invalid CLI arguments print a usage line to
// stderr and exit 2.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';

import {
  PACKAGE_TYPECHECK_GROUPS,
  lintGroupForWorkspace,
  packageTypecheckGroups,
  relativeReferences,
  workspaceDirs,
} from '../affected-workspaces.mjs';

const SCHEMA = 'ci-check-cache-v1';
const KEY_PREFIX = 'ci-check-v1';

// Root inputs every check kind reads: dependency resolution, Node, and the key
// computation itself. A change here can move any check kind's result.
const SHARED_ROOT_FILES = [
  '.nvmrc',
  '.npmrc',
  '.pnpmfile.cjs',
  '.pnpmfile.mjs',
  'pnpm-lock.yaml',
  'package.json',
  'pnpm-workspace.yaml',
  'patches',
  'tsconfig.json',
  'tsconfig.base.json',
  '.github/actions/ci-tools',
  '.github/actions/trpc-declarations',
  '.github/actions/harness-sdk-build',
  '.github/actions/ttsc-plugin-cache',
  'scripts/build-key-inputs.mjs',
  'scripts/harness-sdk-build-key.mjs',
  'scripts/trpc-declaration-key.mjs',
  'scripts/ttsc-plugin-key.mjs',
  'scripts/affected-workspaces.mjs',
  'scripts/ci/check-cache-key.mjs',
  // The workflow defines every check's cache wiring and job inputs, so a
  // workflow edit must invalidate every check kind, not only lint.
  '.github/workflows/ci.yml',
];

// Lint reads the oxlint config, its plugins, and the lint script; none of
// those can change a type program, a test result, or a build artifact.
const LINT_ROOT_FILES = [
  '.oxlintrc.json',
  'oxlint-plugin-drizzle.js',
  'tools/oxlint',
  'apps/mobile/.oxlintrc.json',
  'scripts/lint-all.sh',
  'scripts/ci/kwf-oxlint-parallel.mjs',
];

// Typecheck reads the orchestration script on top of the shared inputs.
const TYPECHECK_ROOT_FILES = ['scripts/typecheck-all.sh'];

// Packed workspace execution reads the planner and executor; a change to
// either can change a packed test result, so both invalidate test markers.
// Packed members use this same algorithm, so a packed key equals the
// standalone key for the same target and shard.
const TEST_ROOT_FILES = ['scripts/ci/pack-selected-tests.mjs', 'scripts/ci/run-packed-tests.mjs'];

export const ROOT_FILES_BY_KIND = {
  test: [...SHARED_ROOT_FILES, ...TEST_ROOT_FILES],
  typecheck: [...SHARED_ROOT_FILES, ...TYPECHECK_ROOT_FILES],
  lint: [...SHARED_ROOT_FILES, ...LINT_ROOT_FILES],
};

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json', '.jsonc'];

const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
];

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    if (flag === '--batch-workspaces') {
      args.batchWorkspaces = true;
      continue;
    }
    if (
      flag !== '--kind' &&
      flag !== '--target' &&
      flag !== '--os' &&
      flag !== '--arch' &&
      flag !== '--shard' &&
      flag !== '--dirs' &&
      flag !== '--workspaces'
    ) {
      throw new Error(`unknown argument: ${flag}`);
    }
    const value = argv[++index];
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    args[flag.slice(2)] = value;
  }
  const required = ['kind', 'os', 'arch'];
  if (!args.batchWorkspaces) required.unshift('target');
  for (const name of required) {
    if (!args[name]) throw new Error(`missing --${name}`);
  }
  if (!['test', 'typecheck', 'lint', 'build'].includes(args.kind)) {
    throw new Error(`unsupported kind: ${args.kind}`);
  }
  for (const field of ['dirs', 'workspaces']) {
    if (args[field] === undefined) continue;
    const parsed = JSON.parse(args[field]);
    if (!Array.isArray(parsed) || parsed.some(entry => typeof entry !== 'string')) {
      throw new Error(`--${field} must be a JSON array of strings`);
    }
    args[field] = parsed;
  }
  return args;
}

function loadWorkspaces(root) {
  let snapshot;
  try {
    snapshot = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
  if (!snapshot || typeof snapshot !== 'object') return null;
  const dirs = new Set(workspaceDirs(root));
  if (dirs.size === 0) return null;
  // Only tracked manifests may enter the dependency map: an untracked
  // package.json matching a workspace glob (for example a duplicate name)
  // must not widen or disable key computation. This filter lives in the key
  // loader only; workspace selection keeps its filesystem semantics.
  let trackedManifests;
  try {
    trackedManifests = new Set(
      execFileSync('git', ['-C', root, 'ls-files', '-z', '--', '*/package.json', 'package.json'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 64 * 1024 * 1024,
      })
        .split('\0')
        .filter(Boolean)
    );
  } catch {
    return null;
  }

  const byDir = new Map();
  const byName = new Map();
  for (const dir of [...dirs].sort()) {
    if (!trackedManifests.has(`${dir}/package.json`)) continue;
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'));
    } catch {
      return null;
    }
    if (!manifest || typeof manifest.name !== 'string' || manifest.name === '') return null;
    if (byName.has(manifest.name)) return null;
    const info = { dir, name: manifest.name, dependencies: [], manifest };
    const dependencyNames = new Set();
    for (const field of DEPENDENCY_FIELDS) {
      for (const [name, version] of Object.entries(manifest[field] ?? {})) {
        if (typeof version === 'string' && version.startsWith('workspace:')) {
          dependencyNames.add(name);
        }
      }
    }
    info.dependencyNames = [...dependencyNames];
    byDir.set(dir, info);
    byName.set(manifest.name, info);
  }

  const children = new Map([...byDir.keys()].map(dir => [dir, new Set()]));
  for (const info of byDir.values()) {
    const dependencies = [];
    for (const name of info.dependencyNames) {
      const target = byName.get(name);
      if (!target) return null;
      dependencies.push(target.dir);
    }
    // The workspace that contains a nested workspace reads it, as in
    // scripts/affected-workspaces.mjs.
    let parent = null;
    for (const other of byDir.keys()) {
      if (other !== info.dir && info.dir.startsWith(`${other}/`)) {
        if (!parent || other.length > parent.length) parent = other;
      }
    }
    if (parent) children.get(parent).add(info.dir);
    info.dependencies = dependencies;
  }
  for (const info of byDir.values()) {
    info.dependencies = [...new Set([...info.dependencies, ...children.get(info.dir)])];
  }
  return { byDir, byName, allDirs: [...byDir.keys()], root };
}

function resolveWorkspace(workspaces, value) {
  const clean = value.replace(/\/+$/, '');
  if (workspaces.byDir.has(clean)) return clean;
  const info = workspaces.byName.get(value) ?? workspaces.byName.get(clean);
  return info ? info.dir : null;
}

function groupTarget(kind, target, workspaces) {
  const dirsWhere = predicate =>
    workspaces.allDirs.filter(dir => predicate(workspaces.byDir.get(dir))).sort();

  if (kind === 'typecheck') {
    if (target === 'web') {
      const roots = dirsWhere(info => info.name === 'web');
      return roots.length > 0 ? { roots, extras: ['dev'] } : null;
    }
    if (target === 'storybook') {
      const roots = dirsWhere(info => info.name === '@kilocode/storybook');
      return roots.length > 0 ? { roots, extras: [] } : null;
    }
    if (PACKAGE_TYPECHECK_GROUPS.includes(target)) {
      const groups = packageTypecheckGroups(
        workspaces.allDirs.map(dir => workspaces.byDir.get(dir).name)
      );
      const members = new Set(groups[target]);
      const roots = dirsWhere(info => members.has(info.name));
      return roots.length > 0 ? { roots, extras: [] } : null;
    }
    if (target === 'trpc') {
      const roots = dirsWhere(info =>
        ['@kilocode/trpc', 'kilo-extension', 'web'].includes(info.name)
      );
      return roots.length > 0 ? { roots, extras: [] } : null;
    }
  }
  if (kind === 'lint') {
    if (target === 'web-1' || target === 'web-2') {
      const roots = dirsWhere(info => info.dir === 'apps/web');
      return roots.length > 0 ? { roots, extras: [] } : null;
    }
    if (target === 'packages' || target === 'services-1' || target === 'services-2') {
      const roots = dirsWhere(
        info =>
          lintGroupForWorkspace(info.dir) === target &&
          info.dir !== 'services/kiloclaw/controller' &&
          !info.dir.startsWith('services/kiloclaw/plugins/')
      );
      return roots.length > 0 ? { roots, extras: [] } : null;
    }
    if (target === 'trpc') {
      const roots = dirsWhere(info => ['apps/extension', 'apps/mobile'].includes(info.dir));
      return roots.length > 0 ? { roots, extras: [] } : null;
    }
  }
  return null;
}

function resolveTarget(kind, target, workspaces, explicitDirs) {
  const group = groupTarget(kind, target, workspaces);
  if (explicitDirs !== undefined) {
    const roots = [];
    for (const entry of explicitDirs) {
      const dir = resolveWorkspace(workspaces, entry);
      if (!dir) return null;
      roots.push(dir);
    }
    if (roots.length === 0) return null;
    const uniqueRoots = group
      ? [...new Set(roots)].filter(dir => group.roots.includes(dir))
      : [...new Set(roots)];
    if (uniqueRoots.length === 0) return null;
    const extras = kind === 'typecheck' && uniqueRoots.includes('apps/web') ? ['dev'] : [];
    return { roots: uniqueRoots, extras };
  }
  if (group) return group;
  const dir = resolveWorkspace(workspaces, target);
  return dir ? { roots: [dir], extras: [] } : null;
}

function ownerOf(dirs, file) {
  let best = null;
  for (const dir of dirs) {
    if ((file === dir || file.startsWith(`${dir}/`)) && (!best || dir.length > best.length)) {
      best = dir;
    }
  }
  return best;
}

function resolveRootRead(root, target) {
  const clean = target.replace(/\/+$/, '');
  if (
    !clean ||
    clean === '.' ||
    clean.startsWith('..') ||
    clean === 'node_modules' ||
    clean.startsWith('node_modules/')
  ) {
    return [];
  }
  if (existsSync(join(root, clean))) return [clean];
  const resolved = [];
  for (const extension of SOURCE_EXTENSIONS) {
    if (existsSync(join(root, `${clean}${extension}`))) resolved.push(`${clean}${extension}`);
  }
  for (const extension of SOURCE_EXTENSIONS) {
    const candidate = `${clean}/index${extension}`;
    if (existsSync(join(root, candidate))) resolved.push(candidate);
  }
  return resolved;
}

function stripYamlInlineComment(value) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && value[i - 1] !== '\\') {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(value[i - 1]))) {
      return value.slice(0, i).trim();
    }
  }
  return value.trim();
}

function unquoteConfigValue(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0];
    if (trimmed.length < 2 || !trimmed.endsWith(quote)) {
      return null;
    }
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function resolveConfiguredPnpmfilePath(raw) {
  const unquoted = unquoteConfigValue(raw);
  if (unquoted === null) return { ok: false, path: null };
  const value = unquoted.trim();
  if (value === '') return { ok: false, path: null };
  if (
    value.includes('${') ||
    value.startsWith('~') ||
    value.startsWith('/') ||
    value.startsWith('\\') ||
    /^[A-Za-z]:/.test(value)
  ) {
    return { ok: false, path: null };
  }
  const normalized = posix.normalize(value.replace(/\\/g, '/')).replace(/\/+$/, '');
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized === 'node_modules' ||
    normalized.startsWith('node_modules/')
  ) {
    return { ok: false, path: null };
  }
  return { ok: true, path: normalized };
}

/**
 * Parse `.npmrc` and `pnpm-workspace.yaml` for configured `pnpmfile` / `global-pnpmfile` paths.
 * Repo-relative paths are returned to be hashed with the root inputs; any external, env-expanded,
 * empty, tagged, or unparseable pnpmfile configuration fails closed (`cacheable: false`) so CI
 * never serves a stale cache entry.
 */
export function configuredPnpmfilePaths(cwd) {
  const found = new Set();

  const npmrcPath = join(cwd, '.npmrc');
  if (existsSync(npmrcPath)) {
    let text;
    try {
      text = readFileSync(npmrcPath, 'utf8');
    } catch {
      return { cacheable: false, paths: [] };
    }
    for (const rawLine of text.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
      if (!/^["']?(?:pnpmfile|global-pnpmfile)["']?(?:\s*=|\s*$)/.test(trimmed)) continue;
      const match = /^(?:pnpmfile|global-pnpmfile)\s*=\s*(.*)$/.exec(trimmed);
      if (!match) return { cacheable: false, paths: [] };
      const rawValue = match[1].trim();
      const value =
        rawValue.startsWith('"') || rawValue.startsWith("'")
          ? rawValue
          : rawValue.replace(/\s+[#;].*$/, '').trim();
      const resolved = resolveConfiguredPnpmfilePath(value);
      if (!resolved.ok || !resolved.path) return { cacheable: false, paths: [] };
      found.add(resolved.path);
    }
  }

  const workspacePath = join(cwd, 'pnpm-workspace.yaml');
  if (existsSync(workspacePath)) {
    let text;
    try {
      text = readFileSync(workspacePath, 'utf8');
    } catch {
      return { cacheable: false, paths: [] };
    }
    const pnpmfileKeyRe =
      /^(?:"(pnpmfile|globalPnpmfile|global-pnpmfile)"|'(pnpmfile|globalPnpmfile|global-pnpmfile)'|(pnpmfile|globalPnpmfile|global-pnpmfile))\s*:\s*(.*)$/;
    const anyPnpmfileMentionRe = /\b(?:pnpmfile|globalPnpmfile|global-pnpmfile)\b/;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*(?:#.*)?$/.test(line)) continue;
      const match = pnpmfileKeyRe.exec(line);
      if (!match) {
        const codePart = stripYamlInlineComment(line);
        if (anyPnpmfileMentionRe.test(codePart)) {
          return { cacheable: false, paths: [] };
        }
        continue;
      }
      const rest = stripYamlInlineComment(match[4]);
      if (rest === '[]' || rest === 'null' || rest === '~') {
        return { cacheable: false, paths: [] };
      }
      if (rest.startsWith('[')) {
        if (!rest.endsWith(']')) return { cacheable: false, paths: [] };
        const inner = rest.slice(1, -1).trim();
        if (inner === '') return { cacheable: false, paths: [] };
        for (const item of inner.split(',')) {
          const trimmedItem = item.trim();
          if (trimmedItem === '' || /^[|>{&*[!]/.test(trimmedItem)) {
            return { cacheable: false, paths: [] };
          }
          const resolved = resolveConfiguredPnpmfilePath(trimmedItem);
          if (!resolved.ok || !resolved.path) return { cacheable: false, paths: [] };
          found.add(resolved.path);
        }
        continue;
      }
      if (rest !== '') {
        if (/^[|>{&*!]/.test(rest)) return { cacheable: false, paths: [] };
        const resolved = resolveConfiguredPnpmfilePath(rest);
        if (!resolved.ok || !resolved.path) return { cacheable: false, paths: [] };
        found.add(resolved.path);
        continue;
      }
      let blockCount = 0;
      while (i + 1 < lines.length) {
        const next = lines[i + 1];
        if (/^\s*(?:#.*)?$/.test(next)) {
          i += 1;
          continue;
        }
        const itemMatch = /^\s*-\s+(.*)$/.exec(next);
        if (itemMatch) {
          i += 1;
          const itemValue = stripYamlInlineComment(itemMatch[1]);
          if (itemValue === '' || /^[|>{&*[!]/.test(itemValue)) {
            return { cacheable: false, paths: [] };
          }
          const resolved = resolveConfiguredPnpmfilePath(itemValue);
          if (!resolved.ok || !resolved.path) return { cacheable: false, paths: [] };
          found.add(resolved.path);
          blockCount += 1;
          continue;
        }
        if (!/^\s/.test(next)) break;
        return { cacheable: false, paths: [] };
      }
      if (blockCount === 0) return { cacheable: false, paths: [] };
    }
  }

  return { cacheable: true, paths: [...found].sort() };
}

function repoWranglerConfigs(cwd) {
  const out = execFileSync(
    'git',
    [
      'ls-files',
      '-z',
      '--',
      'wrangler*.json',
      'wrangler*.jsonc',
      'wrangler*.toml',
      '**/wrangler*.json',
      '**/wrangler*.jsonc',
      '**/wrangler*.toml',
    ],
    {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 16 * 1024 * 1024,
    }
  );
  return out.split('\0').filter(Boolean).sort();
}

function revParseHead(paths, cwd, hashCache = null) {
  if (paths.length === 0) return new Map();
  const hashes = new Map();
  const missing = [];
  for (const path of paths) {
    const cached = hashCache?.get(path);
    if (cached) hashes.set(path, cached);
    else missing.push(path);
  }
  if (missing.length === 0) return hashes;
  let stdout;
  try {
    stdout = execFileSync('git', ['rev-parse', ...missing.map(path => `HEAD:${path}`)], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return null;
  }
  const lines = stdout
    .trim()
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
  if (lines.length !== missing.length) return null;
  for (let index = 0; index < missing.length; index++) {
    if (!/^[0-9a-f]{40,64}$/.test(lines[index])) return null;
    hashCache?.set(missing[index], lines[index]);
    hashes.set(missing[index], lines[index]);
  }
  return hashes;
}

function hashKey(lines) {
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

function keySegment(target) {
  return target.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'target';
}

// One repository scan shared by a batch of key computations (a packed bin
// asks for up to nine keys against one unchanged tree). The scan loads the
// workspace manifests once and resolves relative references lazily per
// directory, so a key only greps the directories it reaches and each
// directory is scanned at most once across the batch; the result yields the
// same key as the unshared computation (pinned by test).
export function createCheckCacheKeyScan(cwd = process.cwd()) {
  try {
    const workspaces = loadWorkspaces(cwd);
    if (!workspaces) return null;
    const referencesByDir = new Map();
    const referencesFor = dirs => {
      const uncached = [];
      for (const dir of dirs) {
        if (referencesByDir.has(dir) || uncached.includes(dir)) continue;
        uncached.push(dir);
      }
      if (uncached.length > 0) {
        const scanned = relativeReferences(uncached);
        for (const dir of uncached) referencesByDir.set(dir, []);
        for (const reference of scanned) {
          const [reader] = reference;
          for (const dir of uncached) {
            if (dir === '.' || reader === dir || reader.startsWith(`${dir}/`)) {
              referencesByDir.get(dir).push(reference);
            }
          }
        }
      }
      const seen = new Set();
      const references = [];
      for (const dir of dirs) {
        for (const reference of referencesByDir.get(dir) ?? []) {
          if (seen.has(reference)) continue;
          seen.add(reference);
          references.push(reference);
        }
      }
      return references;
    };
    return { workspaces, referencesFor, hashes: new Map() };
  } catch {
    return null;
  }
}

export function computeCheckCacheKey({
  kind,
  target,
  os,
  arch,
  shard = '',
  dirs,
  cwd = process.cwd(),
  scan = null,
}) {
  const uncacheable = { cacheable: false, key: '' };
  try {
    const workspaces = scan?.workspaces ?? loadWorkspaces(cwd);
    if (!workspaces) return uncacheable;
    const resolved = resolveTarget(kind, target, workspaces, dirs);
    if (!resolved) return uncacheable;
    // Repository-wide policy suites inspect arbitrary repo files via join(repoRoot, ...)
    // beyond ROOT_FILES_BY_KIND and relative imports; fail closed regardless of whether target
    // was passed by package name or workspace directory.
    if (
      kind === 'test' &&
      ((resolved.roots.includes('services/sts') &&
        (shard === 'node' || shard.startsWith('node-'))) ||
        (resolved.roots.includes('services/uts') && shard.startsWith('repo-script-')))
    ) {
      return uncacheable;
    }

    const closure = new Set(resolved.roots);
    const queue = [...resolved.roots];
    const scanned = new Set();
    const rootReadTargets = new Set();
    const extras = new Set();
    const workspaceDirs = workspaces.allDirs;

    while (true) {
      while (queue.length > 0) {
        const dir = queue.pop();
        const info = workspaces.byDir.get(dir);
        if (!info) return uncacheable;
        for (const dependency of info.dependencies) {
          if (!closure.has(dependency)) {
            closure.add(dependency);
            queue.push(dependency);
          }
        }
      }
      const toScan = [...closure].filter(dir => !scanned.has(dir));
      for (const extra of resolved.extras) {
        if (existsSync(join(cwd, extra))) extras.add(extra);
        if (!scanned.has(extra) && existsSync(join(cwd, extra))) toScan.push(extra);
      }
      const unscanned = toScan.filter((dir, index) => toScan.indexOf(dir) === index);
      if (unscanned.length === 0) break;
      for (const dir of unscanned) scanned.add(dir);

      let references;
      try {
        references = scan ? scan.referencesFor(unscanned) : relativeReferences(unscanned);
      } catch {
        return uncacheable;
      }
      let added = false;
      for (const [, referenced] of references) {
        const owner = ownerOf(workspaceDirs, referenced);
        if (owner) {
          if (!closure.has(owner)) {
            closure.add(owner);
            queue.push(owner);
            added = true;
          }
        } else {
          rootReadTargets.add(referenced);
        }
      }
      if (!added && queue.length === 0) {
        // A scan can only add work through a new workspace or root references;
        // root reads do not require rescanning a workspace.
        const next = [...closure].filter(dir => !scanned.has(dir));
        if (next.length === 0) break;
      }
    }

    const configuredPnpmfiles = configuredPnpmfilePaths(cwd);
    if (!configuredPnpmfiles.cacheable) return uncacheable;

    const rootEntries = [];
    const paths = new Set();
    const rootFiles = [
      ...new Set([
        ...(ROOT_FILES_BY_KIND[kind] ?? SHARED_ROOT_FILES),
        ...configuredPnpmfiles.paths,
      ]),
    ];
    for (const path of rootFiles) {
      if (existsSync(join(cwd, path))) {
        rootEntries.push([path, 'present']);
        paths.add(path);
        if (
          path === '.pnpmfile.cjs' ||
          path === '.pnpmfile.mjs' ||
          configuredPnpmfiles.paths.includes(path)
        ) {
          rootReadTargets.add(path);
        }
      } else {
        rootEntries.push([path, 'absent']);
      }
    }
    const extraEntries = [];
    for (const extra of [...extras].sort()) {
      extraEntries.push([extra, 'present']);
      paths.add(extra);
    }
    const workspacePaths = [...closure].sort();
    for (const dir of workspacePaths) paths.add(dir);

    const readPaths = new Set();
    const absentReads = new Set();
    const rootQueue = [...rootReadTargets];
    const visitedRootTargets = new Set();
    const visitedRootFiles = new Set();
    while (rootQueue.length > 0) {
      const targetPath = rootQueue.pop();
      const clean = targetPath.replace(/\/+$/, '');
      if (
        !clean ||
        clean === '.' ||
        clean.startsWith('..') ||
        clean === 'node_modules' ||
        clean.startsWith('node_modules/') ||
        visitedRootTargets.has(clean)
      ) {
        continue;
      }
      visitedRootTargets.add(clean);
      const resolvedPaths = resolveRootRead(cwd, clean);
      if (resolvedPaths.length === 0) {
        absentReads.add(clean);
        continue;
      }
      for (const resolvedPath of resolvedPaths) {
        readPaths.add(resolvedPath);
        if (visitedRootFiles.has(resolvedPath)) continue;
        visitedRootFiles.add(resolvedPath);
        const full = join(cwd, resolvedPath);
        if (!/\.(?:[cm]?[jt]s|tsx|jsx)$/.test(resolvedPath)) continue;
        if (!statSync(full).isFile()) continue;
        const text = readFileSync(full, 'utf8');
        for (const match of text.matchAll(/['"](\.\.?\/[^'"`\s]+)['"]/g)) {
          const next = posix
            .normalize(posix.join(posix.dirname(resolvedPath), match[1].split(/[?#]/)[0]))
            .replace(/\/$/, '');
          if (next.startsWith('..') || next === '.') continue;
          const nextOwner = ownerOf(workspaceDirs, next);
          if (nextOwner) {
            if (!closure.has(nextOwner)) {
              closure.add(nextOwner);
              workspacePaths.push(nextOwner);
            }
          } else {
            rootQueue.push(next);
          }
        }
      }
    }
    workspacePaths.sort();
    for (const dir of workspacePaths) paths.add(dir);
    // build-ai-gateway copies these web app env files into the gateway before building.
    if (kind === 'build' && resolved.roots.includes('apps/ai-gateway')) {
      for (const path of ['apps/web/.env', 'apps/web/.env.test']) {
        if (existsSync(join(cwd, path))) readPaths.add(path);
      }
    }
    if (kind === 'test' && (target === 'cloudflare-sts' || target === 'cloudflare-uts')) {
      for (const configPath of repoWranglerConfigs(cwd)) readPaths.add(configPath);
    }
    const sortedReadPaths = [...readPaths].sort();
    for (const path of sortedReadPaths) paths.add(path);

    const hashes = revParseHead([...paths].sort(), cwd, scan?.hashes ?? null);
    if (!hashes) return uncacheable;

    const selectedRoots = [...resolved.roots].sort();
    const workspaceEntries = workspacePaths.map(dir => [dir, hashes.get(dir)]);
    const readEntries = sortedReadPaths.map(path => [path, hashes.get(path)]);
    const extraHashes = extraEntries.map(([dir]) => [dir, hashes.get(dir)]);

    const lines = [
      `schema:${SCHEMA}`,
      `kind:${kind}`,
      `target:${target}`,
      `shard:${shard}`,
      `os:${os}`,
      `arch:${arch}`,
    ];
    for (const dir of selectedRoots) lines.push(`selected:${dir}`);
    for (const [path, state] of rootEntries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      lines.push(`root:${path}:${state === 'present' ? hashes.get(path) : 'absent'}`);
    }
    for (const [dir, sha] of workspaceEntries) lines.push(`workspace:${dir}:${sha}`);
    for (const [dir, sha] of extraHashes) lines.push(`extra:${dir}:${sha}`);
    for (const [path, sha] of readEntries) lines.push(`read:${path}:${sha}`);
    for (const path of [...absentReads].sort()) lines.push(`read-absent:${path}`);

    const digest = hashKey(lines);
    const key = `${KEY_PREFIX}-${kind}-${keySegment(target)}-${digest.slice(0, 32)}`;
    return { key, cacheable: true };
  } catch {
    return uncacheable;
  }
}

export function computeCheckCacheKeys({
  kind,
  targets,
  os,
  arch,
  shard = '',
  cwd = process.cwd(),
}) {
  const scan = createCheckCacheKeyScan(cwd);
  let list = targets;
  if (!list) {
    const workspaces = scan?.workspaces ?? loadWorkspaces(cwd);
    list = workspaces ? workspaces.allDirs : [];
  }
  return list.map(target => {
    const result = computeCheckCacheKey({ kind, target, os, arch, shard, cwd, scan });
    return { target, key: result.key, cacheable: result.cacheable };
  });
}

function main() {
  const argv = process.argv.slice(2);
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`usage: ${error.message}\n`);
    process.exitCode = 2;
    return;
  }
  let result = { cacheable: false, key: '' };
  try {
    if (args.batchWorkspaces) {
      const entries = computeCheckCacheKeys({
        kind: args.kind,
        targets: args.workspaces,
        os: args.os,
        arch: args.arch,
        shard: args.shard ?? '',
      });
      process.stdout.write(`${JSON.stringify(entries)}\n`);
      return;
    }
    result = computeCheckCacheKey(args);
  } catch {
    if (args.batchWorkspaces) {
      process.stdout.write('[]\n');
      return;
    }
    result = { cacheable: false, key: '' };
  }
  process.stdout.write(`key=${result.key}\ncacheable=${result.cacheable}\n`);
}

if (import.meta.main) main();
