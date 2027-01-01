import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  awsStackProxyEnvFilePathSchema,
  awsStackProxyEnvKeySchemas,
} from '@kilocode/worker-utils/aws-stack-proxy';
import { isEntrypoint } from './entrypoint.js';
import { createInstanceRole, createProxyControlAws } from './proxy-aws.js';
import {
  MAX_RELEASE_BYTES,
  createProxyReleaseVerifier,
  parseProxyReleaseManifest,
  verifyProxyReleaseDigests,
  verifyProxyReleaseSignature,
  type ProxyReleaseVerifier,
  type ProxyReleaseVerifierOptions,
  type ReleaseKeySet,
} from './proxy-release.js';
import { DEFAULT_READY_FILE, DEFAULT_STATE_DIR } from './proxy-paths.js';

export { canonicalProxyReleasePayload, verifyProxyReleaseSignature } from './proxy-release.js';
export type { ProxyReleaseManifest, ReleaseKeySet } from './proxy-release.js';
export { DEFAULT_READY_FILE, DEFAULT_STATE_DIR };

const execFileAsync = promisify(execFile);

export const DEFAULT_KEYS_FILE = '/opt/kilo/proxy/release-keys.json';
export const DEFAULT_UPDATE_INTERVAL_MS = 60_000;
const DEFAULT_UPDATER_CACHE_MAX_ENTRIES = 8;
const DEFAULT_UPDATER_CACHE_TTL_MS = 15 * 60_000;
const keyIdSchema = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);

export const proxyReleaseManifestSchema = z.unknown().transform((value, ctx) => {
  try {
    return parseProxyReleaseManifest(value);
  } catch (error) {
    ctx.addIssue({
      code: 'custom',
      message: error instanceof Error ? error.message : 'Invalid proxy release manifest',
    });
    return z.NEVER;
  }
});

export const releaseKeySetSchema = z.record(keyIdSchema, z.string().min(1));

const pendingActivationSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('release'),
    version: z.string().min(1),
    sha256: z.string().min(1),
    target: z.string().min(1),
    rollbackTarget: z.string().min(1).nullable(),
  }),
  z.object({
    kind: z.literal('baked'),
    rollbackTarget: z.string().min(1).nullable(),
  }),
]);
type PendingActivation = z.infer<typeof pendingActivationSchema>;

export type ProxyUpdateResult =
  | { status: 'baked' }
  | { status: 'reverted_to_baked' }
  | { status: 'up_to_date'; version: string; sha256: string }
  | { status: 'skipped_failed'; sha256: string }
  | { status: 'updated'; version: string; sha256: string }
  | { status: 'rolled_back'; version: string; sha256: string };

export interface ProxyUpdaterCacheStats {
  manifestParses: number;
  signatureVerifications: number;
  digestVerifications: number;
}

export interface ProxyUpdaterCacheOptions {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
  verifier?: ProxyReleaseVerifier;
  verifierOptions?: ProxyReleaseVerifierOptions;
}

export interface ProxyUpdaterCache {
  readonly verifier: ProxyReleaseVerifier;
  readonly stats: ProxyUpdaterCacheStats;
  invalidate(stateDir?: string): void;
}

interface FileStamp {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

type CachedVerifiedState =
  | {
      kind: 'up_to_date';
      raw: string;
      keys: ReleaseKeySet;
      expiresAt: number;
      version: string;
      sha256: string;
      currentTarget: string;
      scriptStamp: FileStamp;
    }
  | {
      kind: 'skipped_failed';
      raw: string;
      keys: ReleaseKeySet;
      expiresAt: number;
      sha256: string;
      failedStamp: FileStamp;
    };

type CacheEntryInput =
  | Omit<Extract<CachedVerifiedState, { kind: 'up_to_date' }>, 'expiresAt'>
  | Omit<Extract<CachedVerifiedState, { kind: 'skipped_failed' }>, 'expiresAt'>;

interface ProxyUpdaterCacheInternals {
  entries: Map<string, CachedVerifiedState>;
  maxEntries: number;
  ttlMs: number;
  now: () => number;
}

const cacheInternals = Symbol('proxyUpdaterCache');
type InternalProxyUpdaterCache = ProxyUpdaterCache & {
  [cacheInternals]: ProxyUpdaterCacheInternals;
};

export function createProxyUpdaterCache(options: ProxyUpdaterCacheOptions = {}): ProxyUpdaterCache {
  const maxEntries = Math.max(
    0,
    Math.floor(options.maxEntries ?? DEFAULT_UPDATER_CACHE_MAX_ENTRIES)
  );
  const ttlMs = options.ttlMs ?? DEFAULT_UPDATER_CACHE_TTL_MS;
  const now = options.now ?? Date.now;
  const verifier =
    options.verifier ??
    createProxyReleaseVerifier({
      ...(options.now ? { now: options.now } : {}),
      ...options.verifierOptions,
    });
  const entries = new Map<string, CachedVerifiedState>();
  const stats: ProxyUpdaterCacheStats = {
    manifestParses: 0,
    signatureVerifications: 0,
    digestVerifications: 0,
  };
  const cache: InternalProxyUpdaterCache = {
    verifier,
    stats,
    invalidate(stateDir?: string) {
      if (stateDir === undefined) entries.clear();
      else entries.delete(stateDir);
    },
    [cacheInternals]: { entries, maxEntries, ttlMs, now },
  };
  return cache;
}

export interface ProxyUpdaterDeps {
  stateDir: string;
  readyFile: string;
  keys: ReleaseKeySet;
  readReleaseParameter: (signal?: AbortSignal) => Promise<string | undefined>;
  downloadBytes: (url: string, signal?: AbortSignal) => Promise<Uint8Array>;
  checkSyntax: (filePath: string) => Promise<void>;
  restartProxy: () => Promise<void>;
  hasReadyMarker?: (path: string) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  readyTimeoutMs?: number;
  cache?: ProxyUpdaterCache;
}

async function readOptionalFile(path: string): Promise<string | undefined> {
  try {
    return (await readFile(path, 'utf8')).trim();
  } catch {
    return undefined;
  }
}

async function statFileStamp(path: string): Promise<FileStamp | undefined> {
  try {
    const info = await stat(path, { bigint: true });
    return {
      dev: info.dev,
      ino: info.ino,
      size: info.size,
      mtimeNs: info.mtimeNs,
      ctimeNs: info.ctimeNs,
    };
  } catch {
    return undefined;
  }
}

function fileStampsEqual(left: FileStamp, right: FileStamp) {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

async function readSymlinkTarget(path: string): Promise<string | undefined> {
  try {
    return await readlink(path);
  } catch {
    return undefined;
  }
}

async function atomicSymlink(linkPath: string, target: string) {
  const tmp = `${linkPath}.tmp-${process.pid}-${Date.now()}`;
  await rm(tmp, { force: true });
  await symlink(target, tmp);
  await rename(tmp, linkPath);
}

async function syncDirectory(directory: string) {
  const dirHandle = await open(directory, 'r').catch(() => undefined);
  if (dirHandle) {
    await dirHandle.sync().catch(() => {});
    await dirHandle.close().catch(() => {});
  }
}

async function atomicWriteFile(path: string, contents: string, mode = 0o644) {
  const directory = dirname(path);
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  const handle = await open(tmp, 'w', mode);
  try {
    await handle.writeFile(contents, 'utf8');
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  await handle.close();
  try {
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  await syncDirectory(directory);
}

async function readPendingActivation(path: string): Promise<PendingActivation | undefined> {
  let raw: string;
  try {
    raw = (await readFile(path, 'utf8')).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    return pendingActivationSchema.parse(JSON.parse(raw));
  } catch {
    throw new Error('Invalid pending proxy activation journal');
  }
}

async function waitForReady(input: {
  readyFile: string;
  hasReadyMarker: (path: string) => Promise<boolean>;
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}): Promise<boolean> {
  const deadline = input.now() + input.timeoutMs;
  while (true) {
    if (await input.hasReadyMarker(input.readyFile)) return true;
    if (input.now() >= deadline) return false;
    await input.sleep(500);
  }
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw abortError(signal);
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(abortError(signal));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      promise.catch(() => {});
      reject(abortError(signal));
    };
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        cleanup();
        resolve(value);
      },
      error => {
        cleanup();
        reject(error);
      }
    );
  });
}

function abortableSleep(
  customSleep: ((ms: number) => Promise<void>) | undefined,
  signal?: AbortSignal
): (ms: number) => Promise<void> {
  if (!signal) return customSleep ?? (ms => delay(ms));
  if (!customSleep) return ms => delay(ms, undefined, { signal });
  return ms => {
    throwIfAborted(signal);
    return raceAbort(customSleep(ms), signal);
  };
}

async function pruneOldReleases(stateDir: string, keepTargets: Array<string | undefined>) {
  const releasesDir = join(stateDir, 'releases');
  const keep = new Set(
    keepTargets
      .filter((target): target is string => Boolean(target))
      .map(target => target.split('/').pop())
  );
  const entries = await readdir(releasesDir).catch(() => []);
  for (const entry of entries) {
    if (!keep.has(entry)) {
      await rm(join(releasesDir, entry), { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * Evaluates the stack's SSM proxy-release parameter, verifies all signatures and digests +
 * syntax check, atomically swaps `/var/lib/kilo-proxy/current`, and restarts only
 * `kilo-proxy.service` with automatic rollback to previous/baked on readiness failure.
 */
export async function runProxyUpdate(
  deps: ProxyUpdaterDeps,
  signal?: AbortSignal
): Promise<ProxyUpdateResult> {
  const sleep = abortableSleep(deps.sleep, signal);
  const now = deps.now ?? Date.now;
  const hasReady = deps.hasReadyMarker ?? (async path => existsSync(path));
  const currentLink = join(deps.stateDir, 'current');
  const previousLink = join(deps.stateDir, 'previous');

  // `failed-sha256` persists the last failed release digest across polls and restarts so a
  // matching manifest is suppressed (`skipped_failed`) without downloading or restarting.
  // The marker is cleared by a successful activation or baked revert and overwritten on a later
  // failure. Live-release digest verification runs before this suppression check and returns
  // `up_to_date` when valid; a corrupt or missing live release falls through to this check and is
  // still skipped when its digest matches, before any download or repair runs.
  const failedFile = join(deps.stateDir, 'failed-sha256');
  const releasesDir = join(deps.stateDir, 'releases');
  const pendingFile = join(deps.stateDir, 'pending-activation.json');
  const cacheState = deps.cache
    ? (deps.cache as InternalProxyUpdaterCache)[cacheInternals]
    : undefined;
  const cacheStats = deps.cache?.stats;
  const deleteCacheEntry = () => cacheState?.entries.delete(deps.stateDir);
  const invalidateCache = () => deps.cache?.invalidate(deps.stateDir);
  const storeCacheEntry = (entry: CacheEntryInput) => {
    if (!cacheState) return;
    deleteCacheEntry();
    if (cacheState.maxEntries <= 0) return;
    while (cacheState.entries.size >= cacheState.maxEntries) {
      const oldest = cacheState.entries.keys().next().value;
      if (oldest === undefined) break;
      cacheState.entries.delete(oldest);
    }
    cacheState.entries.set(deps.stateDir, {
      ...entry,
      expiresAt: cacheState.now() + cacheState.ttlMs,
    });
  };
  const getCacheEntry = (raw: string): CachedVerifiedState | undefined => {
    if (!cacheState) return undefined;
    const entry = cacheState.entries.get(deps.stateDir);
    if (!entry) return undefined;
    if (entry.expiresAt <= cacheState.now()) {
      deleteCacheEntry();
      return undefined;
    }
    if (entry.raw !== raw || entry.keys !== deps.keys) {
      deleteCacheEntry();
      return undefined;
    }
    return entry;
  };

  await mkdir(releasesDir, { recursive: true, mode: 0o755 });
  const writePendingActivation = async (pending: PendingActivation) => {
    await atomicWriteFile(pendingFile, `${JSON.stringify(pending)}\n`);
  };
  const removePendingActivation = async () => {
    await rm(pendingFile, { force: true });
    await syncDirectory(deps.stateDir);
  };
  const rollbackActivation = async (pending: PendingActivation): Promise<ProxyUpdateResult> => {
    invalidateCache();
    if (pending.rollbackTarget) {
      await atomicSymlink(currentLink, pending.rollbackTarget);
    } else {
      await rm(currentLink, { force: true });
    }
    if (pending.kind === 'release') {
      await atomicWriteFile(failedFile, `${pending.sha256}\n`);
    }
    await rm(deps.readyFile, { force: true });
    await deps.restartProxy();
    await removePendingActivation();
    if (pending.kind === 'baked') {
      throw new Error('Baked proxy did not become ready; restored previous release');
    }
    return { status: 'rolled_back', version: pending.version, sha256: pending.sha256 };
  };

  // Complete any activation that was interrupted before readiness or rollback finished.
  // This recovery deliberately ignores abort so an interrupted activation cannot leave an
  // unconfirmed release live.
  let pending: PendingActivation | undefined;
  try {
    pending = await readPendingActivation(pendingFile);
  } catch (error) {
    invalidateCache();
    throw error;
  }
  if (pending) {
    return await rollbackActivation(pending);
  }

  throwIfAborted(signal);
  const raw = (await deps.readReleaseParameter(signal))?.trim();
  throwIfAborted(signal);

  const restartAndConfirmReady = async () => {
    await rm(deps.readyFile, { force: true });
    try {
      await deps.restartProxy();
      return await waitForReady({
        readyFile: deps.readyFile,
        hasReadyMarker: hasReady,
        timeoutMs: deps.readyTimeoutMs ?? 30_000,
        sleep,
        now,
      });
    } catch {
      // A restart error or abort during readiness polling is not readiness. Fall through and
      // restore the known-good release.
      return false;
    }
  };

  if (!raw || raw === 'baked') {
    throwIfAborted(signal);
    invalidateCache();
    const existingTarget = await readSymlinkTarget(currentLink);
    if (!existingTarget) return { status: 'baked' };
    const pendingForBaked: PendingActivation = {
      kind: 'baked',
      rollbackTarget: existingTarget,
    };
    await writePendingActivation(pendingForBaked);
    await rm(currentLink, { force: true });
    if (await restartAndConfirmReady()) {
      // Retire the journal as soon as readiness is confirmed so a crash during
      // best-effort cleanup cannot roll back a healthy baked proxy.
      await removePendingActivation();
      await rm(failedFile, { force: true });
      await rm(previousLink, { force: true });
      return { status: 'reverted_to_baked' };
    }
    return await rollbackActivation(pendingForBaked);
  }

  const cached = getCacheEntry(raw);
  if (cached?.kind === 'up_to_date') {
    const currentTarget = await readSymlinkTarget(currentLink);
    const scriptStamp =
      currentTarget === cached.currentTarget
        ? await statFileStamp(join(currentLink, 'stack-proxy.mjs'))
        : undefined;
    if (
      currentTarget === cached.currentTarget &&
      scriptStamp &&
      fileStampsEqual(scriptStamp, cached.scriptStamp)
    ) {
      return { status: 'up_to_date', version: cached.version, sha256: cached.sha256 };
    }
    deleteCacheEntry();
  } else if (cached?.kind === 'skipped_failed') {
    const failedStamp = await statFileStamp(failedFile);
    if (failedStamp && fileStampsEqual(failedStamp, cached.failedStamp)) {
      return { status: 'skipped_failed', sha256: cached.sha256 };
    }
    deleteCacheEntry();
  }

  deleteCacheEntry();
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    throw new Error('Invalid proxy release JSON in SSM parameter');
  }
  if (cacheStats) cacheStats.manifestParses += 1;
  const manifest = proxyReleaseManifestSchema.parse(parsedJson);
  if (cacheStats) cacheStats.signatureVerifications += 1;
  const signatureValid = deps.cache
    ? deps.cache.verifier.verify(manifest, deps.keys)
    : verifyProxyReleaseSignature(manifest, deps.keys);
  if (!signatureValid) {
    throw new Error(`Invalid signature for proxy release ${manifest.version}`);
  }

  const currentTarget = await readSymlinkTarget(currentLink);
  const currentSha = currentTarget
    ? await readOptionalFile(join(deps.stateDir, currentTarget, 'sha256.txt'))
    : undefined;
  if (currentSha === manifest.sha256 && currentTarget) {
    const scriptStamp = await statFileStamp(join(currentLink, 'stack-proxy.mjs'));
    try {
      const scriptBytes = await readFile(join(currentLink, 'stack-proxy.mjs'));
      if (cacheStats) cacheStats.digestVerifications += 1;
      verifyProxyReleaseDigests(scriptBytes, manifest);
      if (scriptStamp) {
        storeCacheEntry({
          kind: 'up_to_date',
          raw,
          keys: deps.keys,
          version: manifest.version,
          sha256: manifest.sha256,
          currentTarget,
          scriptStamp,
        });
      }
      return { status: 'up_to_date', version: manifest.version, sha256: manifest.sha256 };
    } catch {
      // The digest marker can outlive the script. Only a verified download can repair it.
    }
  }

  const failedStamp = await statFileStamp(failedFile);
  const failedSha = await readOptionalFile(failedFile);
  if (failedSha === manifest.sha256) {
    if (failedStamp) {
      storeCacheEntry({
        kind: 'skipped_failed',
        raw,
        keys: deps.keys,
        sha256: manifest.sha256,
        failedStamp,
      });
    }
    return { status: 'skipped_failed', sha256: manifest.sha256 };
  }

  throwIfAborted(signal);
  const bytes = await deps.downloadBytes(manifest.url, signal);
  throwIfAborted(signal);
  if (cacheStats) cacheStats.digestVerifications += 1;
  verifyProxyReleaseDigests(bytes, manifest);

  const stagingDir = join(releasesDir, `.stage-${manifest.sha256}-${process.pid}`);
  const releaseDir = join(releasesDir, manifest.sha256);
  const releaseRelative = `releases/${manifest.sha256}`;
  const repairing = currentTarget === releaseRelative;
  const previousTarget = repairing ? await readSymlinkTarget(previousLink) : currentTarget;
  const rollbackTarget = previousTarget === releaseRelative ? undefined : previousTarget;
  const pendingForRelease: PendingActivation = {
    kind: 'release',
    version: manifest.version,
    sha256: manifest.sha256,
    target: releaseRelative,
    rollbackTarget: rollbackTarget ?? null,
  };
  await rm(stagingDir, { recursive: true, force: true });
  await mkdir(stagingDir, { recursive: true, mode: 0o755 });
  try {
    const scriptPath = join(stagingDir, 'stack-proxy.mjs');
    await writeFile(scriptPath, bytes, { mode: 0o644 });
    await writeFile(join(stagingDir, 'version.txt'), `${manifest.version}\n`, { mode: 0o644 });
    await writeFile(join(stagingDir, 'sha256.txt'), `${manifest.sha256}\n`, { mode: 0o644 });
    await deps.checkSyntax(scriptPath);
    throwIfAborted(signal);
    if (repairing) {
      // The live release is about to be overwritten in place; persist the rollback plan first.
      await writePendingActivation(pendingForRelease);
      if (existsSync(releaseDir)) {
        // Never unlink the directory that current points at, even briefly.
        await rename(join(stagingDir, 'version.txt'), join(releaseDir, 'version.txt'));
        await rename(join(stagingDir, 'sha256.txt'), join(releaseDir, 'sha256.txt'));
        await rename(scriptPath, join(releaseDir, 'stack-proxy.mjs'));
        await rm(stagingDir, { recursive: true, force: true });
      } else {
        await rename(stagingDir, releaseDir);
      }
    } else {
      if (existsSync(releaseDir)) {
        await rm(releaseDir, { recursive: true, force: true });
      }
      await rename(stagingDir, releaseDir);
      // Persist the rollback plan before swapping the live current symlink.
      await writePendingActivation(pendingForRelease);
    }
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  // Live update: swap current, restart only kilo-proxy.service and verify readiness.
  if (!repairing) {
    await atomicSymlink(currentLink, releaseRelative);
  }
  const becameReady = await restartAndConfirmReady();
  if (becameReady) {
    // Retire the journal as soon as readiness is confirmed so a crash during
    // best-effort cleanup cannot roll back and blacklist the healthy release.
    await removePendingActivation();
    await rm(failedFile, { force: true });
    if (repairing) {
      if (previousTarget === releaseRelative) await rm(previousLink, { force: true });
    } else if (currentTarget) {
      await atomicSymlink(previousLink, currentTarget);
    } else {
      await rm(previousLink, { force: true });
    }
    await pruneOldReleases(deps.stateDir, [releaseRelative, rollbackTarget]);
    return { status: 'updated', version: manifest.version, sha256: manifest.sha256 };
  }

  // Automatic rollback to previous release (or baked image if there was no previous override).
  return await rollbackActivation(pendingForRelease);
}

async function boundedDownload(url: string, signal?: AbortSignal): Promise<Uint8Array> {
  const timeoutSignal = AbortSignal.timeout(30_000);
  const response = await fetch(url, {
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Failed to download proxy release (HTTP ${response.status})`);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Proxy release response body is empty');
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RELEASE_BYTES) {
      await reader.cancel();
      throw new Error('Proxy release exceeds maximum allowed size');
    }
    chunks.push(value);
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

export function waitForUpdateInterval(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

export interface ProxyUpdateLoopOptions {
  intervalMs?: number;
  signal?: AbortSignal;
  wait?: (intervalMs: number, signal?: AbortSignal) => Promise<void>;
  onResult?: (result: ProxyUpdateResult) => void;
  onError?: (error: unknown) => void;
}

function reportUpdateError(error: unknown) {
  const detail = error instanceof Error ? error.message.slice(0, 300) : 'unknown error';
  console.error(`proxy-updater failed: ${detail}`);
}

export async function proxyUpdateLoop(
  deps: ProxyUpdaterDeps,
  options: ProxyUpdateLoopOptions = {}
): Promise<void> {
  const intervalMs = options.intervalMs ?? DEFAULT_UPDATE_INTERVAL_MS;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error('Proxy update interval must be a positive finite number');
  }
  const signal = options.signal;
  const wait = options.wait ?? waitForUpdateInterval;
  const onError = options.onError ?? reportUpdateError;
  while (!signal?.aborted) {
    try {
      const result = await runProxyUpdate(deps, signal);
      if (signal?.aborted) break;
      options.onResult?.(result);
    } catch (error) {
      if (signal?.aborted) break;
      onError(error);
    }
    if (signal?.aborted) break;
    await wait(intervalMs, signal);
  }
}

const envSchema = z.object({
  KILO_PROXY_RELEASE_PARAM: awsStackProxyEnvKeySchemas.KILO_PROXY_RELEASE_PARAM,
  KILO_PROXY_STATE_DIR: awsStackProxyEnvFilePathSchema.optional(),
  KILO_PROXY_KEYS_FILE: awsStackProxyEnvFilePathSchema.optional(),
  KILO_READY_FILE: awsStackProxyEnvFilePathSchema.optional(),
});

async function runCli(modeArg: string | undefined) {
  if (modeArg && modeArg !== 'live' && modeArg !== 'watch') {
    throw new Error('Usage: proxy-updater [live|watch]');
  }
  const env = envSchema.parse(process.env);
  const keysPath = env.KILO_PROXY_KEYS_FILE ?? DEFAULT_KEYS_FILE;
  const keysStat = await lstat(keysPath);
  if (!keysStat.isFile()) throw new Error('Release keys file missing');
  const keys = releaseKeySetSchema.parse(JSON.parse(await readFile(keysPath, 'utf8')));
  const role = createInstanceRole();
  const identity = await role.identity();
  const aws = createProxyControlAws({ role, identity });
  const deps: ProxyUpdaterDeps = {
    stateDir: env.KILO_PROXY_STATE_DIR ?? DEFAULT_STATE_DIR,
    readyFile: env.KILO_READY_FILE ?? DEFAULT_READY_FILE,
    keys,
    readReleaseParameter: signal => aws.readParameter(env.KILO_PROXY_RELEASE_PARAM, signal),
    downloadBytes: boundedDownload,
    checkSyntax: async filePath => {
      await execFileAsync('/usr/local/bin/node', ['--check', filePath]);
    },
    restartProxy: async () => {
      await execFileAsync('systemctl', ['restart', 'kilo-proxy.service']);
    },
  };
  if (modeArg === 'watch') {
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    try {
      await proxyUpdateLoop(
        { ...deps, cache: createProxyUpdaterCache() },
        {
          signal: controller.signal,
          onResult: result => console.log(JSON.stringify(result)),
        }
      );
    } finally {
      process.removeListener('SIGTERM', stop);
      process.removeListener('SIGINT', stop);
    }
    return;
  }
  const result = await runProxyUpdate(deps);
  console.log(JSON.stringify(result));
}

if (isEntrypoint(process.argv[1], import.meta.url)) {
  void runCli(process.argv[2]).catch((error: unknown) => {
    const detail = error instanceof Error ? error.message.slice(0, 300) : 'unknown error';
    console.error(`proxy-updater failed: ${detail}`);
    process.exitCode = 1;
  });
}
