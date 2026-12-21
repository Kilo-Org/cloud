import { createAwsCloudformationClient } from '@kilocode/worker-utils/aws-cloudformation';
import {
  assumeAwsRole,
  awsCredentialsSchema,
  AwsRequestError,
  type AwsCredentials,
  type AwsFetch,
} from '@kilocode/worker-utils/aws-client';
import type { AwsEc2ByocConfiguration } from '@kilocode/worker-utils/aws-ec2';
import { awsRoleArnSchema } from '@kilocode/worker-utils/aws-byoc';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { Env } from '../types.js';
import {
  readCloudAgentNextSecret,
  readCloudAgentNextSecrets,
  type CloudAgentNextSecretsEnv,
} from '../secrets.js';
import { createAwsObjectStore } from '../agent-sandbox/aws/object-store.js';
import { ByocAwsProviderError } from './aws-errors.js';

export type AwsAccountConfiguration = Pick<
  AwsEc2ByocConfiguration,
  'region' | 'roleArn' | 'externalId' | 'bucket' | 'stackId'
>;

/** The bootstrap principal and the one role it may assume, both validated. */
export type AwsBootstrapConfiguration = { credentials: AwsCredentials; roleArn: string };

/** One bundle version's bootstrap configuration and the digest that keys its cached sessions. */
export type AwsBootstrapSnapshot = {
  configuration: AwsBootstrapConfiguration;
  fingerprint: string;
};

const BOOTSTRAP_NAMES = ['AWS_BYOC_CREDENTIALS', 'AWS_BYOC_KILO_ROLE_ARN'] as const;

/**
 * The Hop-1 Kilo role session is tenant-neutral and only depends on the platform bootstrap
 * principal and Kilo role ARN, so it is reused across isolate calls until it refreshes.
 */
export const MAX_KILO_ROLE_CACHE_ENTRIES = 32;
export const KILO_ROLE_REFRESH_MARGIN_MS = 15 * 60_000;
export const KILO_ROLE_CACHE_TTL_MS = 15 * 60_000;

export type AwsKiloRoleCacheOptions = {
  /** An already-computed bootstrap fingerprint, avoiding a redundant hash. */
  fingerprint?: string;
  /**
   * Share an in-flight Hop-1 assumption with concurrent callers in the same I/O context. Disabled
   * by default: the cache is isolate-wide, and Cloudflare Workers isolate each request's I/O
   * context, so awaiting another request's pending fetch fails. Callers that opt in scope it to
   * one invocation with `coalesceScope`.
   */
  coalesceInFlight?: boolean;
  /**
   * Isolates in-flight coalescing to one invocation or runtime handle. Callers with distinct
   * scopes never share pending I/O.
   */
  coalesceScope?: object;
};

type KiloRoleCacheEntry = { credentials: AwsCredentials; expiresAt: number };

type KiloRoleInFlight = {
  promise: Promise<AwsCredentials>;
  controller: AbortController;
  waiting: number;
};

type KiloRoleInFlightRegistry = Map<string, KiloRoleInFlight>;

const kiloRoleCache = new Map<string, KiloRoleCacheEntry>();
const kiloRoleInFlight: KiloRoleInFlightRegistry = new Map();
const scopedKiloRoleInFlight = new WeakMap<object, KiloRoleInFlightRegistry>();
const scopedKiloRoleInFlightMaps = new Set<KiloRoleInFlightRegistry>();
const kiloRoleFingerprintGenerations = new Map<string, number>();
const kiloRolePendingAssumptions = new Map<string, number>();
let kiloRoleCacheGeneration = 0;

type KiloRoleCacheGuard = {
  epoch: number;
  fingerprint: string;
  fingerprintGeneration: number;
};

function beginKiloRoleAssumption(fingerprint: string): KiloRoleCacheGuard {
  kiloRolePendingAssumptions.set(
    fingerprint,
    (kiloRolePendingAssumptions.get(fingerprint) ?? 0) + 1
  );
  return {
    epoch: kiloRoleCacheGeneration,
    fingerprint,
    fingerprintGeneration: kiloRoleFingerprintGenerations.get(fingerprint) ?? 0,
  };
}

function finishKiloRoleAssumption(guard: KiloRoleCacheGuard) {
  const pending = (kiloRolePendingAssumptions.get(guard.fingerprint) ?? 1) - 1;
  if (pending > 0) {
    kiloRolePendingAssumptions.set(guard.fingerprint, pending);
    return;
  }
  kiloRolePendingAssumptions.delete(guard.fingerprint);
  kiloRoleFingerprintGenerations.delete(guard.fingerprint);
}

function isCurrentKiloRoleAssumption(guard: KiloRoleCacheGuard): boolean {
  return (
    guard.epoch === kiloRoleCacheGeneration &&
    guard.fingerprintGeneration === (kiloRoleFingerprintGenerations.get(guard.fingerprint) ?? 0)
  );
}

function inFlightRegistry(scope?: object): KiloRoleInFlightRegistry {
  if (scope === undefined) return kiloRoleInFlight;
  let registry = scopedKiloRoleInFlight.get(scope);
  if (registry === undefined) {
    registry = new Map();
    scopedKiloRoleInFlight.set(scope, registry);
  }
  return registry;
}

function deleteInFlightEntry(
  registry: KiloRoleInFlightRegistry,
  fingerprint: string,
  entry?: KiloRoleInFlight
) {
  if (entry !== undefined && registry.get(fingerprint) !== entry) return;
  registry.delete(fingerprint);
  if (registry !== kiloRoleInFlight && registry.size === 0)
    scopedKiloRoleInFlightMaps.delete(registry);
}

/** Clears cached Hop-1 credentials and any coalesced assumptions, for one fingerprint or all. */
export function invalidateAwsKiloRoleCache(fingerprint?: string) {
  if (fingerprint === undefined) {
    kiloRoleCacheGeneration++;
    kiloRoleCache.clear();
    kiloRoleInFlight.clear();
    for (const registry of scopedKiloRoleInFlightMaps) registry.clear();
    scopedKiloRoleInFlightMaps.clear();
    return;
  }
  kiloRoleCache.delete(fingerprint);
  kiloRoleInFlight.delete(fingerprint);
  for (const registry of scopedKiloRoleInFlightMaps) {
    registry.delete(fingerprint);
    if (registry.size === 0) scopedKiloRoleInFlightMaps.delete(registry);
  }
  if (kiloRolePendingAssumptions.has(fingerprint)) {
    kiloRoleFingerprintGenerations.set(
      fingerprint,
      (kiloRoleFingerprintGenerations.get(fingerprint) ?? 0) + 1
    );
  }
}

function pruneExpiredKiloRoleEntries(now: number) {
  for (const [key, entry] of kiloRoleCache) {
    if (entry.expiresAt <= now) kiloRoleCache.delete(key);
  }
}

function cachedKiloRole(fingerprint: string, now: number): AwsCredentials | undefined {
  pruneExpiredKiloRoleEntries(now);
  const entry = kiloRoleCache.get(fingerprint);
  if (entry === undefined) return undefined;
  if (entry.expiresAt <= now) {
    kiloRoleCache.delete(fingerprint);
    return undefined;
  }
  // Refresh recency so the least recently used entry is evicted first.
  kiloRoleCache.delete(fingerprint);
  kiloRoleCache.set(fingerprint, entry);
  return entry.credentials;
}

function cacheKiloRole(fingerprint: string, credentials: AwsCredentials, now: number) {
  const expiresAt = credentials.expiresAt;
  if (expiresAt === undefined) return;
  const validUntil = Math.min(
    expiresAt - KILO_ROLE_REFRESH_MARGIN_MS,
    now + KILO_ROLE_CACHE_TTL_MS
  );
  if (validUntil <= now) return;
  kiloRoleCache.delete(fingerprint);
  kiloRoleCache.set(fingerprint, { credentials, expiresAt: validUntil });
  while (kiloRoleCache.size > MAX_KILO_ROLE_CACHE_ENTRIES) {
    const oldest = kiloRoleCache.keys().next().value;
    if (oldest === undefined) break;
    kiloRoleCache.delete(oldest);
  }
}

async function bootstrapFingerprint(configuration: AwsBootstrapConfiguration): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(
      `${configuration.roleArn}\n${JSON.stringify(configuration.credentials)}`
    )
  );
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

function waitForKiloRole(
  registry: KiloRoleInFlightRegistry,
  fingerprint: string,
  entry: KiloRoleInFlight,
  signal?: AbortSignal
) {
  if (signal === undefined) {
    entry.waiting++;
    return entry.promise.finally(() => {
      entry.waiting--;
    });
  }
  signal.throwIfAborted();
  entry.waiting++;
  return new Promise<AwsCredentials>((resolve, reject) => {
    let settled = false;
    const leave = (settle: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      entry.waiting--;
      settle();
    };
    const onAbort = () => {
      leave(() => reject(abortReason(signal)));
      // Abort the shared transport only when every joined caller has aborted, and evict the entry
      // immediately so a later caller cannot join an assumption that is already being aborted.
      if (entry.waiting <= 0) {
        deleteInFlightEntry(registry, fingerprint, entry);
        entry.controller.abort();
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      credentials => leave(() => resolve(credentials)),
      error => leave(() => reject(error))
    );
  });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * A retryable broker outage keeps its own error so the caller retries once STS answers; a missing,
 * ungranted or malformed value is not ready and no retry can fix it.
 */
function bootstrapFailure(error: unknown): Error {
  return error instanceof SecretUnavailableError && error.retryable
    ? error
    : new ByocAwsProviderError('byoc_aws_not_ready');
}

/** Reads the Kilo role ARN the bootstrap principal assumes; an invalid or unreadable one is not ready. */
export async function readAwsKiloRoleArn(
  env: CloudAgentNextSecretsEnv,
  ctx?: SecretsExecutionContext
): Promise<string> {
  const raw = await readCloudAgentNextSecret(env, 'AWS_BYOC_KILO_ROLE_ARN', ctx).catch(error => {
    throw bootstrapFailure(error);
  });
  const roleArn = awsRoleArnSchema.safeParse(raw);
  if (!roleArn.success) throw new ByocAwsProviderError('byoc_aws_not_ready');
  return roleArn.data;
}

/**
 * Reads the bootstrap principal (Infisical → STS in production) and its role from one bundle
 * version, and validates both. A failed read, malformed JSON or an invalid ARN is the same
 * `byoc_aws_not_ready` the runtime reports, never a raw schema or bundle error.
 */
export async function readAwsBootstrapConfiguration(
  env: CloudAgentNextSecretsEnv,
  ctx?: SecretsExecutionContext
): Promise<AwsBootstrapConfiguration> {
  const values = await readCloudAgentNextSecrets(env, BOOTSTRAP_NAMES, ctx).catch(error => {
    throw bootstrapFailure(error);
  });
  const credentials = awsCredentialsSchema.safeParse(parseJson(values.AWS_BYOC_CREDENTIALS ?? ''));
  const roleArn = awsRoleArnSchema.safeParse(values.AWS_BYOC_KILO_ROLE_ARN ?? '');
  if (!credentials.success || !roleArn.success)
    throw new ByocAwsProviderError('byoc_aws_not_ready');
  return { credentials: credentials.data, roleArn: roleArn.data };
}

/**
 * The bootstrap configuration and a digest of it, from one bundle version. Customer sessions are
 * cached by the digest, so one snapshot must both key the cache and mint the session: reading
 * twice lets a revalidation land in between and caches a session under another snapshot's key.
 */
export async function readAwsBootstrapSnapshot(
  env: CloudAgentNextSecretsEnv,
  ctx?: SecretsExecutionContext
): Promise<AwsBootstrapSnapshot> {
  const configuration = await readAwsBootstrapConfiguration(env, ctx);
  return { configuration, fingerprint: await bootstrapFingerprint(configuration) };
}

function assumeAwsKiloRoleUncached(
  configuration: AwsBootstrapConfiguration,
  fetch?: AwsFetch,
  signal?: AbortSignal
) {
  return assumeAwsRole({
    credentials: configuration.credentials,
    region: 'us-east-1',
    roleArn: configuration.roleArn,
    fetch,
    signal,
  });
}

/** Assumes the fixed Kilo role from an already-read, already-validated bootstrap configuration. */
export async function assumeAwsKiloRoleFrom(
  configuration: AwsBootstrapConfiguration,
  fetch?: AwsFetch,
  signal?: AbortSignal,
  options: AwsKiloRoleCacheOptions = {}
): Promise<AwsCredentials> {
  signal?.throwIfAborted();
  // A custom transport must stay isolated from the isolate-wide cache.
  if (fetch !== undefined && fetch !== globalThis.fetch)
    return assumeAwsKiloRoleUncached(configuration, fetch, signal);
  const fingerprint = options.fingerprint ?? (await bootstrapFingerprint(configuration));
  signal?.throwIfAborted();
  const cached = cachedKiloRole(fingerprint, Date.now());
  if (cached !== undefined) return cached;
  const coalesceInFlight = options.coalesceInFlight ?? false;
  if (!coalesceInFlight) {
    const guard = beginKiloRoleAssumption(fingerprint);
    try {
      const credentials = await assumeAwsKiloRoleUncached(configuration, fetch, signal);
      if (isCurrentKiloRoleAssumption(guard)) cacheKiloRole(fingerprint, credentials, Date.now());
      return credentials;
    } finally {
      finishKiloRoleAssumption(guard);
    }
  }
  const registry = inFlightRegistry(options.coalesceScope);
  const existing = registry.get(fingerprint);
  if (existing !== undefined) {
    if (!existing.controller.signal.aborted)
      return waitForKiloRole(registry, fingerprint, existing, signal);
    deleteInFlightEntry(registry, fingerprint, existing);
  }
  const controller = new AbortController();
  const guard = beginKiloRoleAssumption(fingerprint);
  const entry = {
    controller,
    waiting: 0,
    promise: undefined as unknown as Promise<AwsCredentials>,
  } satisfies KiloRoleInFlight;
  const request = assumeAwsKiloRoleUncached(configuration, fetch, controller.signal).then(
    credentials => {
      if (!controller.signal.aborted && isCurrentKiloRoleAssumption(guard))
        cacheKiloRole(fingerprint, credentials, Date.now());
      return credentials;
    }
  );
  entry.promise = request;
  registry.set(fingerprint, entry);
  if (registry !== kiloRoleInFlight) scopedKiloRoleInFlightMaps.add(registry);
  const clear = () => {
    deleteInFlightEntry(registry, fingerprint, entry);
    finishKiloRoleAssumption(guard);
  };
  request.then(clear, clear);
  return waitForKiloRole(registry, fingerprint, entry, signal);
}

/** Runtime and onboarding use the same platform role and credential configuration. */
export async function assumeAwsKiloRole(
  env: CloudAgentNextSecretsEnv,
  ctx?: SecretsExecutionContext,
  fetch?: AwsFetch,
  signal?: AbortSignal
) {
  return assumeAwsKiloRoleFrom(await readAwsBootstrapConfiguration(env, ctx), fetch, signal);
}

/** Runtime, egress and builds use the same two-hop role trust and scoped S3 and stack transport. */
export async function awsAccountAccess<Config extends AwsAccountConfiguration>(
  env: Env,
  configuration: Config,
  ctx?: SecretsExecutionContext,
  bootstrap?: AwsBootstrapConfiguration,
  options: AwsKiloRoleCacheOptions = {}
) {
  try {
    const kilo = await assumeAwsKiloRoleFrom(
      bootstrap ?? (await readAwsBootstrapConfiguration(env, ctx)),
      undefined,
      undefined,
      options
    );
    const credentials = await assumeAwsRole({
      credentials: kilo,
      region: configuration.region,
      roleArn: configuration.roleArn,
      externalId: configuration.externalId,
    });
    if (credentials.expiresAt === undefined) throw new ByocAwsProviderError('byoc_aws_not_ready');
    const cloudformation = createAwsCloudformationClient({
      credentials,
      region: configuration.region,
    });
    return {
      config: configuration,
      credentials,
      expiresAt: credentials.expiresAt,
      readStack: (identity: string, signal?: AbortSignal) =>
        cloudformation.describeStack(identity, signal),
      objects: createAwsObjectStore({
        credentials,
        region: configuration.region,
        bucket: configuration.bucket,
      }),
    };
  } catch (error) {
    if (error instanceof AwsRequestError && error.status === 403)
      throw new ByocAwsProviderError('byoc_aws_forbidden');
    throw error;
  }
}
