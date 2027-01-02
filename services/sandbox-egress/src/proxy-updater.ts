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
import { z } from 'zod';
import {
  awsStackProxyEnvFilePathSchema,
  awsStackProxyEnvKeySchemas,
} from '@kilocode/worker-utils/aws-stack-proxy';
import { isEntrypoint } from './entrypoint.js';
import { createInstanceRole, createProxyControlAws } from './proxy-aws.js';
import {
  assertValidCommandTimeout,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_RESTART_TIMEOUT_MS,
  restartProxyService,
  runCommand,
  throwIfAborted,
  type CommandOptions,
} from './proxy-command.js';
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
export {
  CommandTimeoutError,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_RESTART_TIMEOUT_MS,
  restartProxyService,
} from './proxy-command.js';
export type { CommandOptions } from './proxy-command.js';
export { DEFAULT_READY_FILE, DEFAULT_STATE_DIR };

export const DEFAULT_KEYS_FILE = '/opt/kilo/proxy/release-keys.json';
export const DEFAULT_SYNTAX_CHECK_TIMEOUT_MS = DEFAULT_COMMAND_TIMEOUT_MS;
const DEFAULT_SYNTAX_CHECK_COMMAND = '/usr/local/bin/node';

export interface CheckProxySyntaxOptions extends CommandOptions {
  command?: string;
}

export async function checkProxySyntax(
  filePath: string,
  options: CheckProxySyntaxOptions = {}
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SYNTAX_CHECK_TIMEOUT_MS;
  throwIfAborted(options.signal);
  assertValidCommandTimeout(timeoutMs);
  await runCommand(options.command ?? DEFAULT_SYNTAX_CHECK_COMMAND, ['--check', filePath], {
    timeoutMs,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
}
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

const activationPhaseSchema = z.enum([
  'prepared',
  'activating',
  'restarting',
  'ready',
  'interrupted',
  'rolling_back',
]);

const pendingActivationSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('release'),
    version: z.string().min(1),
    sha256: z.string().min(1),
    sha512: z.string().min(1).optional(),
    target: z.string().min(1),
    rollbackTarget: z.string().min(1).nullable(),
    phase: activationPhaseSchema.optional(),
    previousGeneration: z.string().optional(),
    repairing: z.boolean().optional(),
    previousTarget: z.string().min(1).nullable().optional(),
  }),
  z.object({
    kind: z.literal('baked'),
    rollbackTarget: z.string().min(1).nullable(),
    phase: activationPhaseSchema.optional(),
    previousGeneration: z.string().optional(),
  }),
]);
type PendingActivation = z.infer<typeof pendingActivationSchema>;
type ReleasePendingActivation = Extract<PendingActivation, { kind: 'release' }>;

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
  readReleaseParameter: (signal?: AbortSignal) => Promise<string | undefined>;
  downloadBytes: (url: string, signal?: AbortSignal) => Promise<Uint8Array>;
  checkSyntax: (filePath: string, signal?: AbortSignal) => Promise<void>;
  restartProxy: (signal?: AbortSignal) => Promise<void>;
  hasReadyMarker?: (path: string) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  readyTimeoutMs?: number;
  signal?: AbortSignal;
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

type StructuredReadyMarker = { generation?: string; proxyVersion?: string };

async function readStructuredReadyMarker(path: string): Promise<StructuredReadyMarker | undefined> {
  const raw = await readOptionalFile(path);
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    const generation = typeof record.generation === 'string' ? record.generation : undefined;
    const proxyVersion = typeof record.proxyVersion === 'string' ? record.proxyVersion : undefined;
    if (!generation && !proxyVersion) return undefined;
    return { generation, proxyVersion };
  } catch {
    return undefined;
  }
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
  signal?: AbortSignal;
}): Promise<boolean> {
  const deadline = input.now() + input.timeoutMs;
  while (true) {
    // Readiness observed before the abort was noticed means the restart succeeded; never
    // let a late abort turn a healthy activation into a rollback on the next poll.
    if (await input.hasReadyMarker(input.readyFile)) return true;
    throwIfAborted(input.signal);
    if (input.now() >= deadline) return false;
    try {
      await input.sleep(500);
    } catch (error) {
      if (!input.signal?.aborted) throw error;
      if (await input.hasReadyMarker(input.readyFile)) return true;
      throw error;
    }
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

function isReadyMarkerFor(
  marker: StructuredReadyMarker | undefined,
  expectedVersion: string,
  previousGeneration: string | undefined
): boolean {
  if (!marker || marker.proxyVersion !== expectedVersion) return false;
  if (!marker.generation) return false;
  // Without the previous generation a stale marker with the same proxy version (for example
  // from a still-running proxy during an in-place repair) is indistinguishable from a fresh
  // generation. Require a recorded baseline generation before trusting recovery markers.
  if (previousGeneration === undefined) return false;
  return marker.generation !== previousGeneration;
}

/**
 * Evaluates the stack's SSM proxy-release parameter, verifies all signatures and digests +
 * syntax check, atomically swaps `/var/lib/kilo-proxy/current`, and restarts only
 * `kilo-proxy.service` with automatic rollback to previous/baked on readiness failure.
 */
export async function runProxyUpdate(deps: ProxyUpdaterDeps): Promise<ProxyUpdateResult> {
  const { signal } = deps;
  throwIfAborted(signal);
  const sleep = deps.sleep ?? (signal ? ms => delay(ms, undefined, { signal }) : ms => delay(ms));
  const now = deps.now ?? Date.now;
  const hasReady = deps.hasReadyMarker ?? (async path => existsSync(path));
  const invokeCheckSyntax = (filePath: string) =>
    signal ? deps.checkSyntax(filePath, signal) : deps.checkSyntax(filePath);
  const invokeRestartProxy = () => (signal ? deps.restartProxy(signal) : deps.restartProxy());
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

  await mkdir(releasesDir, { recursive: true, mode: 0o755 });
  const writePendingActivation = async (pending: PendingActivation) => {
    await atomicWriteFile(pendingFile, `${JSON.stringify(pending)}\n`);
  };
  const removePendingActivation = async () => {
    await rm(pendingFile, { force: true });
    await syncDirectory(deps.stateDir);
  };
  const rollbackActivation = async (pending: PendingActivation): Promise<ProxyUpdateResult> => {
    if (pending.kind === 'release') {
      // Persist the failure marker and rollback phase before restoring current so a crash
      // after the symlink is restored is not mistaken for a pre-swap crash on recovery.
      await writePendingActivation({ ...pending, phase: 'rolling_back' });
      await atomicWriteFile(failedFile, `${pending.sha256}\n`);
    }
    if (pending.rollbackTarget) {
      await atomicSymlink(currentLink, pending.rollbackTarget);
    } else {
      await rm(currentLink, { force: true });
    }
    await rm(deps.readyFile, { force: true });
    await invokeRestartProxy();
    const ready = await waitForReady({
      readyFile: deps.readyFile,
      hasReadyMarker: hasReady,
      timeoutMs: deps.readyTimeoutMs ?? DEFAULT_RESTART_TIMEOUT_MS,
      sleep,
      now,
      ...(signal !== undefined ? { signal } : {}),
    });
    if (!ready) {
      throw new Error(
        pending.kind === 'baked'
          ? 'Baked proxy did not become ready; restored previous release did not become ready'
          : 'Rolled back proxy release did not become ready'
      );
    }
    await removePendingActivation();
    if (pending.kind === 'baked') {
      throw new Error('Baked proxy did not become ready; restored previous release');
    }
    return { status: 'rolled_back', version: pending.version, sha256: pending.sha256 };
  };
  const finalizePendingActivation = async (
    pending: PendingActivation
  ): Promise<ProxyUpdateResult> => {
    await removePendingActivation();
    await rm(failedFile, { force: true });
    if (pending.kind === 'baked') {
      await rm(previousLink, { force: true });
      return { status: 'reverted_to_baked' };
    }
    if (pending.repairing) {
      const previousOnDisk =
        pending.previousTarget !== undefined
          ? pending.previousTarget
          : await readSymlinkTarget(previousLink);
      if (previousOnDisk === pending.target) await rm(previousLink, { force: true });
    } else {
      const previous =
        pending.previousTarget !== undefined ? pending.previousTarget : pending.rollbackTarget;
      if (previous) {
        await atomicSymlink(previousLink, previous);
      } else {
        await rm(previousLink, { force: true });
      }
    }
    await pruneOldReleases(deps.stateDir, [pending.target, pending.rollbackTarget ?? undefined]);
    return { status: 'updated', version: pending.version, sha256: pending.sha256 };
  };
  const markPhaseReady = async (pending: PendingActivation) => {
    pending.phase = 'ready';
    await writePendingActivation(pending);
  };
  const reconcilePendingActivation = async (pending: PendingActivation): Promise<boolean> => {
    const failedSha = await readOptionalFile(failedFile);
    if (pending.kind === 'release') {
      if (failedSha === pending.sha256) return false;
      if ((await readSymlinkTarget(currentLink)) !== pending.target) return false;
      const releaseSha = await readOptionalFile(join(deps.stateDir, pending.target, 'sha256.txt'));
      if (releaseSha !== pending.sha256) return false;
      try {
        verifyProxyReleaseDigests(
          await readFile(join(deps.stateDir, pending.target, 'stack-proxy.mjs')),
          { sha256: pending.sha256, sha512: pending.sha512 }
        );
      } catch {
        return false;
      }
    } else if ((await readSymlinkTarget(currentLink)) !== undefined) {
      return false;
    }

    if (pending.phase === 'ready') return true;
    // Activation had not yet removed the ready marker and restarted the proxy, so any
    // surviving marker belongs to the previous generation. Force rollback.
    if (pending.phase === 'activating') return false;

    const expectedVersion = pending.kind === 'release' ? pending.version : 'baked';
    const marker = await readStructuredReadyMarker(deps.readyFile);
    if (pending.phase === 'restarting') {
      if (!isReadyMarkerFor(marker, expectedVersion, pending.previousGeneration)) return false;
      return await hasReady(deps.readyFile);
    }
    // Legacy journal without a phase: require a structured ready marker for this version.
    if (pending.phase !== undefined) return false;
    if (!marker || marker.proxyVersion !== expectedVersion) return false;
    if (pending.kind === 'release' && pending.previousGeneration === undefined) {
      if (pending.repairing) return false;
      if (pending.rollbackTarget) {
        const previousVersion = await readOptionalFile(
          join(deps.stateDir, pending.rollbackTarget, 'version.txt')
        );
        if (previousVersion === pending.version) return false;
      }
    } else if (!marker.generation || marker.generation === pending.previousGeneration) {
      return false;
    }
    return await hasReady(deps.readyFile);
  };

  const restartAndConfirmReady = async (pending: PendingActivation) => {
    const previousMarker = await readStructuredReadyMarker(deps.readyFile);
    if (previousMarker?.generation) pending.previousGeneration = previousMarker.generation;
    await rm(deps.readyFile, { force: true });
    pending.phase = 'restarting';
    try {
      // Persist the restarting phase before restarting so a crash after readiness confirmation
      // can be reconciled against the new ready marker instead of rolling back.
      await writePendingActivation(pending);
    } catch {
      return false;
    }
    try {
      await invokeRestartProxy();
      return await waitForReady({
        readyFile: deps.readyFile,
        hasReadyMarker: hasReady,
        timeoutMs: deps.readyTimeoutMs ?? DEFAULT_RESTART_TIMEOUT_MS,
        sleep,
        now,
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      // A restart error is not readiness. Fall through and restore the known-good release.
      return false;
    }
  };

  const confirmReleaseReady = async (pending: ReleasePendingActivation) => {
    try {
      return await restartAndConfirmReady(pending);
    } catch (error) {
      if (signal?.aborted) {
        // Record the abort as retryable so the next poll resumes readiness confirmation
        // instead of treating current as a failed activation and blacklisting it.
        await writePendingActivation({ ...pending, phase: 'interrupted' });
      }
      throw error;
    }
  };

  // Reconcile an activation journal left behind after readiness before deciding to roll back.
  const pending = await readPendingActivation(pendingFile);
  if (pending) {
    const currentTargetOnRecovery = await readSymlinkTarget(currentLink);
    if (pending.kind === 'release') {
      const expectedRollbackTarget = pending.rollbackTarget ?? undefined;
      if (pending.phase === 'interrupted' && currentTargetOnRecovery === pending.target) {
        // The previous invocation aborted after swapping current. Abort is not a failed
        // activation: resume readiness confirmation instead of rolling back and blacklisting.
        // Only a structured marker for the candidate generation proves it restarted; a
        // stale marker from the previous proxy must still trigger a restart.
        const marker = await readStructuredReadyMarker(deps.readyFile);
        let ready =
          isReadyMarkerFor(marker, pending.version, pending.previousGeneration) &&
          (await hasReady(deps.readyFile));
        if (!ready) {
          ready = await confirmReleaseReady(pending);
        }
        if (ready) {
          await markPhaseReady(pending);
          return await finalizePendingActivation(pending);
        }
        return await rollbackActivation(pending);
      }
      const preSwapCrash =
        currentTargetOnRecovery === expectedRollbackTarget &&
        (pending.phase === 'prepared' ||
          (pending.phase === undefined && (await readOptionalFile(failedFile)) !== pending.sha256));
      if (preSwapCrash) {
        // The live symlink never reached the new release; drop the stale journal and evaluate
        // the SSM parameter normally without blacklisting the unactivated release.
        await removePendingActivation();
      } else if (await reconcilePendingActivation(pending)) {
        if (pending.phase !== 'ready') await markPhaseReady(pending);
        return await finalizePendingActivation(pending);
      } else {
        return await rollbackActivation(pending);
      }
    } else if (
      pending.phase === 'prepared' &&
      currentTargetOnRecovery === (pending.rollbackTarget ?? undefined)
    ) {
      // Aborted before the baked revert removed `current`; drop the pre-swap journal so the
      // next evaluation retries the revert instead of rolling back and restarting the release.
      await removePendingActivation();
    } else if (await reconcilePendingActivation(pending)) {
      if (pending.phase !== 'ready') await markPhaseReady(pending);
      return await finalizePendingActivation(pending);
    } else {
      return await rollbackActivation(pending);
    }
  }

  const raw = (
    signal ? await deps.readReleaseParameter(signal) : await deps.readReleaseParameter()
  )?.trim();
  throwIfAborted(signal);

  if (!raw || raw === 'baked') {
    const existingTarget = await readSymlinkTarget(currentLink);
    if (!existingTarget) {
      throwIfAborted(signal);
      return { status: 'baked' };
    }
    const existingMarker = await readStructuredReadyMarker(deps.readyFile);
    throwIfAborted(signal);
    const pendingForBaked: PendingActivation = {
      kind: 'baked',
      rollbackTarget: existingTarget,
      phase: 'prepared',
      ...(existingMarker?.generation ? { previousGeneration: existingMarker.generation } : {}),
    };
    throwIfAborted(signal);
    await writePendingActivation(pendingForBaked);
    throwIfAborted(signal);
    await rm(currentLink, { force: true });
    if (await restartAndConfirmReady(pendingForBaked)) {
      await markPhaseReady(pendingForBaked);
      return await finalizePendingActivation(pendingForBaked);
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
    let liveReleaseVerified = false;
    try {
      verifyProxyReleaseDigests(await readFile(join(currentLink, 'stack-proxy.mjs')), manifest);
      liveReleaseVerified = true;
    } catch {
      // The digest marker can outlive the script. Only a verified download can repair it.
    }
    throwIfAborted(signal);
    if (liveReleaseVerified) {
      return { status: 'up_to_date', version: manifest.version, sha256: manifest.sha256 };
    }
  }

  const failedSha = await readOptionalFile(failedFile);
  if (failedSha === manifest.sha256) {
    throwIfAborted(signal);
    return { status: 'skipped_failed', sha256: manifest.sha256 };
  }

  const bytes = signal
    ? await deps.downloadBytes(manifest.url, signal)
    : await deps.downloadBytes(manifest.url);
  throwIfAborted(signal);
  verifyProxyReleaseDigests(bytes, manifest);

  const stagingDir = join(releasesDir, `.stage-${manifest.sha256}-${process.pid}`);
  const releaseDir = join(releasesDir, manifest.sha256);
  const releaseRelative = `releases/${manifest.sha256}`;
  const repairing = currentTarget === releaseRelative;
  const previousTarget = repairing ? await readSymlinkTarget(previousLink) : currentTarget;
  const rollbackTarget = previousTarget === releaseRelative ? undefined : previousTarget;
  const pendingForRelease: ReleasePendingActivation = {
    kind: 'release',
    version: manifest.version,
    sha256: manifest.sha256,
    ...('sha512' in manifest ? { sha512: manifest.sha512 } : {}),
    target: releaseRelative,
    rollbackTarget: rollbackTarget ?? null,
    repairing,
    previousTarget: previousTarget ?? null,
    phase: 'activating',
  };
  await rm(stagingDir, { recursive: true, force: true });
  await mkdir(stagingDir, { recursive: true, mode: 0o755 });
  try {
    const scriptPath = join(stagingDir, 'stack-proxy.mjs');
    await writeFile(scriptPath, bytes, { mode: 0o644 });
    await writeFile(join(stagingDir, 'version.txt'), `${manifest.version}\n`, { mode: 0o644 });
    await writeFile(join(stagingDir, 'sha256.txt'), `${manifest.sha256}\n`, { mode: 0o644 });
    throwIfAborted(signal);
    await invokeCheckSyntax(scriptPath);
    throwIfAborted(signal);
    if (repairing) {
      // The live release is about to be overwritten in place; persist the rollback plan first.
      await writePendingActivation({ ...pendingForRelease, phase: 'activating' });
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
      throwIfAborted(signal);
      // Persist the rollback plan before swapping the live current symlink.
      await writePendingActivation({ ...pendingForRelease, phase: 'prepared' });
    }
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  // Live update: swap current, restart only kilo-proxy.service and verify readiness.
  throwIfAborted(signal);
  if (!repairing) {
    await atomicSymlink(currentLink, releaseRelative);
  }
  const becameReady = await confirmReleaseReady(pendingForRelease);
  if (becameReady) {
    await markPhaseReady(pendingForRelease);
    return await finalizePendingActivation(pendingForRelease);
  }

  // Automatic rollback to previous release (or baked image if there was no previous override).
  return await rollbackActivation(pendingForRelease);
}

async function boundedDownload(url: string, signal?: AbortSignal): Promise<Uint8Array> {
  throwIfAborted(signal);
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

const envSchema = z.object({
  KILO_PROXY_RELEASE_PARAM: awsStackProxyEnvKeySchemas.KILO_PROXY_RELEASE_PARAM,
  KILO_PROXY_STATE_DIR: awsStackProxyEnvFilePathSchema.optional(),
  KILO_PROXY_KEYS_FILE: awsStackProxyEnvFilePathSchema.optional(),
  KILO_READY_FILE: awsStackProxyEnvFilePathSchema.optional(),
});

async function runCli(modeArg: string | undefined) {
  if (modeArg && modeArg !== 'live') throw new Error('Usage: proxy-updater [live]');
  const env = envSchema.parse(process.env);
  const keysPath = env.KILO_PROXY_KEYS_FILE ?? DEFAULT_KEYS_FILE;
  const keysStat = await lstat(keysPath);
  if (!keysStat.isFile()) throw new Error('Release keys file missing');
  const keys = releaseKeySetSchema.parse(JSON.parse(await readFile(keysPath, 'utf8')));
  const role = createInstanceRole();
  const identity = await role.identity();
  const aws = createProxyControlAws({ role, identity });
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    const result = await runProxyUpdate({
      stateDir: env.KILO_PROXY_STATE_DIR ?? DEFAULT_STATE_DIR,
      readyFile: env.KILO_READY_FILE ?? DEFAULT_READY_FILE,
      keys,
      readReleaseParameter: signal => aws.readParameter(env.KILO_PROXY_RELEASE_PARAM, signal),
      downloadBytes: (url, signal) => boundedDownload(url, signal),
      checkSyntax: (filePath, signal) => checkProxySyntax(filePath, signal ? { signal } : {}),
      restartProxy: signal => restartProxyService(signal ? { signal } : {}),
      signal: controller.signal,
    });
    console.log(JSON.stringify(result));
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
  }
}

if (isEntrypoint(process.argv[1], import.meta.url)) {
  void runCli(process.argv[2]).catch((error: unknown) => {
    const detail = error instanceof Error ? error.message.slice(0, 300) : 'unknown error';
    console.error(`proxy-updater failed: ${detail}`);
    process.exitCode = 1;
  });
}
