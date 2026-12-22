#!/usr/bin/env node
// Compute the content-addressed key for a CI check cache entry.
//
// Usage:
//   node scripts/ci/check-cache-key.mjs --kind <test|typecheck|lint|build> \
//     --target <workspace-or-group> --os <os> --arch <arch> \
//     [--shard <shard>] [--dirs <json-array>]
//
// Prints `key=<cache-key>` and `cacheable=true|false` to stdout. The key hashes
// the check kind, target, shard, runner OS and architecture, the root inputs
// every check reads, and `git rev-parse HEAD:<dir>` for the target workspace's
// transitive dependency closure (including cross-workspace relative references
// and root files read through them). An unresolved target, malformed manifest
// or failed git lookup exits 0 with `cacheable=false` so the caller runs the
// check without a cache entry.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';

import {
  lintGroupForWorkspace,
  packageTypecheckGroups,
  relativeReferences,
} from '../affected-workspaces.mjs';

const SCHEMA = 'ci-check-cache-v1';
const KEY_PREFIX = 'ci-check-v1';

export const ROOT_FILES = [
  '.nvmrc',
  'pnpm-lock.yaml',
  'package.json',
  'pnpm-workspace.yaml',
  'patches',
  'tsconfig.json',
  'tsconfig.base.json',
  '.oxlintrc.json',
  'oxlint-plugin-drizzle.js',
  'tools/oxlint',
  'apps/mobile/.oxlintrc.json',
  '.github/actions/trpc-declarations',
  '.github/actions/harness-sdk-build',
  '.github/actions/ttsc-plugin-cache',
  'scripts/build-key-inputs.mjs',
  'scripts/harness-sdk-build-key.mjs',
  'scripts/trpc-declaration-key.mjs',
  'scripts/ttsc-plugin-key.mjs',
  'scripts/typecheck-all.sh',
  'scripts/lint-all.sh',
  'scripts/affected-workspaces.mjs',
  'scripts/ci/check-cache-key.mjs',
  '.github/workflows/ci.yml',
];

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
    if (
      flag !== '--kind' &&
      flag !== '--target' &&
      flag !== '--os' &&
      flag !== '--arch' &&
      flag !== '--shard' &&
      flag !== '--dirs'
    ) {
      throw new Error(`unknown argument: ${flag}`);
    }
    const value = argv[++index];
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    args[flag.slice(2)] = value;
  }
  for (const required of ['kind', 'target', 'os', 'arch']) {
    if (!args[required]) throw new Error(`missing --${required}`);
  }
  if (!['test', 'typecheck', 'lint', 'build'].includes(args.kind)) {
    throw new Error(`unsupported kind: ${args.kind}`);
  }
  if (args.dirs !== undefined) {
    const parsed = JSON.parse(args.dirs);
    if (!Array.isArray(parsed) || parsed.some(entry => typeof entry !== 'string')) {
      throw new Error('--dirs must be a JSON array of strings');
    }
    args.dirs = parsed;
  }
  return args;
}

function parseWorkspacePatterns(text) {
  const patterns = [];
  let inPackages = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^packages:\s*(?:#.*)?$/.test(line)) {
      inPackages = true;
      continue;
    }
    if (!inPackages) continue;
    if (/^\s*#/.test(line)) continue;
    if (/^\S/.test(line)) break;
    const item = line.match(/^\s*-\s*['"]?([^'"\s#]+)['"]?\s*(?:#.*)?$/);
    if (item) patterns.push(item[1]);
  }
  return patterns;
}

function expandWorkspacePattern(root, pattern) {
  if (pattern.startsWith('!')) return [];
  const segments = pattern.replace(/^\.\//, '').split('/').filter(Boolean);
  let current = [''];
  for (const segment of segments) {
    const next = [];
    if (!segment.includes('*')) {
      for (const base of current) next.push(base ? `${base}/${segment}` : segment);
    } else {
      const escaped = segment
        .split('*')
        .map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*');
      const matcher = new RegExp(`^${escaped}$`);
      for (const base of current) {
        let entries;
        try {
          entries = readdirSync(join(root, base), { withFileTypes: true });
        } catch (error) {
          if (error?.code === 'ENOENT') continue;
          throw error;
        }
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.'))
            continue;
          if (matcher.test(entry.name)) next.push(base ? `${base}/${entry.name}` : entry.name);
        }
      }
    }
    current = next;
  }
  return current.filter(relative => existsSync(join(root, relative, 'package.json')));
}

function loadWorkspaces(root) {
  let yaml;
  let snapshot;
  try {
    yaml = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8');
    snapshot = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
  if (!snapshot || typeof snapshot !== 'object') return null;
  const dirs = new Set();
  for (const pattern of parseWorkspacePatterns(yaml)) {
    for (const dir of expandWorkspacePattern(root, pattern)) dirs.add(dir);
  }
  if (dirs.size === 0) return null;

  const byDir = new Map();
  const byName = new Map();
  for (const dir of [...dirs].sort()) {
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
      const roots = dirsWhere(info => ['web', '@kilocode/storybook'].includes(info.name));
      return roots.length > 0 ? { roots, extras: ['dev'] } : null;
    }
    if (target === 'packages-1' || target === 'packages-2') {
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
    if (target === 'web') {
      const roots = dirsWhere(info => info.dir === 'apps/web');
      return roots.length > 0 ? { roots, extras: [] } : null;
    }
    if (target === 'packages' || target === 'services') {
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

function revParseHead(paths, cwd) {
  if (paths.length === 0) return new Map();
  let stdout;
  try {
    stdout = execFileSync('git', ['rev-parse', ...paths.map(path => `HEAD:${path}`)], {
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
  if (lines.length !== paths.length) return null;
  const hashes = new Map();
  for (let index = 0; index < paths.length; index++) {
    if (!/^[0-9a-f]{40,64}$/.test(lines[index])) return null;
    hashes.set(paths[index], lines[index]);
  }
  return hashes;
}

function hashKey(lines) {
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

function keySegment(target) {
  return target.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'target';
}

export function computeCheckCacheKey({
  kind,
  target,
  os,
  arch,
  shard = '',
  dirs,
  cwd = process.cwd(),
}) {
  const uncacheable = { cacheable: false, key: '' };
  try {
    const workspaces = loadWorkspaces(cwd);
    if (!workspaces) return uncacheable;
    const resolved = resolveTarget(kind, target, workspaces, dirs);
    if (!resolved) return uncacheable;
    // Repository-wide policy suites inspect arbitrary repo files via join(repoRoot, ...)
    // beyond ROOT_FILES and relative imports; fail closed regardless of whether target
    // was passed by package name or workspace directory.
    if (
      kind === 'test' &&
      ((resolved.roots.includes('services/sts') &&
        (shard === 'node' || shard.startsWith('node-'))) ||
        (resolved.roots.includes('services/uts') && shard === 'repo-script'))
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
        references = relativeReferences(unscanned);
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

    const rootEntries = [];
    const paths = new Set();
    for (const path of ROOT_FILES) {
      if (existsSync(join(cwd, path))) {
        rootEntries.push([path, 'present']);
        paths.add(path);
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

    const hashes = revParseHead([...paths].sort(), cwd);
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

function main() {
  let result = { cacheable: false, key: '' };
  try {
    const args = parseArgs(process.argv.slice(2));
    result = computeCheckCacheKey(args);
  } catch {
    result = { cacheable: false, key: '' };
  }
  process.stdout.write(`key=${result.key}\ncacheable=${result.cacheable}\n`);
}

if (import.meta.main) main();
