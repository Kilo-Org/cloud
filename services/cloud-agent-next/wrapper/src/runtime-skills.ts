import fsSync from 'node:fs';
import type { Dirent, Dir, Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  acceptedRuntimeSkillFiles,
  RuntimeSkillsSchema,
  type RuntimeSkillInput,
} from '../../src/shared/runtime-profile.js';
import {
  closePinnedDescriptor,
  copyTrustedDirectoryAt,
  duplicatePinnedDirectory,
  ensureTrustedChildDirectory,
  lstatPinnedChildAt,
  openPinnedDirectoryAtResult,
  openTrustedChildDirectory,
  openTrustedFileAt,
  pinnedDescriptorPath,
  pinnedDirectoryOpenFlags,
  removeTrustedEntryAt,
  removeTrustedPathAt,
  renameTrustedEntryAt,
  writeTrustedFileAt,
} from './control-plane/sandbox-files.js';
import { createSafeProcessDiagnostic, runProcess } from './utils.js';
import { HARDENED_GIT_ENV } from './control-plane/workload-identity.js';
import { workspaceBootstrapError } from './bootstrap-error.js';

export const MAX_CONCURRENT_REMOTE_SKILL_INSTALLS = 4;
export const RUNTIME_SKILLS_PNPM_CACHE_MAX_BYTES = 256 * 1024 * 1024;
export const RUNTIME_SKILLS_PNPM_CACHE_TTL_MS = 24 * 60 * 60 * 1_000;
export const RUNTIME_SKILLS_CACHE_WALK_CONCURRENCY = 8;
export const RUNTIME_SKILLS_CACHE_WALK_MAX_DEPTH = 64;
export const RUNTIME_SKILLS_CACHE_WALK_MAX_ENTRIES = 10_000;

export type RuntimeSkillInstallOptions = {
  run?: typeof runProcess;
  signal?: AbortSignal;
  onProgress?: (detail: string) => void;
  pnpmCacheDir?: string;
  pnpmCacheMaxBytes?: number;
  pnpmCacheTtlMs?: number;
  /** Pinned descriptor the staged skill tree is written through, when provided. */
  homeFd?: number;
  /** Pinned descriptor for the validated pnpm cache root, when provided. */
  pnpmCacheFd?: number;
  /** Unprivileged workload UID allowed to own a previously handed-over HOME. */
  trustedUid?: number;
  /** Unprivileged workload owner for newly materialized profile files and directories. */
  trustedOwner?: { uid: number; gid: number };
};

type CacheRootState = {
  active: number;
  maintenance?: Promise<void>;
  invalidation?: Promise<void>;
  idleWaiters: Array<() => void>;
  blockedWaiters: Array<() => void>;
};

type CacheEntry = {
  path: string;
  size: number;
  mtimeMs: number;
};

type CacheWalkNode = {
  path: string;
  parent: number | null;
  directory: boolean;
  size: number;
  mtimeMs: number;
  childSize: number;
  childMtimeMs: number;
  hasChildren: boolean;
};

type CacheWalkTask = () => Promise<void>;

type CacheDirectoryHandle = {
  fd: number;
  refs: number;
  owned: boolean;
};

const cacheRootStates = new Map<string, CacheRootState>();

/** Persistent pnpm dlx cache owned by one route/session HOME. */
export function runtimeSkillsPnpmCacheDir(home: string): string {
  return path.join(home, '.cache', 'kilo', 'runtime-skills-pnpm');
}

function resolvePnpmCacheDir(home: string, options: RuntimeSkillInstallOptions): string {
  return path.resolve(options.pnpmCacheDir ?? runtimeSkillsPnpmCacheDir(home));
}

function cacheRootState(root: string): CacheRootState {
  let state = cacheRootStates.get(root);
  if (state === undefined) {
    state = { active: 0, idleWaiters: [], blockedWaiters: [] };
    cacheRootStates.set(root, state);
  }
  return state;
}

function notifyIdleWaiters(state: CacheRootState): void {
  if (state.active > 0) return;
  const waiters = state.idleWaiters;
  state.idleWaiters = [];
  for (const waiter of waiters) waiter();
}

function waitForCacheIdle(state: CacheRootState): Promise<void> {
  if (state.active === 0) return Promise.resolve();
  return new Promise(resolve => state.idleWaiters.push(resolve));
}

function wakeBlockedWaiters(state: CacheRootState): void {
  const waiters = state.blockedWaiters;
  state.blockedWaiters = [];
  for (const waiter of waiters) waiter();
}

function waitForUnblocked(state: CacheRootState, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const waiter = (): void => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = (): void => {
      const index = state.blockedWaiters.indexOf(waiter);
      if (index !== -1) state.blockedWaiters.splice(index, 1);
      signal?.removeEventListener('abort', onAbort);
      reject(signal?.reason);
    };
    state.blockedWaiters.push(waiter);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function acquirePnpmCache(root: string, signal?: AbortSignal): Promise<void> {
  for (;;) {
    signal?.throwIfAborted();
    const state = cacheRootState(root);
    if (state.invalidation !== undefined || state.maintenance !== undefined) {
      await waitForUnblocked(state, signal);
      continue;
    }
    signal?.throwIfAborted();
    state.active++;
    return;
  }
}

function createCacheWalkRunner(concurrency: number): {
  enqueue: (task: CacheWalkTask) => void;
  run: () => Promise<void>;
} {
  const queue: CacheWalkTask[] = [];
  let active = 0;
  const waiters: Array<() => void> = [];
  const wake = (): void => {
    const pending = waiters.splice(0);
    for (const resolve of pending) resolve();
  };
  const enqueue = (task: CacheWalkTask): void => {
    queue.push(task);
    wake();
  };
  const run = async (): Promise<void> => {
    const worker = async (): Promise<void> => {
      for (;;) {
        const task = queue.pop();
        if (task !== undefined) {
          active++;
          try {
            await task();
          } finally {
            active--;
            if (active === 0) wake();
          }
          continue;
        }
        if (active === 0) return;
        await new Promise<void>(resolve => waiters.push(resolve));
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  };
  return { enqueue, run };
}

// Only container directories are traversed; every other child (a whole dlx
// entry, the pnpm store, or a standalone cache file) is pruned atomically so
// pnpm never observes a partially removed dlx tree or store entry.
function isCacheContainerPath(relativePath: string): boolean {
  return relativePath === 'pnpm-cache' || relativePath === path.join('pnpm-cache', 'dlx');
}

function isValidCacheEntryName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('\0')
  );
}

function cacheWalkFailureAborts(code: string | null | undefined): boolean {
  return !(
    code === 'ENOENT' ||
    code === 'ENOTDIR' ||
    code === 'ELOOP' ||
    code === 'EACCES' ||
    code === 'EPERM'
  );
}

function errorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

async function collectCacheEntries(rootFd: number): Promise<CacheEntry[] | null> {
  const nodes: CacheWalkNode[] = [];
  const rootNodes: number[] = [];
  const runner = createCacheWalkRunner(RUNTIME_SKILLS_CACHE_WALK_CONCURRENCY);
  let aborted = false;
  let entriesRead = 0;

  const releaseHandle = (handle: CacheDirectoryHandle): void => {
    handle.refs--;
    if (handle.refs === 0 && handle.owned) closePinnedDescriptor(handle.fd);
  };

  const enqueue = (handle: CacheDirectoryHandle, task: CacheWalkTask): void => {
    handle.refs++;
    runner.enqueue(async () => {
      try {
        if (aborted) return;
        await task();
      } finally {
        releaseHandle(handle);
      }
    });
  };

  const addNode = (nodePath: string, parent: number | null, info: Stats): number => {
    const index = nodes.length;
    nodes.push({
      path: nodePath,
      parent,
      directory: info.isDirectory(),
      size: info.isDirectory() ? 0 : info.size,
      mtimeMs: info.mtimeMs,
      childSize: 0,
      childMtimeMs: 0,
      hasChildren: false,
    });
    if (parent === null) rootNodes.push(index);
    return index;
  };

  const readDirectory = async (handle: CacheDirectoryHandle): Promise<Dirent[] | undefined> => {
    let directory: Dir | undefined;
    const entries: Dirent[] = [];
    try {
      directory = await fs.opendir(pinnedDescriptorPath(handle.fd));
      for (;;) {
        if (aborted) return undefined;
        const entry = await directory.read();
        if (entry === null) return entries;
        entriesRead++;
        if (entriesRead > RUNTIME_SKILLS_CACHE_WALK_MAX_ENTRIES) {
          aborted = true;
          return undefined;
        }
        if (!isValidCacheEntryName(entry.name)) continue;
        entries.push(entry);
      }
    } catch (error) {
      if (cacheWalkFailureAborts(errorCode(error))) aborted = true;
      return undefined;
    } finally {
      if (directory !== undefined) await directory.close().catch(() => undefined);
    }
  };

  const openChildHandle = (
    parent: CacheDirectoryHandle,
    name: string
  ): CacheDirectoryHandle | null => {
    const result = openPinnedDirectoryAtResult(parent.fd, name);
    if (!result.ok) {
      if (cacheWalkFailureAborts(result.code)) aborted = true;
      return null;
    }
    return { fd: result.fd, refs: 1, owned: true };
  };

  const scanEntryDirectory = async (
    handle: CacheDirectoryHandle,
    nodeIndex: number,
    relativePath: string,
    depth: number
  ): Promise<void> => {
    const entries = await readDirectory(handle);
    if (entries === undefined) return;
    for (const entry of entries) {
      if (aborted) return;
      const info = lstatPinnedChildAt(handle.fd, entry.name);
      if (!info.ok) {
        if (cacheWalkFailureAborts(info.code)) aborted = true;
        continue;
      }
      const childPath = path.join(relativePath, entry.name);
      const childIndex = addNode(childPath, nodeIndex, info.stat);
      if (!info.stat.isDirectory()) continue;
      const childDepth = depth + 1;
      if (childDepth > RUNTIME_SKILLS_CACHE_WALK_MAX_DEPTH) {
        aborted = true;
        return;
      }
      enqueue(handle, async () => {
        const childHandle = openChildHandle(handle, entry.name);
        if (childHandle === null) return;
        try {
          await scanEntryDirectory(childHandle, childIndex, childPath, childDepth);
        } finally {
          releaseHandle(childHandle);
        }
      });
    }
  };

  const scanContainer = async (
    handle: CacheDirectoryHandle,
    relativePath: string,
    depth: number
  ): Promise<void> => {
    const entries = await readDirectory(handle);
    if (entries === undefined) return;
    for (const entry of entries) {
      if (aborted) return;
      const childPath = relativePath === '' ? entry.name : path.join(relativePath, entry.name);
      const info = lstatPinnedChildAt(handle.fd, entry.name);
      if (!info.ok) {
        if (cacheWalkFailureAborts(info.code)) aborted = true;
        continue;
      }
      if (isCacheContainerPath(childPath) && info.stat.isDirectory()) {
        const childDepth = depth + 1;
        if (childDepth > RUNTIME_SKILLS_CACHE_WALK_MAX_DEPTH) {
          aborted = true;
          return;
        }
        enqueue(handle, async () => {
          const childHandle = openChildHandle(handle, entry.name);
          if (childHandle === null) return;
          try {
            await scanContainer(childHandle, childPath, childDepth);
          } finally {
            releaseHandle(childHandle);
          }
        });
        continue;
      }
      const nodeIndex = addNode(childPath, null, info.stat);
      if (!info.stat.isDirectory()) continue;
      const childDepth = depth + 1;
      if (childDepth > RUNTIME_SKILLS_CACHE_WALK_MAX_DEPTH) {
        aborted = true;
        return;
      }
      enqueue(handle, async () => {
        const childHandle = openChildHandle(handle, entry.name);
        if (childHandle === null) return;
        try {
          await scanEntryDirectory(childHandle, nodeIndex, childPath, childDepth);
        } finally {
          releaseHandle(childHandle);
        }
      });
    }
  };

  const rootHandle: CacheDirectoryHandle = { fd: rootFd, refs: 0, owned: false };
  enqueue(rootHandle, () => scanContainer(rootHandle, '', 0));
  await runner.run();
  if (aborted) return null;

  const entries: Array<CacheEntry | undefined> = [];
  for (let index = nodes.length - 1; index >= 0; index--) {
    const node = nodes[index];
    if (node === undefined) continue;
    const size = node.directory ? node.childSize : node.size;
    let mtimeMs = node.mtimeMs;
    if (node.directory && node.hasChildren) mtimeMs = node.childMtimeMs;
    if (node.parent === null) {
      entries[index] = { path: node.path, size, mtimeMs };
      continue;
    }
    const parent = nodes[node.parent];
    if (parent === undefined) continue;
    parent.hasChildren = true;
    parent.childSize += size;
    if (mtimeMs > parent.childMtimeMs) parent.childMtimeMs = mtimeMs;
  }
  return rootNodes.flatMap(index => {
    const entry = entries[index];
    return entry === undefined ? [] : [entry];
  });
}

async function removeCacheEntry(rootFd: number, entryPath: string): Promise<void> {
  await removeTrustedPathAt(rootFd, entryPath);
}

function maybeReleaseCacheRootState(root: string, state: CacheRootState): void {
  if (cacheRootStates.get(root) !== state) return;
  if (
    state.active === 0 &&
    state.maintenance === undefined &&
    state.invalidation === undefined &&
    state.blockedWaiters.length === 0
  ) {
    cacheRootStates.delete(root);
  }
}

async function prunePnpmCache(
  root: string,
  maxBytes: number,
  ttlMs: number,
  ownedFd: number
): Promise<void> {
  const isActive = () => (cacheRootStates.get(root)?.active ?? 0) > 0;
  try {
    if (isActive()) return;
    let entries = await collectCacheEntries(ownedFd);
    if (entries === null) return;
    const cutoff = Date.now() - ttlMs;
    const expired = entries.filter(entry => entry.mtimeMs < cutoff);
    for (const entry of expired) {
      if (isActive()) return;
      await removeCacheEntry(ownedFd, entry.path);
    }
    if (expired.length > 0) {
      const expiredPaths = new Set(expired.map(entry => entry.path));
      entries = entries.filter(entry => !expiredPaths.has(entry.path));
    }
    let totalBytes = entries.reduce((total, entry) => total + entry.size, 0);
    if (totalBytes <= maxBytes) return;
    entries.sort((left, right) => left.mtimeMs - right.mtimeMs);
    for (const entry of entries) {
      if (isActive()) return;
      await removeCacheEntry(ownedFd, entry.path);
      totalBytes -= entry.size;
      if (totalBytes <= maxBytes) return;
    }
  } finally {
    closePinnedDescriptor(ownedFd);
  }
}

function releasePnpmCache(root: string, maxBytes: number, ttlMs: number, rootFd?: number): void {
  const state = cacheRootStates.get(root);
  if (state === undefined) return;
  if (state.active > 0) state.active--;
  if (state.active > 0) return;
  notifyIdleWaiters(state);
  if (state.invalidation !== undefined || state.maintenance !== undefined) return;
  let ownedFd: number | undefined;
  try {
    if (rootFd !== undefined) {
      ownedFd = duplicatePinnedDirectory(rootFd);
      const lexical = fsSync.lstatSync(root);
      if (!lexical.isDirectory()) throw new Error('Cache root is not a directory');
      const pinned = fsSync.fstatSync(ownedFd);
      if (lexical.dev !== pinned.dev || lexical.ino !== pinned.ino) {
        throw new Error('Cache root identity changed');
      }
    } else {
      ownedFd = fsSync.openSync(root, pinnedDirectoryOpenFlags());
    }
  } catch {
    if (ownedFd !== undefined) closePinnedDescriptor(ownedFd);
    maybeReleaseCacheRootState(root, state);
    return;
  }
  const maintenance = prunePnpmCache(root, maxBytes, ttlMs, ownedFd)
    .catch(() => undefined)
    .finally(() => {
      if (state.maintenance === maintenance) state.maintenance = undefined;
      wakeBlockedWaiters(state);
      maybeReleaseCacheRootState(root, state);
    });
  state.maintenance = maintenance;
}

/** Drop the shared pnpm dlx cache used by remote runtime skill installations. */
export async function invalidateRuntimeSkillsPnpmCache(cacheDir: string): Promise<void> {
  const root = path.resolve(cacheDir);
  for (;;) {
    const state = cacheRootState(root);
    if (state.invalidation !== undefined || state.maintenance !== undefined) {
      await waitForUnblocked(state, undefined);
      continue;
    }
    const invalidation = Promise.withResolvers<void>();
    state.invalidation = invalidation.promise;
    try {
      while (state.active > 0) await waitForCacheIdle(state);
      await fs.rm(root, { recursive: true, force: true });
    } finally {
      state.invalidation = undefined;
      wakeBlockedWaiters(state);
      maybeReleaseCacheRootState(root, state);
      invalidation.resolve();
    }
    return;
  }
}

async function writeBundledSkill(
  skill: Extract<RuntimeSkillInput, { rawMarkdown: string }>,
  skillDir: string
): Promise<void> {
  await fs.mkdir(skillDir, { recursive: true });
  const manifestPath = path.join(skillDir, 'SKILL.md');
  await fs.writeFile(manifestPath, skill.rawMarkdown);
  for (const [relativePath, content] of Object.entries(skill.files ?? {})) {
    const targetPath = path.join(skillDir, relativePath);
    if (targetPath === manifestPath) continue;
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(targetPath, content);
  }
}

function writeBundledSkillFileAt(
  parentFd: number,
  segments: readonly string[],
  content: string,
  lexicalParent: string
): void {
  let currentFd = parentFd;
  let owns = false;
  let currentPath = lexicalParent;
  const filename = segments.at(-1);
  if (filename === undefined) throw new Error('Missing skill file name');
  try {
    for (const segment of segments.slice(0, -1)) {
      const next = ensureTrustedChildDirectory(currentFd, segment, {
        lexicalParent: currentPath,
      });
      if (owns) closePinnedDescriptor(currentFd);
      currentFd = next;
      owns = true;
      currentPath = path.join(currentPath, segment);
    }
    writeTrustedFileAt(currentFd, filename, content, {
      createMode: 0o644,
      lexicalParent: currentPath,
    });
  } finally {
    if (owns) closePinnedDescriptor(currentFd);
  }
}

function writeBundledSkillPinned(
  skillsFd: number,
  skillName: string,
  lexicalSkills: string,
  skill: Extract<RuntimeSkillInput, { rawMarkdown: string }>
): void {
  const skillFd = ensureTrustedChildDirectory(skillsFd, skillName, {
    lexicalParent: lexicalSkills,
  });
  try {
    const skillPath = path.join(lexicalSkills, skillName);
    writeTrustedFileAt(skillFd, 'SKILL.md', skill.rawMarkdown, {
      createMode: 0o644,
      lexicalParent: skillPath,
    });
    for (const [relativePath, content] of Object.entries(skill.files ?? {})) {
      if (relativePath.toLowerCase() === 'skill.md') continue;
      writeBundledSkillFileAt(skillFd, relativePath.split('/'), content, skillPath);
    }
  } finally {
    closePinnedDescriptor(skillFd);
  }
}

type SkillInstallTarget =
  | { kind: 'path'; skillDir: string }
  | { kind: 'fd'; skillsFd: number; skillName: string };

type InstalledSkillDirectory = {
  parentFd: number;
  skillFd: number;
};

function openInstalledSkillDirectory(
  installerHomeFd: number,
  installerHome: string,
  skillName: string
): InstalledSkillDirectory | null {
  const agentsFd = openTrustedChildDirectory(installerHomeFd, '.agents', {
    lexicalParent: installerHome,
  });
  if (agentsFd === null) return null;
  try {
    const agentsPath = path.join(installerHome, '.agents');
    const parentFd = openTrustedChildDirectory(agentsFd, 'skills', {
      lexicalParent: agentsPath,
    });
    if (parentFd === null) return null;
    try {
      const skillFd = openTrustedChildDirectory(parentFd, skillName, {
        lexicalParent: path.join(agentsPath, 'skills'),
      });
      if (skillFd === null) {
        closePinnedDescriptor(parentFd);
        return null;
      }
      return { parentFd, skillFd };
    } catch (error) {
      closePinnedDescriptor(parentFd);
      throw error;
    }
  } finally {
    closePinnedDescriptor(agentsFd);
  }
}

async function installPinnedSkillDirectory(
  installed: InstalledSkillDirectory,
  sourceName: string,
  skillsFd: number,
  skillName: string
): Promise<void> {
  await removeTrustedEntryAt(skillsFd, skillName);
  try {
    renameTrustedEntryAt(installed.parentFd, sourceName, skillsFd, skillName);
    return;
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EXDEV')) throw error;
  }
  copyTrustedDirectoryAt(installed.skillFd, skillsFd, skillName);
}

async function installSkillsShSkill(
  installerHome: string,
  installerHomeFd: number,
  cacheRoot: string,
  cacheTtlMs: number,
  target: SkillInstallTarget,
  source: string,
  name: string,
  options: RuntimeSkillInstallOptions,
  signal: AbortSignal,
  deadlineSignal: AbortSignal,
  batchAbortSignal: AbortSignal
): Promise<void> {
  const networkEnv: NodeJS.ProcessEnv = {};
  for (const key of [
    'NODE_EXTRA_CA_CERTS',
    'SSL_CERT_FILE',
    'CURL_CA_BUNDLE',
    'GIT_SSL_CAINFO',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'no_proxy',
  ]) {
    if (process.env[key] !== undefined) networkEnv[key] = process.env[key];
  }
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      signal.throwIfAborted();
      await removeTrustedPathAt(installerHomeFd, path.join('.agents', 'skills', name));
      options.onProgress?.(`Installing skills.sh skill ${source}@${name} (attempt ${attempt}/2)`);
      const result = await (options.run ?? runProcess)(
        'pnpm',
        [
          'dlx',
          'skills@1.7.4',
          'add',
          source,
          '--skill',
          name,
          '--global',
          '--agent',
          'kilo',
          '--copy',
          '--yes',
        ],
        {
          cwd: installerHome,
          inheritEnv: false,
          env: {
            ...networkEnv,
            PATH: process.env.PATH,
            HOME: installerHome,
            XDG_CONFIG_HOME: path.join(installerHome, '.config'),
            XDG_CACHE_HOME: cacheRoot,
            pnpm_config_cache_dir: path.join(cacheRoot, 'pnpm-cache'),
            pnpm_config_store_dir: path.join(cacheRoot, 'pnpm-store'),
            // pnpm measures dlx-cache-max-age in minutes.
            pnpm_config_dlx_cache_max_age: String(Math.floor(cacheTtlMs / 60_000)),
            CI: '1',
            DISABLE_TELEMETRY: '1',
            ...HARDENED_GIT_ENV,
          },
          timeoutMs: 60_000,
          maxOutputBytes: 8_192,
          signal,
        }
      );
      signal.throwIfAborted();
      if (result.exitCode !== 0) {
        if (attempt < 2) continue;
        throw workspaceBootstrapError(
          result.terminationReason ? 'setup_command_timeout' : 'setup_command_failed',
          `Failed to install skills.sh skill ${source}@${name}: ${createSafeProcessDiagnostic(result)}`
        );
      }
      // skills@1.7.4 treats Kilo as a universal agent and installs to ~/.agents/skills.
      const installed = path.join(installerHome, '.agents', 'skills', name);
      const directory = openInstalledSkillDirectory(installerHomeFd, installerHome, name);
      if (directory === null) {
        throw workspaceBootstrapError(
          'setup_command_failed',
          `skills.sh skill ${source}@${name} did not install a SKILL.md`,
          undefined,
          false
        );
      }
      try {
        let hasManifest = false;
        try {
          const manifestFd = openTrustedFileAt(directory.skillFd, 'SKILL.md', {
            mode: 'read',
            lexicalParent: installed,
          });
          try {
            const manifest = fsSync.fstatSync(manifestFd);
            hasManifest = manifest.isFile() && manifest.size > 0;
          } finally {
            closePinnedDescriptor(manifestFd);
          }
        } catch {
          hasManifest = false;
        }
        if (!hasManifest) {
          throw workspaceBootstrapError(
            'setup_command_failed',
            `skills.sh skill ${source}@${name} did not install a SKILL.md`,
            undefined,
            false
          );
        }
        if (target.kind === 'path') {
          await fs.cp(installed, target.skillDir, { recursive: true });
        } else {
          await installPinnedSkillDirectory(directory, name, target.skillsFd, target.skillName);
        }
      } finally {
        closePinnedDescriptor(directory.skillFd);
        closePinnedDescriptor(directory.parentFd);
      }
      return;
    }
  } catch (error) {
    if (options.signal?.aborted) options.signal.throwIfAborted();
    if (deadlineSignal.aborted && !batchAbortSignal.aborted) {
      options.onProgress?.(
        `Failed to install skills.sh skill ${source}@${name}: installation timed out`
      );
      throw workspaceBootstrapError(
        'setup_command_timeout',
        `skills.sh installation timed out while installing ${source}@${name}`
      );
    }
    if (batchAbortSignal.aborted) throw error;
    options.onProgress?.(`Failed to install skills.sh skill ${source}@${name}`);
    throw error;
  }
}

/** Write validated skills under a session-owned home. */
export async function writeRuntimeSkills(
  home: string,
  skills: readonly RuntimeSkillInput[] = [],
  options: RuntimeSkillInstallOptions = {}
): Promise<void> {
  if (!skills.length) return;
  // Session and ready payloads can carry companion paths this writer filters;
  // the control-plane request schema applies the same rule earlier.
  const validated = RuntimeSkillsSchema.parse(
    skills.map(skill => ({
      ...skill,
      ...(!('files' in skill) || skill.files === undefined
        ? {}
        : { files: acceptedRuntimeSkillFiles(skill.files).accepted }),
    }))
  );
  const baseDir = path.join(home, '.kilocode', 'skills');
  const timeoutSignal = AbortSignal.timeout(180_000);
  const deadlineSignal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;
  const batchAbort = new AbortController();
  const processSignal = AbortSignal.any([deadlineSignal, batchAbort.signal]);
  const throwIfAborted = () => {
    options.signal?.throwIfAborted();
    if (deadlineSignal.aborted) {
      throw workspaceBootstrapError(
        'setup_command_timeout',
        'Runtime skills installation timed out'
      );
    }
  };

  // Group by skill name so same-name replacements stay sequential while distinct
  // installs can run through the bounded worker pool.
  const groups = new Map<
    string,
    { name: string; skills: RuntimeSkillInput[]; hasRemote: boolean }
  >();
  for (const skill of validated) {
    let group = groups.get(skill.name);
    if (group === undefined) {
      group = { name: skill.name, skills: [], hasRemote: false };
      groups.set(skill.name, group);
    }
    group.skills.push(skill);
    if (skill.source !== undefined) group.hasRemote = true;
  }
  const orderedGroups = [...groups.values()];
  const remoteGroups = orderedGroups.filter(group => group.hasRemote);
  const bundledGroups = orderedGroups.filter(group => !group.hasRemote);

  const cacheRoot = resolvePnpmCacheDir(home, options);
  const cacheMaxBytes = Math.max(
    0,
    options.pnpmCacheMaxBytes ?? RUNTIME_SKILLS_PNPM_CACHE_MAX_BYTES
  );
  const cacheTtlMs = Math.max(0, options.pnpmCacheTtlMs ?? RUNTIME_SKILLS_PNPM_CACHE_TTL_MS);
  let batchRoot: string | undefined;
  let batchRootFd: number | null = null;
  let cacheAcquired = false;
  let skillsFd: number | null = null;
  const remoteState: { failure?: unknown; failed: boolean } = { failed: false };

  const writeBundledGroup = async (group: {
    name: string;
    skills: RuntimeSkillInput[];
  }): Promise<void> => {
    const skillDir = path.join(baseDir, group.name);
    for (const skill of group.skills) {
      throwIfAborted();
      if (remoteState.failed) throw remoteState.failure;
      if (skill.source !== undefined) continue;
      if (skillsFd !== null) {
        writeBundledSkillPinned(skillsFd, group.name, baseDir, skill);
      } else {
        await writeBundledSkill(skill, skillDir);
      }
    }
  };

  const runRemoteGroup = async (
    root: string,
    rootFd: number,
    group: { name: string; skills: RuntimeSkillInput[] }
  ): Promise<void> => {
    const skillDir = path.join(baseDir, group.name);
    for (const skill of group.skills) {
      throwIfAborted();
      if (batchAbort.signal.aborted) batchAbort.signal.throwIfAborted();
      if (skill.source === undefined) {
        if (skillsFd !== null) {
          writeBundledSkillPinned(skillsFd, group.name, baseDir, skill);
        } else {
          await writeBundledSkill(skill, skillDir);
        }
        continue;
      }
      const installerHome = await fs.mkdtemp(path.join(root, 'skill-'));
      const installerHomeFd = openTrustedChildDirectory(rootFd, path.basename(installerHome), {
        lexicalParent: root,
      });
      if (installerHomeFd === null) {
        throw Object.assign(new Error(`Missing installer directory ${installerHome}`), {
          code: 'ENOENT',
        });
      }
      try {
        const target: SkillInstallTarget =
          skillsFd !== null
            ? { kind: 'fd', skillsFd, skillName: group.name }
            : { kind: 'path', skillDir };
        await installSkillsShSkill(
          installerHome,
          installerHomeFd,
          cacheRoot,
          cacheTtlMs,
          target,
          skill.source,
          skill.name,
          options,
          processSignal,
          deadlineSignal,
          batchAbort.signal
        );
      } finally {
        closePinnedDescriptor(installerHomeFd);
      }
    }
  };

  const runRemoteGroups = async (root: string, rootFd: number): Promise<void> => {
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (!remoteState.failed && !deadlineSignal.aborted) {
        const index = nextIndex++;
        if (index >= remoteGroups.length) return;
        try {
          await runRemoteGroup(root, rootFd, remoteGroups[index]);
        } catch (error) {
          if (!remoteState.failed) {
            remoteState.failed = true;
            remoteState.failure = error;
            batchAbort.abort(error);
          }
          return;
        }
      }
    };
    const workerCount = Math.min(MAX_CONCURRENT_REMOTE_SKILL_INSTALLS, remoteGroups.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  };

  if (options.homeFd !== undefined) {
    const kilocodeFd = ensureTrustedChildDirectory(options.homeFd, '.kilocode', {
      lexicalParent: home,
    });
    try {
      skillsFd = ensureTrustedChildDirectory(kilocodeFd, 'skills', {
        lexicalParent: path.join(home, '.kilocode'),
      });
    } finally {
      closePinnedDescriptor(kilocodeFd);
    }
  }

  let failure: unknown;
  let hasFailure = false;
  let remoteCompletion: Promise<void> = Promise.resolve();
  try {
    throwIfAborted();
    if (remoteGroups.length > 0) {
      await acquirePnpmCache(cacheRoot, processSignal).catch((error: unknown) => {
        throwIfAborted();
        throw error;
      });
      cacheAcquired = true;
      throwIfAborted();
      if (options.pnpmCacheFd === undefined) await fs.mkdir(cacheRoot, { recursive: true });
      batchRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'profile-skills-'));
      const rootFd = fsSync.openSync(batchRoot, pinnedDirectoryOpenFlags());
      batchRootFd = rootFd;
      remoteCompletion = runRemoteGroups(batchRoot, rootFd);
    }
    for (const group of bundledGroups) {
      await writeBundledGroup(group);
    }
    await remoteCompletion;
    if (remoteState.failed) throw remoteState.failure;
    throwIfAborted();
  } catch (error) {
    batchAbort.abort(error);
    failure = error;
    hasFailure = true;
  } finally {
    let cleanupFailure: unknown;
    let hasCleanupFailure = false;
    const recordCleanupFailure = (error: unknown): void => {
      if (hasCleanupFailure) return;
      cleanupFailure = error;
      hasCleanupFailure = true;
    };
    try {
      await remoteCompletion.catch(() => undefined);
      if (batchRoot !== undefined) {
        try {
          await fs.rm(batchRoot, { recursive: true, force: true });
        } catch (error) {
          recordCleanupFailure(error);
        }
      }
    } finally {
      try {
        if (cacheAcquired) {
          // Cache maintenance is best-effort and runs after the batch releases
          // the cache on both success and failure.
          try {
            releasePnpmCache(cacheRoot, cacheMaxBytes, cacheTtlMs, options.pnpmCacheFd);
          } catch (error) {
            recordCleanupFailure(error);
          }
        }
      } finally {
        if (batchRootFd !== null) closePinnedDescriptor(batchRootFd);
        if (skillsFd !== null) closePinnedDescriptor(skillsFd);
      }
    }
    if (!hasFailure && hasCleanupFailure) {
      failure = cleanupFailure;
      hasFailure = true;
    }
  }
  if (hasFailure) throw failure;
}
