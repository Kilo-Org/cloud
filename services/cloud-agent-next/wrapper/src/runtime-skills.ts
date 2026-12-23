import fsSync from 'node:fs';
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
  openTrustedChildDirectory,
  openTrustedFileAt,
  pinnedDirectoryOpenFlags,
  removeTrustedEntryAt,
  removeTrustedPathAt,
  renameTrustedEntryAt,
  writeTrustedFileAt,
} from './control-plane/sandbox-files.js';
import { createSafeProcessDiagnostic, runProcess } from './utils.js';
import { workspaceBootstrapError } from './bootstrap-error.js';

export const MAX_CONCURRENT_REMOTE_SKILL_INSTALLS = 4;
export const RUNTIME_SKILLS_PNPM_CACHE_MAX_BYTES = 256 * 1024 * 1024;
export const RUNTIME_SKILLS_PNPM_CACHE_TTL_MS = 24 * 60 * 60 * 1_000;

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
};

type CacheEntry = {
  path: string;
  size: number;
  mtimeMs: number;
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
    state = { active: 0, idleWaiters: [] };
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

function waitForPromiseOrAbort(
  promise: Promise<void>,
  signal: AbortSignal | undefined
): Promise<void> {
  if (signal === undefined) return promise;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

async function acquirePnpmCache(root: string, signal?: AbortSignal): Promise<void> {
  for (;;) {
    signal?.throwIfAborted();
    const state = cacheRootState(root);
    if (state.invalidation !== undefined) {
      await waitForPromiseOrAbort(
        state.invalidation.catch(() => undefined),
        signal
      );
      continue;
    }
    if (state.maintenance !== undefined) {
      await waitForPromiseOrAbort(
        state.maintenance.catch(() => undefined),
        signal
      );
      continue;
    }
    signal?.throwIfAborted();
    state.active++;
    return;
  }
}

async function measureCacheEntry(entryPath: string): Promise<CacheEntry | undefined> {
  const info = await fs.lstat(entryPath).catch(() => undefined);
  if (info === undefined) return undefined;
  if (!info.isDirectory()) {
    return { path: entryPath, size: info.size, mtimeMs: info.mtimeMs };
  }
  let size = 0;
  let mtimeMs = 0;
  let hasChildren = false;
  const children = await fs.readdir(entryPath, { withFileTypes: true }).catch(() => undefined);
  if (children !== undefined) {
    for (const child of children) {
      const entry = await measureCacheEntry(path.join(entryPath, child.name));
      if (entry === undefined) continue;
      hasChildren = true;
      size += entry.size;
      if (entry.mtimeMs > mtimeMs) mtimeMs = entry.mtimeMs;
    }
  }
  return { path: entryPath, size, mtimeMs: hasChildren ? mtimeMs : info.mtimeMs };
}

// Only container directories are traversed; every other child (a whole dlx
// entry, the pnpm store, or a standalone cache file) is pruned atomically so
// pnpm never observes a partially removed dlx tree or store entry.
function isCacheContainer(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === 'pnpm-cache' || relative === path.join('pnpm-cache', 'dlx');
}

async function collectCacheEntries(root: string): Promise<CacheEntry[]> {
  const entries: CacheEntry[] = [];
  const collect = async (directory: string): Promise<void> => {
    const children = await fs.readdir(directory, { withFileTypes: true }).catch(() => undefined);
    if (children === undefined) return;
    for (const child of children) {
      const fullPath = path.join(directory, child.name);
      const info = await fs.lstat(fullPath).catch(() => undefined);
      if (info === undefined) continue;
      if (info.isDirectory() && isCacheContainer(root, fullPath)) {
        await collect(fullPath);
        continue;
      }
      const entry = await measureCacheEntry(fullPath);
      if (entry !== undefined) entries.push(entry);
    }
  };
  await collect(root);
  return entries;
}

async function removeCacheEntry(
  root: string,
  rootFd: number | undefined,
  entryPath: string
): Promise<void> {
  if (rootFd === undefined) {
    await fs.rm(entryPath, { recursive: true, force: true });
    return;
  }
  removeTrustedPathAt(rootFd, path.relative(root, entryPath));
}

async function prunePnpmCache(
  root: string,
  maxBytes: number,
  ttlMs: number,
  rootFd?: number
): Promise<void> {
  const isActive = () => (cacheRootStates.get(root)?.active ?? 0) > 0;
  if (isActive()) return;
  let ownedFd: number | undefined;
  try {
    if (rootFd !== undefined) {
      try {
        ownedFd = duplicatePinnedDirectory(rootFd);
        const lexical = fsSync.statSync(root);
        const pinned = fsSync.fstatSync(ownedFd);
        if (lexical.dev !== pinned.dev || lexical.ino !== pinned.ino) return;
      } catch {
        return;
      }
    }
    let entries = await collectCacheEntries(root);
    const cutoff = Date.now() - ttlMs;
    const expired = entries.filter(entry => entry.mtimeMs < cutoff);
    for (const entry of expired) {
      if (isActive()) return;
      await removeCacheEntry(root, ownedFd, entry.path);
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
      await removeCacheEntry(root, ownedFd, entry.path);
      totalBytes -= entry.size;
      if (totalBytes <= maxBytes) return;
    }
  } finally {
    if (ownedFd !== undefined) closePinnedDescriptor(ownedFd);
  }
}

async function releasePnpmCache(
  root: string,
  maxBytes: number,
  ttlMs: number,
  wait: boolean,
  rootFd?: number
): Promise<void> {
  const state = cacheRootStates.get(root);
  if (state === undefined) return;
  if (state.active > 0) state.active--;
  if (state.active > 0) return;
  notifyIdleWaiters(state);
  if (state.invalidation !== undefined || state.maintenance !== undefined) return;
  const maintenance = prunePnpmCache(root, maxBytes, ttlMs, rootFd)
    .catch(() => undefined)
    .finally(() => {
      if (state.maintenance === maintenance) state.maintenance = undefined;
      if (cacheRootStates.get(root) !== state) return;
      if (
        state.active === 0 &&
        state.maintenance === undefined &&
        state.invalidation === undefined
      ) {
        cacheRootStates.delete(root);
      }
    });
  state.maintenance = maintenance;
  if (wait) await maintenance;
}

/** Drop the shared pnpm dlx cache used by remote runtime skill installations. */
export async function invalidateRuntimeSkillsPnpmCache(cacheDir: string): Promise<void> {
  const root = path.resolve(cacheDir);
  for (;;) {
    const state = cacheRootState(root);
    if (state.invalidation !== undefined) {
      await state.invalidation.catch(() => undefined);
      continue;
    }
    if (state.maintenance !== undefined) {
      await state.maintenance.catch(() => undefined);
      continue;
    }
    const invalidation = Promise.withResolvers<void>();
    state.invalidation = invalidation.promise;
    try {
      while (state.active > 0) await waitForCacheIdle(state);
      await fs.rm(root, { recursive: true, force: true });
    } finally {
      state.invalidation = undefined;
      if (
        cacheRootStates.get(root) === state &&
        state.active === 0 &&
        state.maintenance === undefined &&
        state.invalidation === undefined
      ) {
        cacheRootStates.delete(root);
      }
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

function installPinnedSkillDirectory(
  installed: InstalledSkillDirectory,
  sourceName: string,
  skillsFd: number,
  skillName: string
): void {
  removeTrustedEntryAt(skillsFd, skillName);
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
      removeTrustedPathAt(installerHomeFd, path.join('.agents', 'skills', name));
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
            GIT_TERMINAL_PROMPT: '0',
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
          installPinnedSkillDirectory(directory, name, target.skillsFd, target.skillName);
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
  let completed = false;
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
    completed = true;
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
          // Prune in the background on failures so abort/error propagation is not
          // delayed by cache maintenance; successful batches wait for the result.
          try {
            await releasePnpmCache(
              cacheRoot,
              cacheMaxBytes,
              cacheTtlMs,
              completed,
              options.pnpmCacheFd
            );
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
