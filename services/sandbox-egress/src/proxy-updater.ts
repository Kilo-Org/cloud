import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  AWS_STACK_PROXY_VM_ENDPOINT_SOURCE_PORT_CAPABILITY,
  awsStackProxyEnvFilePathSchema,
  awsStackProxyEnvKeySchemas,
} from '@kilocode/worker-utils/aws-stack-proxy';
import { isEntrypoint } from './entrypoint.js';
import { createInstanceRole, createProxyControlAws } from './proxy-aws.js';
import {
  MAX_RELEASE_BYTES,
  parseProxyReleaseManifest,
  verifyProxyReleaseDigests,
  verifyProxyReleaseSignature,
  type ReleaseKeySet,
} from './proxy-release.js';

export { canonicalProxyReleasePayload, verifyProxyReleaseSignature } from './proxy-release.js';
export type { ProxyReleaseManifest, ReleaseKeySet } from './proxy-release.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_STATE_DIR = '/var/lib/kilo-proxy';
export const DEFAULT_KEYS_FILE = '/opt/kilo/proxy/release-keys.json';
export const DEFAULT_READY_FILE = '/run/kilo-proxy/ready';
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
  /** Reject signed bundles that do not read the VM endpoint source-port setting. */
  requireVmEndpointSourcePort?: boolean;
  readReleaseParameter: () => Promise<string | undefined>;
  downloadBytes: (url: string) => Promise<Uint8Array>;
  checkSyntax: (filePath: string) => Promise<void>;
  restartProxy: () => Promise<void>;
  hasReadyMarker?: (path: string) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  readyTimeoutMs?: number;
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
  const failedFile = join(deps.stateDir, 'failed-sha256');
  const releasesDir = join(deps.stateDir, 'releases');

  await mkdir(releasesDir, { recursive: true, mode: 0o755 });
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
    await rm(currentLink, { force: true });
    if (await restartAndConfirmReady()) {
      await rm(failedFile, { force: true });
      return { status: 'reverted_to_baked' };
    }
    await atomicSymlink(currentLink, existingTarget);
    await rm(deps.readyFile, { force: true });
    await deps.restartProxy();
    throw new Error('Baked proxy did not become ready; restored previous release');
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

  const requireSourcePortCapability = deps.requireVmEndpointSourcePort === true;
  const supportsSourcePortSetting = (bytes: Uint8Array) =>
    !requireSourcePortCapability ||
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).includes(
      AWS_STACK_PROXY_VM_ENDPOINT_SOURCE_PORT_CAPABILITY
    );

  let currentTarget = await readSymlinkTarget(currentLink);
  let currentSha = currentTarget
    ? await readOptionalFile(join(deps.stateDir, currentTarget, 'sha256.txt'))
    : undefined;
  if (requireSourcePortCapability && currentTarget) {
    const currentScript = await readFile(
      join(deps.stateDir, currentTarget, 'stack-proxy.mjs')
    ).catch(() => undefined);
    if (currentScript && !supportsSourcePortSetting(currentScript)) {
      await rm(currentLink, { force: true });
      if (!(await restartAndConfirmReady())) {
        await atomicSymlink(currentLink, currentTarget);
        await rm(deps.readyFile, { force: true });
        await deps.restartProxy();
        throw new Error('Baked proxy did not become ready; restored previous release');
      }
      currentTarget = undefined;
      currentSha = undefined;
    }
  }
  if (currentSha === manifest.sha256) {
    try {
      const currentBytes = await readFile(join(currentLink, 'stack-proxy.mjs'));
      verifyProxyReleaseDigests(currentBytes, manifest);
      if (supportsSourcePortSetting(currentBytes))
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
  if (!supportsSourcePortSetting(bytes))
    throw new Error('Proxy release does not read the required VM endpoint source-port setting');

  const stagingDir = join(releasesDir, `.stage-${manifest.sha256}-${process.pid}`);
  const releaseDir = join(releasesDir, manifest.sha256);
  const releaseRelative = `releases/${manifest.sha256}`;
  const repairing = currentTarget === releaseRelative;
  const previous = repairing ? await readSymlinkTarget(previousLink) : currentTarget;
  const rollbackTarget = previous === releaseRelative ? undefined : previous;
  await rm(stagingDir, { recursive: true, force: true });
  await mkdir(stagingDir, { recursive: true, mode: 0o755 });
  try {
    const scriptPath = join(stagingDir, 'stack-proxy.mjs');
    await writeFile(scriptPath, bytes, { mode: 0o644 });
    await writeFile(join(stagingDir, 'version.txt'), `${manifest.version}\n`, { mode: 0o644 });
    await writeFile(join(stagingDir, 'sha256.txt'), `${manifest.sha256}\n`, { mode: 0o644 });
    await deps.checkSyntax(scriptPath);
    if (repairing && existsSync(releaseDir)) {
      // Never unlink the directory that current points at, even briefly.
      await rename(join(stagingDir, 'version.txt'), join(releaseDir, 'version.txt'));
      await rename(join(stagingDir, 'sha256.txt'), join(releaseDir, 'sha256.txt'));
      await rename(scriptPath, join(releaseDir, 'stack-proxy.mjs'));
      await rm(stagingDir, { recursive: true, force: true });
    } else {
      if (existsSync(releaseDir)) {
        await rm(releaseDir, { recursive: true, force: true });
      }
      await rename(stagingDir, releaseDir);
    }
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  // Live update: swap current, restart only kilo-proxy.service and verify readiness.
  if (!repairing) {
    if (currentTarget) await atomicSymlink(previousLink, currentTarget);
    await atomicSymlink(currentLink, releaseRelative);
  }
  const becameReady = await restartAndConfirmReady();
  if (becameReady) {
    await rm(failedFile, { force: true });
    await pruneOldReleases(deps.stateDir, [releaseRelative, rollbackTarget]);
    return { status: 'updated', version: manifest.version, sha256: manifest.sha256 };
  }

  // Automatic rollback to previous release (or baked image if there was no previous override).
  await writeFile(failedFile, `${manifest.sha256}\n`, { mode: 0o644 });
  if (rollbackTarget) {
    await atomicSymlink(currentLink, rollbackTarget);
  } else {
    await rm(currentLink, { force: true });
  }
  await rm(deps.readyFile, { force: true });
  await deps.restartProxy();
  return { status: 'rolled_back', version: manifest.version, sha256: manifest.sha256 };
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

const envSchema = z.object({
  KILO_PROXY_RELEASE_PARAM: awsStackProxyEnvKeySchemas.KILO_PROXY_RELEASE_PARAM,
  KILO_PROXY_STATE_DIR: awsStackProxyEnvFilePathSchema.optional(),
  KILO_PROXY_KEYS_FILE: awsStackProxyEnvFilePathSchema.optional(),
  KILO_READY_FILE: awsStackProxyEnvFilePathSchema.optional(),
  KILO_VM_ENDPOINT_REQUIRE_PRIVILEGED_PORT:
    awsStackProxyEnvKeySchemas.KILO_VM_ENDPOINT_REQUIRE_PRIVILEGED_PORT.optional(),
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
  const result = await runProxyUpdate({
    stateDir: env.KILO_PROXY_STATE_DIR ?? DEFAULT_STATE_DIR,
    readyFile: env.KILO_READY_FILE ?? DEFAULT_READY_FILE,
    keys,
    requireVmEndpointSourcePort: env.KILO_VM_ENDPOINT_REQUIRE_PRIVILEGED_PORT === 'true',
    readReleaseParameter: () => aws.readParameter(env.KILO_PROXY_RELEASE_PARAM),
    downloadBytes: boundedDownload,
    checkSyntax: async filePath => {
      await execFileAsync('/usr/local/bin/node', ['--check', filePath]);
    },
    restartProxy: async () => {
      await execFileAsync('systemctl', ['restart', 'kilo-proxy.service']);
    },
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
