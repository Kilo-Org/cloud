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
import {
  createInstanceRole,
  createProxyControlAws,
  type InstanceIdentity,
  type InstanceRole,
  type ProxyControlAws,
} from './proxy-aws.js';
import {
  MAX_RELEASE_BYTES,
  parseProxyReleaseManifest,
  verifyProxyReleaseDigests,
  verifyProxyReleaseSignature,
  type ReleaseKeySet,
} from './proxy-release.js';
import { DEFAULT_READY_FILE, DEFAULT_STATE_DIR } from './proxy-paths.js';

export { canonicalProxyReleasePayload, verifyProxyReleaseSignature } from './proxy-release.js';
export type { ProxyReleaseManifest, ReleaseKeySet } from './proxy-release.js';
export { DEFAULT_READY_FILE, DEFAULT_STATE_DIR };

const execFileAsync = promisify(execFile);

export const DEFAULT_KEYS_FILE = '/opt/kilo/proxy/release-keys.json';
export const KEY_CACHE_TTL_MS = 15 * 60_000;
export const UPDATE_CACHE_TTL_MS = 15 * 60_000;
const DEFAULT_WATCH_INITIAL_DELAY_MS = 60_000;
const DEFAULT_WATCH_INTERVAL_MS = 60_000;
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

export interface CachedKeyLoader {
  load(path: string): Promise<ReleaseKeySet>;
  invalidate(): void;
}

/**
 * Loads the trusted release keys, reusing the parsed key set while the file identity is
 * unchanged. The cache holds at most one file and expires after a fixed TTL so a replaced key
 * file is picked up even when its filesystem timestamp is preserved.
 */
export function createCachedKeyLoader(
  options: { ttlMs?: number; now?: () => number } = {}
): CachedKeyLoader {
  const ttlMs = options.ttlMs ?? KEY_CACHE_TTL_MS;
  const now = options.now ?? Date.now;
  let cached:
    | { path: string; fingerprint: string; expiresAt: number; keys: ReleaseKeySet }
    | undefined;

  return {
    invalidate() {
      cached = undefined;
    },
    async load(path: string): Promise<ReleaseKeySet> {
      let stat;
      try {
        stat = await lstat(path, { bigint: true });
      } catch (error) {
        cached = undefined;
        throw error;
      }
      if (!stat.isFile()) {
        cached = undefined;
        throw new Error('Release keys file missing');
      }
      const fingerprint = fileFingerprint(stat);
      if (
        cached &&
        cached.path === path &&
        cached.fingerprint === fingerprint &&
        cached.expiresAt > now()
      ) {
        return cached.keys;
      }
      cached = undefined;
      try {
        const keys = releaseKeySetSchema.parse(JSON.parse(await readFile(path, 'utf8')));
        cached = { path, fingerprint, expiresAt: now() + ttlMs, keys };
        return keys;
      } catch (error) {
        cached = undefined;
        throw error;
      }
    },
  };
}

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

export interface ProxyUpdaterDeps {
  stateDir: string;
  readyFile: string;
  keys: ReleaseKeySet;
  readReleaseParameter: () => Promise<string | undefined>;
  downloadBytes: (url: string) => Promise<Uint8Array>;
  checkSyntax: (filePath: string) => Promise<void>;
  restartProxy: () => Promise<void>;
  hasReadyMarker?: (path: string) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  readyTimeoutMs?: number;
}

type FileStat = {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
};

function fileFingerprint(stat: FileStat) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

async function pathFingerprint(path: string): Promise<string | undefined> {
  try {
    return fileFingerprint(await lstat(path, { bigint: true }));
  } catch {
    return undefined;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

async function readOptionalFile(path: string): Promise<string | undefined> {
  try {
    return (await readFile(path, 'utf8')).trim();
  } catch {
    return undefined;
  }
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
export async function runProxyUpdate(deps: ProxyUpdaterDeps): Promise<ProxyUpdateResult> {
  const sleep = deps.sleep ?? (ms => delay(ms));
  const now = deps.now ?? Date.now;
  const hasReady = deps.hasReadyMarker ?? (async path => existsSync(path));
  const currentLink = join(deps.stateDir, 'current');
  const previousLink = join(deps.stateDir, 'previous');

  // `failed-sha256` persists the last failed release digest across polls and restarts so a
  // matching manifest is suppressed (`skipped_failed`) without downloading or restarting.
  // The marker is cleared by a successful activation or baked revert and overwritten on a later
  // failure. The corrupt live-release repair path runs before this suppression check.
  const failedFile = join(deps.stateDir, 'failed-sha256');
  const releasesDir = join(deps.stateDir, 'releases');
  const pendingFile = join(deps.stateDir, 'pending-activation.json');

  await mkdir(releasesDir, { recursive: true, mode: 0o755 });
  const writePendingActivation = async (pending: PendingActivation) => {
    await atomicWriteFile(pendingFile, `${JSON.stringify(pending)}\n`);
  };
  const removePendingActivation = async () => {
    await rm(pendingFile, { force: true });
    await syncDirectory(deps.stateDir);
  };
  const rollbackActivation = async (pending: PendingActivation): Promise<ProxyUpdateResult> => {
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
  const pending = await readPendingActivation(pendingFile);
  if (pending) {
    return await rollbackActivation(pending);
  }

  const raw = (await deps.readReleaseParameter())?.trim();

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
      // A restart error is not readiness. Fall through and restore the known-good release.
      return false;
    }
  };

  if (!raw || raw === 'baked') {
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

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    throw new Error('Invalid proxy release JSON in SSM parameter');
  }
  const manifest = proxyReleaseManifestSchema.parse(parsedJson);
  if (!verifyProxyReleaseSignature(manifest, deps.keys)) {
    throw new Error(`Invalid signature for proxy release ${manifest.version}`);
  }

  const currentTarget = await readSymlinkTarget(currentLink);
  const currentSha = currentTarget
    ? await readOptionalFile(join(deps.stateDir, currentTarget, 'sha256.txt'))
    : undefined;
  if (currentSha === manifest.sha256) {
    try {
      verifyProxyReleaseDigests(await readFile(join(currentLink, 'stack-proxy.mjs')), manifest);
      return { status: 'up_to_date', version: manifest.version, sha256: manifest.sha256 };
    } catch {
      // The digest marker can outlive the script. Only a verified download can repair it.
    }
  }

  const failedSha = await readOptionalFile(failedFile);
  if (failedSha === manifest.sha256) {
    return { status: 'skipped_failed', sha256: manifest.sha256 };
  }

  const bytes = await deps.downloadBytes(manifest.url);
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

export interface ProxyUpdateRunner {
  run(): Promise<ProxyUpdateResult>;
  invalidate(): void;
}

interface UpdateSnapshot {
  raw: string | undefined;
  keys: ReleaseKeySet;
  stateDir: string;
  readyFile: string;
  currentTarget: string | undefined;
  scriptFingerprint: string | undefined;
  failedFingerprint: string | undefined;
  failedMarker: string | undefined;
  pendingActivation: boolean;
}

async function captureUpdateSnapshot(
  deps: ProxyUpdaterDeps,
  raw: string | undefined
): Promise<UpdateSnapshot> {
  const currentLink = join(deps.stateDir, 'current');
  return {
    raw,
    keys: deps.keys,
    stateDir: deps.stateDir,
    readyFile: deps.readyFile,
    currentTarget: await readSymlinkTarget(currentLink),
    scriptFingerprint: await pathFingerprint(join(currentLink, 'stack-proxy.mjs')),
    failedFingerprint: await pathFingerprint(join(deps.stateDir, 'failed-sha256')),
    failedMarker: await readOptionalFile(join(deps.stateDir, 'failed-sha256')),
    pendingActivation: await pathExists(join(deps.stateDir, 'pending-activation.json')),
  };
}

function sameUpdateSnapshot(left: UpdateSnapshot, right: UpdateSnapshot) {
  return (
    left.raw === right.raw &&
    left.keys === right.keys &&
    left.stateDir === right.stateDir &&
    left.readyFile === right.readyFile &&
    left.currentTarget === right.currentTarget &&
    left.scriptFingerprint === right.scriptFingerprint &&
    left.failedFingerprint === right.failedFingerprint &&
    left.failedMarker === right.failedMarker &&
    left.pendingActivation === right.pendingActivation
  );
}

function isCacheableResult(result: ProxyUpdateResult) {
  return (
    result.status === 'up_to_date' ||
    result.status === 'baked' ||
    result.status === 'skipped_failed'
  );
}

/**
 * Runs the proxy update check at most once per call and short-circuits unchanged steady-state
 * ticks before parsing, verifying signatures, hashing, or reading release files.
 */
export function createProxyUpdateRunner(
  deps: ProxyUpdaterDeps,
  options: { ttlMs?: number; now?: () => number } = {}
): ProxyUpdateRunner {
  const ttlMs = options.ttlMs ?? UPDATE_CACHE_TTL_MS;
  const now = options.now ?? deps.now ?? Date.now;
  let cached:
    | { snapshot: UpdateSnapshot; result: ProxyUpdateResult; expiresAt: number }
    | undefined;

  return {
    invalidate() {
      cached = undefined;
    },
    async run(): Promise<ProxyUpdateResult> {
      let rawValue: string | undefined;
      try {
        rawValue = await deps.readReleaseParameter();
      } catch (error) {
        cached = undefined;
        throw error;
      }
      const raw = rawValue?.trim();
      if (cached && cached.expiresAt > now()) {
        const snapshot = await captureUpdateSnapshot(deps, raw);
        if (sameUpdateSnapshot(cached.snapshot, snapshot)) {
          return cached.result;
        }
      }
      cached = undefined;
      let result: ProxyUpdateResult;
      try {
        result = await runProxyUpdate({
          ...deps,
          readReleaseParameter: async () => rawValue,
        });
      } catch (error) {
        cached = undefined;
        throw error;
      }
      if (isCacheableResult(result)) {
        const snapshot = await captureUpdateSnapshot(deps, raw);
        if (!snapshot.pendingActivation) {
          cached = { snapshot, result, expiresAt: now() + ttlMs };
        }
      }
      return result;
    },
  };
}

async function boundedDownload(url: string): Promise<Uint8Array> {
  const response = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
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

async function checkProxySyntax(filePath: string) {
  await execFileAsync('/usr/local/bin/node', ['--check', filePath]);
}

async function restartProxyService() {
  await execFileAsync('systemctl', ['restart', 'kilo-proxy.service']);
}

export interface ProxyUpdaterLoopOptions {
  stateDir: string;
  readyFile: string;
  releaseParam: string;
  signal: AbortSignal;
  keysPath?: string;
  initialDelayMs?: number;
  intervalMs?: number;
  now?: () => number;
  role?: InstanceRole;
  createAws?: (input: { role: InstanceRole; identity: InstanceIdentity }) => ProxyControlAws;
  loadKeys?: () => Promise<ReleaseKeySet>;
  downloadBytes?: (url: string) => Promise<Uint8Array>;
  checkSyntax?: (filePath: string) => Promise<void>;
  restartProxy?: () => Promise<void>;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  log?: (line: string) => void;
  logError?: (line: string) => void;
}

function errorDetail(error: unknown) {
  return error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : 'unknown error';
}

/**
 * Persistent updater loop. It creates one instance role and one control AWS client for the
 * process lifetime, reuses cached trust keys and verification results between ticks, and treats
 * transient IAM/SSM/update failures as retryable on the next interval.
 */
export async function runProxyUpdaterLoop(options: ProxyUpdaterLoopOptions): Promise<void> {
  const { signal } = options;
  const intervalMs = options.intervalMs ?? DEFAULT_WATCH_INTERVAL_MS;
  const initialDelayMs = options.initialDelayMs ?? DEFAULT_WATCH_INITIAL_DELAY_MS;
  const sleep =
    options.sleep ??
    ((ms: number, abortSignal: AbortSignal) => delay(ms, undefined, { signal: abortSignal }));
  const log = options.log ?? (line => console.log(line));
  const logError = options.logError ?? (line => console.error(line));
  const role = options.role ?? createInstanceRole();
  const createAws = options.createAws ?? createProxyControlAws;
  const keyLoader = createCachedKeyLoader({ now: options.now });
  const loadKeys =
    options.loadKeys ?? (() => keyLoader.load(options.keysPath ?? DEFAULT_KEYS_FILE));
  const downloadBytes = options.downloadBytes ?? boundedDownload;
  const checkSyntax = options.checkSyntax ?? checkProxySyntax;
  const restartProxy = options.restartProxy ?? restartProxyService;

  let identity: InstanceIdentity | undefined;
  let aws: ProxyControlAws | undefined;
  let currentKeys: ReleaseKeySet | undefined;
  const readReleaseParameter = async () => {
    if (!aws) {
      const resolved = identity ?? (await role.identity());
      identity = resolved;
      aws = createAws({ role, identity: resolved });
    }
    return aws.readParameter(options.releaseParam, signal);
  };
  const deps: ProxyUpdaterDeps = {
    stateDir: options.stateDir,
    readyFile: options.readyFile,
    get keys() {
      return currentKeys as ReleaseKeySet;
    },
    readReleaseParameter,
    downloadBytes,
    checkSyntax,
    restartProxy,
    now: options.now,
  };
  const runner = createProxyUpdateRunner(deps, { now: options.now });
  let lastLogged = '';

  async function wait(ms: number) {
    try {
      await sleep(ms, signal);
      return !signal.aborted;
    } catch (error) {
      if (signal.aborted) return false;
      throw error;
    }
  }

  if (!(await wait(initialDelayMs))) return;
  while (!signal.aborted) {
    try {
      currentKeys = await loadKeys();
      if (signal.aborted) return;
      const result = await runner.run();
      if (signal.aborted) return;
      const line = JSON.stringify(result);
      if (line !== lastLogged) {
        log(line);
        lastLogged = line;
      }
    } catch (error) {
      if (signal.aborted) return;
      lastLogged = '';
      logError(`proxy-updater failed: ${errorDetail(error)}`);
    }
    if (!(await wait(intervalMs))) return;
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
  const stateDir = env.KILO_PROXY_STATE_DIR ?? DEFAULT_STATE_DIR;
  const readyFile = env.KILO_READY_FILE ?? DEFAULT_READY_FILE;
  if (modeArg === 'watch') {
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    try {
      await runProxyUpdaterLoop({
        stateDir,
        readyFile,
        releaseParam: env.KILO_PROXY_RELEASE_PARAM,
        keysPath,
        signal: controller.signal,
      });
    } finally {
      process.off('SIGTERM', stop);
      process.off('SIGINT', stop);
    }
    return;
  }
  const keys = await createCachedKeyLoader().load(keysPath);
  const role = createInstanceRole();
  const identity = await role.identity();
  const aws = createProxyControlAws({ role, identity });
  const result = await runProxyUpdate({
    stateDir,
    readyFile,
    keys,
    readReleaseParameter: () => aws.readParameter(env.KILO_PROXY_RELEASE_PARAM),
    downloadBytes: boundedDownload,
    checkSyntax: checkProxySyntax,
    restartProxy: restartProxyService,
  });
  console.log(JSON.stringify(result));
}

if (isEntrypoint(process.argv[1], import.meta.url)) {
  void runCli(process.argv[2]).catch((error: unknown) => {
    const detail = error instanceof Error ? error.message.slice(0, 300) : 'unknown error';
    console.error(`proxy-updater failed: ${detail}`);
    process.exitCode = 1;
  });
}
