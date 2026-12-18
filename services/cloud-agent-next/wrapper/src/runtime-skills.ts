import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  acceptedRuntimeSkillFiles,
  RuntimeSkillsSchema,
  type RuntimeSkillInput,
} from '../../src/shared/runtime-profile.js';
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

async function prunePnpmCache(root: string, maxBytes: number, ttlMs: number): Promise<void> {
  const isActive = () => (cacheRootStates.get(root)?.active ?? 0) > 0;
  if (isActive()) return;
  let entries = await collectCacheEntries(root);
  const cutoff = Date.now() - ttlMs;
  const expired = entries.filter(entry => entry.mtimeMs < cutoff);
  for (const entry of expired) {
    if (isActive()) return;
    await fs.rm(entry.path, { recursive: true, force: true });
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
    await fs.rm(entry.path, { recursive: true, force: true });
    totalBytes -= entry.size;
    if (totalBytes <= maxBytes) return;
  }
}

async function releasePnpmCache(
  root: string,
  maxBytes: number,
  ttlMs: number,
  wait: boolean
): Promise<void> {
  const state = cacheRootStates.get(root);
  if (state === undefined) return;
  if (state.active > 0) state.active--;
  if (state.active > 0) return;
  notifyIdleWaiters(state);
  if (state.invalidation !== undefined || state.maintenance !== undefined) return;
  const maintenance = prunePnpmCache(root, maxBytes, ttlMs)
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

async function installSkillsShSkill(
  installerHome: string,
  cacheRoot: string,
  cacheTtlMs: number,
  skillDir: string,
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
      await fs.rm(path.join(installerHome, '.agents', 'skills', name), {
        recursive: true,
        force: true,
      });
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
      const manifest = await fs.stat(path.join(installed, 'SKILL.md')).catch(() => undefined);
      if (!manifest?.isFile() || manifest.size === 0) {
        throw workspaceBootstrapError(
          'setup_command_failed',
          `skills.sh skill ${source}@${name} did not install a SKILL.md`,
          undefined,
          false
        );
      }
      await fs.cp(installed, skillDir, { recursive: true });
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
  let cacheAcquired = false;
  let completed = false;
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
      await writeBundledSkill(skill, skillDir);
    }
  };

  const runRemoteGroup = async (
    root: string,
    group: { name: string; skills: RuntimeSkillInput[] }
  ): Promise<void> => {
    const skillDir = path.join(baseDir, group.name);
    for (const skill of group.skills) {
      throwIfAborted();
      if (batchAbort.signal.aborted) batchAbort.signal.throwIfAborted();
      if (skill.source === undefined) {
        await writeBundledSkill(skill, skillDir);
        continue;
      }
      const installerHome = await fs.mkdtemp(path.join(root, 'skill-'));
      await installSkillsShSkill(
        installerHome,
        cacheRoot,
        cacheTtlMs,
        skillDir,
        skill.source,
        skill.name,
        options,
        processSignal,
        deadlineSignal,
        batchAbort.signal
      );
    }
  };

  const runRemoteGroups = async (root: string): Promise<void> => {
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (!remoteState.failed && !deadlineSignal.aborted) {
        const index = nextIndex++;
        if (index >= remoteGroups.length) return;
        try {
          await runRemoteGroup(root, remoteGroups[index]);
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
      await fs.mkdir(cacheRoot, { recursive: true });
      batchRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'profile-skills-'));
      remoteCompletion = runRemoteGroups(batchRoot);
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
    await remoteCompletion.catch(() => undefined);
    throw error;
  } finally {
    await remoteCompletion.catch(() => undefined);
    if (batchRoot !== undefined) {
      await fs.rm(batchRoot, { recursive: true, force: true });
    }
    if (cacheAcquired) {
      // Prune in the background on failures so abort/error propagation is not
      // delayed by cache maintenance; successful batches wait for the result.
      await releasePnpmCache(cacheRoot, cacheMaxBytes, cacheTtlMs, completed);
    }
  }
}
