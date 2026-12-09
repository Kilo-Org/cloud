import { execFile } from 'node:child_process';
import { createHash, verify } from 'node:crypto';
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
import { awsStackProxyVersionSchema } from '@kilocode/worker-utils/aws-stack-proxy';
import { isEntrypoint } from './entrypoint.js';
import { createInstanceRole, createProxyControlAws } from './proxy-aws.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_STATE_DIR = '/var/lib/kilo-proxy';
export const DEFAULT_KEYS_FILE = '/opt/kilo/proxy/release-keys.json';
export const DEFAULT_READY_FILE = '/run/kilo-proxy/ready';
const MAX_RELEASE_BYTES = 16 * 1024 * 1024;
const SHA256_RE = /^[a-f0-9]{64}$/;

export const proxyReleaseManifestSchema = z
  .object({
    format: z.literal(1),
    version: awsStackProxyVersionSchema,
    url: z.url(),
    sha256: z.string().regex(SHA256_RE),
    keyId: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
    signature: z.string().min(1).max(1024),
  })
  .strict()
  .refine(
    value => {
      const parsed = new URL(value.url);
      return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
    },
    { message: 'Release URL must be an HTTPS URL without embedded credentials' }
  );
export type ProxyReleaseManifest = z.infer<typeof proxyReleaseManifestSchema>;

export const releaseKeySetSchema = z.record(
  z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  z.string().min(1)
);
export type ReleaseKeySet = z.infer<typeof releaseKeySetSchema>;

/** Deterministic canonical bytes signed by Ed25519 for proxy release manifests. */
export function canonicalProxyReleasePayload(
  manifest: Omit<ProxyReleaseManifest, 'signature'>
): Buffer {
  return Buffer.from(
    `kilo-proxy-release-v1\n${manifest.version}\n${manifest.url}\n${manifest.sha256}\n${manifest.keyId}\n`,
    'utf8'
  );
}

/** Verifies an Ed25519 manifest signature against the baked public key set. */
export function verifyProxyReleaseSignature(
  manifest: ProxyReleaseManifest,
  keys: ReleaseKeySet
): boolean {
  const publicKey = keys[manifest.keyId];
  if (!publicKey) return false;
  try {
    const signature = Buffer.from(manifest.signature, 'base64');
    if (signature.byteLength === 0) return false;
    return verify(null, canonicalProxyReleasePayload(manifest), publicKey, signature);
  } catch {
    return false;
  }
}

export type ProxyUpdateResult =
  | { status: 'baked' }
  | { status: 'reverted_to_baked' }
  | { status: 'up_to_date'; version: string; sha256: string }
  | { status: 'skipped_failed'; sha256: string }
  | { status: 'staged'; version: string; sha256: string }
  | { status: 'updated'; version: string; sha256: string }
  | { status: 'rolled_back'; version: string; sha256: string };

export interface ProxyUpdaterDeps {
  mode: 'boot' | 'live';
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
 * Evaluates the stack's SSM proxy-release parameter, verifies Ed25519 signature + SHA-256 +
 * syntax check, atomically swaps `/var/lib/kilo-proxy/current`, and in live mode restarts only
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

  if (!raw || raw === 'baked') {
    const existingTarget = await readSymlinkTarget(currentLink);
    if (!existingTarget) return { status: 'baked' };
    await rm(currentLink, { force: true });
    await rm(failedFile, { force: true });
    if (deps.mode === 'live') {
      await rm(deps.readyFile, { force: true });
      await deps.restartProxy();
      await waitForReady({
        readyFile: deps.readyFile,
        hasReadyMarker: hasReady,
        timeoutMs: deps.readyTimeoutMs ?? 30_000,
        sleep,
        now,
      });
    }
    return { status: 'reverted_to_baked' };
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
    return { status: 'up_to_date', version: manifest.version, sha256: manifest.sha256 };
  }

  const failedSha = await readOptionalFile(failedFile);
  if (failedSha === manifest.sha256) {
    return { status: 'skipped_failed', sha256: manifest.sha256 };
  }

  const bytes = await deps.downloadBytes(manifest.url);
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_RELEASE_BYTES) {
    throw new Error(`Proxy release size out of bounds (${bytes.byteLength} bytes)`);
  }
  const actualSha = createHash('sha256').update(bytes).digest('hex');
  if (actualSha !== manifest.sha256) {
    throw new Error(
      `Proxy release SHA-256 mismatch (expected ${manifest.sha256}, got ${actualSha})`
    );
  }

  const stagingDir = join(releasesDir, `.stage-${manifest.sha256}-${process.pid}`);
  const releaseDir = join(releasesDir, manifest.sha256);
  const releaseRelative = `releases/${manifest.sha256}`;
  await rm(stagingDir, { recursive: true, force: true });
  await mkdir(stagingDir, { recursive: true, mode: 0o755 });
  try {
    const scriptPath = join(stagingDir, 'stack-proxy.mjs');
    await writeFile(scriptPath, bytes, { mode: 0o644 });
    await writeFile(join(stagingDir, 'version.txt'), `${manifest.version}\n`, { mode: 0o644 });
    await writeFile(join(stagingDir, 'sha256.txt'), `${manifest.sha256}\n`, { mode: 0o644 });
    await deps.checkSyntax(scriptPath);
    if (existsSync(releaseDir)) {
      await rm(releaseDir, { recursive: true, force: true });
    }
    await rename(stagingDir, releaseDir);
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  if (deps.mode === 'boot') {
    // A boot cannot prove readiness before the claim, so it only stages. The live timer activates
    // the release with a readiness check and rolls back if the candidate fails.
    await pruneOldReleases(deps.stateDir, [releaseRelative, currentTarget]);
    return { status: 'staged', version: manifest.version, sha256: manifest.sha256 };
  }

  // Live update: swap current, restart only kilo-proxy.service and verify readiness.
  if (currentTarget) {
    await atomicSymlink(previousLink, currentTarget);
  }
  await atomicSymlink(currentLink, releaseRelative);
  await rm(deps.readyFile, { force: true });
  let becameReady = false;
  try {
    await deps.restartProxy();
    becameReady = await waitForReady({
      readyFile: deps.readyFile,
      hasReadyMarker: hasReady,
      timeoutMs: deps.readyTimeoutMs ?? 30_000,
      sleep,
      now,
    });
  } catch {
    // A restart error is not readiness. Fall through and restore the known-good release.
    becameReady = false;
  }

  if (becameReady) {
    await rm(failedFile, { force: true });
    await pruneOldReleases(deps.stateDir, [releaseRelative, currentTarget]);
    return { status: 'updated', version: manifest.version, sha256: manifest.sha256 };
  }

  // Automatic rollback to previous release (or baked image if there was no previous override).
  await writeFile(failedFile, `${manifest.sha256}\n`, { mode: 0o644 });
  if (currentTarget) {
    await atomicSymlink(currentLink, currentTarget);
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
  KILO_PROXY_RELEASE_PARAM: z.string().min(1),
  KILO_PROXY_STATE_DIR: z.string().min(1).optional(),
  KILO_PROXY_KEYS_FILE: z.string().min(1).optional(),
  KILO_READY_FILE: z.string().min(1).optional(),
});

async function runCli(modeArg: string | undefined) {
  const mode = modeArg === 'boot' ? 'boot' : modeArg === 'live' || !modeArg ? 'live' : undefined;
  if (!mode) throw new Error('Usage: proxy-updater [boot|live]');
  const env = envSchema.parse(process.env);
  const keysPath = env.KILO_PROXY_KEYS_FILE ?? DEFAULT_KEYS_FILE;
  const keysStat = await lstat(keysPath);
  if (!keysStat.isFile()) throw new Error('Release keys file missing');
  const keys = releaseKeySetSchema.parse(JSON.parse(await readFile(keysPath, 'utf8')));
  const role = createInstanceRole();
  const identity = await role.identity();
  const aws = createProxyControlAws({ role, identity });
  const result = await runProxyUpdate({
    mode,
    stateDir: env.KILO_PROXY_STATE_DIR ?? DEFAULT_STATE_DIR,
    readyFile: env.KILO_READY_FILE ?? DEFAULT_READY_FILE,
    keys,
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
