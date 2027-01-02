import { z } from 'zod';
import type { EnvironmentReference } from '@kilocode/cloud-agent-profile';
import { awsEc2FilesystemBase, parseAwsEc2FilesystemBase } from '../byoc/aws-ec2-provider.js';
import {
  decryptAwsEc2ByocConfiguration,
  fetchAwsByocConnection,
  resolveAwsEc2ByocConfiguration,
} from '../byoc/aws-credential-resolver.js';
import { ByocAwsProviderError, isTransientAwsRequestError } from '../byoc/aws-errors.js';
import { createAwsEc2RuntimeAccess } from '../byoc/aws-ec2-runtime.js';
import { byocOwnerKey, enrolledByocOwner, type ByocOwner } from '../byoc/owner.js';
import type { Env } from '../types.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';

export const awsEc2BuildTargetSchema = z
  .object({
    provider: z.literal('aws-ec2'),
    instance: z.literal('aws-ec2-8g'),
    credentialId: z.uuid(),
    baseImage: z.string().max(256),
  })
  .strict()
  .refine(
    target => parseAwsEc2FilesystemBase(target.baseImage)?.connectionId === target.credentialId
  );

export type AwsEc2BuilderAllocation = {
  sandboxId: `ses-${string}`;
  allocationId: string;
  environmentId: string;
  buildId: string;
  actorUserId: string;
  owner: EnvironmentReference['owner'];
  provider: 'aws-ec2';
  target: z.infer<typeof awsEc2BuildTargetSchema>;
};
export function awsBuildOwner(owner: EnvironmentReference['owner']): ByocOwner {
  return owner.type === 'organization' ? { organizationId: owner.id } : { userId: owner.id };
}

export const MAX_RUNTIME_ACCESS_CACHE_ENTRIES = 64;
export const RUNTIME_ACCESS_CACHE_TTL_MS = 15 * 60_000;
export const MAX_CONNECTION_CACHE_ENTRIES = 64;
export const CONNECTION_CACHE_TTL_MS = 5_000;

type AwsEc2RuntimeAccessor = ReturnType<typeof createAwsEc2RuntimeAccess>;
type AwsByocConnection = Awaited<ReturnType<typeof fetchAwsByocConnection>>;
type AwsEc2Configuration = Awaited<ReturnType<typeof decryptAwsEc2ByocConfiguration>>;
type RuntimeAccessCacheEntry = {
  ownerKey: string;
  credentialId: string;
  runtime: AwsEc2RuntimeAccessor;
  expiresAt: number;
};
type ConnectionCacheEntry = {
  ownerKey: string;
  backendKey: string;
  connection: AwsByocConnection;
  configuration: AwsEc2Configuration;
  expiresAt: number;
};

const runtimeAccessCache = new Map<string, RuntimeAccessCacheEntry>();
const connectionCache = new Map<string, ConnectionCacheEntry>();
const connectionResolutionTokens = new Map<string, number>();
let nextConnectionResolutionToken = 0;

/** Admission cache entries never outlive this TTL, so invalidation versions can be pruned after it. */
export const AWS_BYOC_CONFIGURATION_CACHE_TTL_MS = 15_000;
const MAX_OWNER_INVALIDATION_EPOCHS = 1024;
let invalidationSequence = 0;
let globalInvalidationEpoch = 0;
const ownerInvalidationEpochs = new Map<string, { epoch: number; invalidatedAt: number }>();

function pruneExpiredOwnerInvalidationEpochs(now: number) {
  for (const [ownerKey, entry] of ownerInvalidationEpochs) {
    if (now - entry.invalidatedAt >= AWS_BYOC_CONFIGURATION_CACHE_TTL_MS) {
      ownerInvalidationEpochs.delete(ownerKey);
    }
  }
}

function storeOwnerInvalidationEpoch(ownerKey: string, epoch: number, now: number) {
  if (ownerInvalidationEpochs.has(ownerKey)) {
    ownerInvalidationEpochs.delete(ownerKey);
  } else if (ownerInvalidationEpochs.size >= MAX_OWNER_INVALIDATION_EPOCHS) {
    pruneExpiredOwnerInvalidationEpochs(now);
    while (ownerInvalidationEpochs.size >= MAX_OWNER_INVALIDATION_EPOCHS) {
      const oldest = ownerInvalidationEpochs.keys().next().value;
      if (oldest === undefined) break;
      ownerInvalidationEpochs.delete(oldest);
    }
  }
  ownerInvalidationEpochs.set(ownerKey, { epoch, invalidatedAt: now });
}

function bumpOwnerInvalidationEpoch(ownerKey: string, now: number) {
  storeOwnerInvalidationEpoch(ownerKey, ++invalidationSequence, now);
}

function currentInvalidationToken(ownerKey: string, now: number) {
  const existing = ownerInvalidationEpochs.get(ownerKey);
  if (
    existing !== undefined &&
    now - existing.invalidatedAt < AWS_BYOC_CONFIGURATION_CACHE_TTL_MS
  ) {
    ownerInvalidationEpochs.delete(ownerKey);
    ownerInvalidationEpochs.set(ownerKey, existing);
    return `${globalInvalidationEpoch}:${existing.epoch}`;
  }
  // Fresh epochs ensure an evicted or expired entry never reverts to a previously issued token.
  const epoch = ++invalidationSequence;
  storeOwnerInvalidationEpoch(ownerKey, epoch, now);
  return `${globalInvalidationEpoch}:${epoch}`;
}

/** Bounded, owner-scoped token that changes whenever the shared AWS target caches are invalidated. */
export function awsEc2BuildTargetInvalidationToken(
  owner: ByocOwner,
  now: number = Date.now()
): string {
  return currentInvalidationToken(byocOwnerKey(owner), now);
}

function runtimeAccessCacheKey(ownerKey: string, credentialId: string) {
  return `${ownerKey}\n${credentialId}`;
}

function connectionBackendKey(env: Env) {
  return `${env.KILOCODE_BACKEND_BASE_URL ?? ''}\n${env.ENVIRONMENT ?? ''}`;
}

function connectionCacheKey(ownerKey: string, backendKey: string) {
  return `${ownerKey}\n${backendKey}`;
}

function pruneExpiredRuntimeAccessEntries(now: number) {
  for (const [key, entry] of runtimeAccessCache) {
    if (entry.expiresAt <= now) runtimeAccessCache.delete(key);
  }
}

function pruneExpiredConnectionEntries(now: number) {
  for (const [key, entry] of connectionCache) {
    if (entry.expiresAt <= now) connectionCache.delete(key);
  }
}

function cachedRuntimeAccess(owner: ByocOwner, credentialId: string): AwsEc2RuntimeAccessor {
  const now = Date.now();
  pruneExpiredRuntimeAccessEntries(now);
  const ownerKey = byocOwnerKey(owner);
  const key = runtimeAccessCacheKey(ownerKey, credentialId);
  const existing = runtimeAccessCache.get(key);
  if (existing !== undefined) {
    runtimeAccessCache.delete(key);
    runtimeAccessCache.set(key, existing);
    return existing.runtime;
  }
  while (runtimeAccessCache.size >= MAX_RUNTIME_ACCESS_CACHE_ENTRIES) {
    const oldest = runtimeAccessCache.keys().next().value;
    if (oldest === undefined) break;
    runtimeAccessCache.delete(oldest);
  }
  const entry: RuntimeAccessCacheEntry = {
    ownerKey,
    credentialId,
    // Cross-request cache: reuse settled credentials and stack snapshots only, never another
    // request's in-flight AWS I/O promise.
    runtime: createAwsEc2RuntimeAccess(undefined, undefined, { coalesceInFlight: false }),
    expiresAt: now + RUNTIME_ACCESS_CACHE_TTL_MS,
  };
  runtimeAccessCache.set(key, entry);
  return entry.runtime;
}

function cachedConnection(env: Env, owner: ByocOwner): ConnectionCacheEntry | undefined {
  const now = Date.now();
  pruneExpiredConnectionEntries(now);
  const key = connectionCacheKey(byocOwnerKey(owner), connectionBackendKey(env));
  const existing = connectionCache.get(key);
  if (existing === undefined) return undefined;
  connectionCache.delete(key);
  connectionCache.set(key, existing);
  return existing;
}

function storeConnection(
  env: Env,
  owner: ByocOwner,
  connection: AwsByocConnection,
  configuration: AwsEc2Configuration,
  token: number
) {
  const now = Date.now();
  const backendKey = connectionBackendKey(env);
  const ownerKey = byocOwnerKey(owner);
  const key = connectionCacheKey(ownerKey, backendKey);
  // A newer resolution, invalidated entry or failure superseded this in-flight result.
  if (connectionResolutionTokens.get(key) !== token) return;
  pruneExpiredConnectionEntries(now);
  connectionCache.delete(key);
  while (connectionCache.size >= MAX_CONNECTION_CACHE_ENTRIES) {
    const oldest = connectionCache.keys().next().value;
    if (oldest === undefined) break;
    connectionCache.delete(oldest);
  }
  connectionCache.set(key, {
    ownerKey,
    backendKey,
    connection,
    configuration,
    expiresAt: now + CONNECTION_CACHE_TTL_MS,
  });
}

function beginConnectionResolution(env: Env, owner: ByocOwner): number {
  const token = ++nextConnectionResolutionToken;
  connectionResolutionTokens.set(
    connectionCacheKey(byocOwnerKey(owner), connectionBackendKey(env)),
    token
  );
  return token;
}

function finishConnectionResolution(env: Env, owner: ByocOwner, token: number) {
  const key = connectionCacheKey(byocOwnerKey(owner), connectionBackendKey(env));
  if (connectionResolutionTokens.get(key) === token) connectionResolutionTokens.delete(key);
}

function stableValueKey(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableValueKey).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map(key => `${JSON.stringify(key)}:${stableValueKey(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

function sameConnection(previous: AwsByocConnection, next: AwsByocConnection) {
  return (
    byocOwnerKey(previous) === byocOwnerKey(next) &&
    previous.credentialId === next.credentialId &&
    previous.setupStatus === next.setupStatus &&
    stableValueKey(previous.credentialsEncrypted) === stableValueKey(next.credentialsEncrypted)
  );
}

function invalidateRuntimeAccessEntries(ownerKey: string, credentialId?: string) {
  if (credentialId !== undefined) {
    runtimeAccessCache.delete(runtimeAccessCacheKey(ownerKey, credentialId));
    return;
  }
  for (const [key, entry] of runtimeAccessCache) {
    if (entry.ownerKey === ownerKey) runtimeAccessCache.delete(key);
  }
}

function invalidateConnectionEntriesForOwner(
  ownerKey: string,
  credentialId?: string,
  keepToken?: number
) {
  const prefix = `${ownerKey}\n`;
  for (const [key, entry] of connectionCache) {
    if (
      entry.ownerKey === ownerKey &&
      (credentialId === undefined || entry.connection.credentialId === credentialId)
    ) {
      connectionCache.delete(key);
    }
  }
  // Also invalidate in-flight resolutions for the owner so an older result cannot repopulate
  // an entry after explicit invalidation.
  for (const [key, token] of connectionResolutionTokens) {
    if (key.startsWith(prefix) && token !== keepToken) connectionResolutionTokens.delete(key);
  }
}

export function invalidateAwsEc2BuildTargetRuntimeCache(
  target?: {
    owner: ByocOwner;
    credentialId?: string;
  },
  now: number = Date.now()
) {
  if (target === undefined) {
    runtimeAccessCache.clear();
    connectionCache.clear();
    connectionResolutionTokens.clear();
    globalInvalidationEpoch = ++invalidationSequence;
    ownerInvalidationEpochs.clear();
    return;
  }
  const ownerKey = byocOwnerKey(target.owner);
  invalidateRuntimeAccessEntries(ownerKey, target.credentialId);
  invalidateConnectionEntriesForOwner(ownerKey, target.credentialId);
  bumpOwnerInvalidationEpoch(ownerKey, now);
}

export async function resolveAwsEc2EnvironmentBuildTarget(
  env: Env,
  reference: EnvironmentReference,
  ctx?: SecretsExecutionContext,
  preloadedConnection?: Awaited<ReturnType<typeof fetchAwsByocConnection>>,
  options?: { cacheConnection?: boolean }
) {
  const provider = 'aws-ec2' as const;
  const referenceOwner = awsBuildOwner(reference.owner);
  const owner = enrolledByocOwner(
    env.BYOC_AWS_IDS,
    reference.owner.type === 'organization'
      ? { orgId: reference.owner.id }
      : { userId: reference.owner.id }
  );
  const unavailable = { ok: false as const, provider, reason: 'AWS compute setup is not ready' };
  if (!owner) {
    invalidateAwsEc2BuildTargetRuntimeCache({ owner: referenceOwner });
    return unavailable;
  }
  const cacheConnection = options?.cacheConnection === true && preloadedConnection === undefined;
  const ownerKey = byocOwnerKey(owner);
  const startedAt = Date.now();
  const startedInvalidationToken = currentInvalidationToken(ownerKey, startedAt);
  let resolutionToken: number | undefined;
  let cacheTarget: { owner: ByocOwner; credentialId: string } | undefined;
  try {
    let connection: AwsByocConnection;
    let configuration: AwsEc2Configuration;
    const cached = cacheConnection ? cachedConnection(env, owner) : undefined;
    if (cached !== undefined) {
      connection = cached.connection;
      configuration = cached.configuration;
      cacheTarget = { owner, credentialId: connection.credentialId };
    } else {
      if (cacheConnection) resolutionToken = beginConnectionResolution(env, owner);
      connection =
        preloadedConnection ?? (await fetchAwsByocConnection(env, owner, undefined, ctx));
      const key = connectionCacheKey(ownerKey, connectionBackendKey(env));
      const isSuperseded =
        resolutionToken !== undefined && connectionResolutionTokens.get(key) !== resolutionToken;
      if (connection.setupStatus !== 'ready') {
        // A non-ready connection supersedes any cached ready entry for the owner, even when it
        // names a different credential than the cached entry. A newer resolution owns the cache
        // state if this resolution has already been superseded.
        if (!isSuperseded) invalidateAwsEc2BuildTargetRuntimeCache({ owner });
        return unavailable;
      }
      const cachedEntry = cachedConnection(env, owner);
      if (cachedEntry !== undefined && !sameConnection(cachedEntry.connection, connection)) {
        if (isSuperseded) {
          // A newer resolution owns the cache state; do not clobber what it observed.
          resolutionToken = undefined;
        } else {
          // An observed connection change supersedes the cached connection, its decrypted
          // configuration and the runtime access derived from the old credential.
          if (connectionCache.get(key) === cachedEntry) connectionCache.delete(key);
          invalidateRuntimeAccessEntries(ownerKey, cachedEntry.connection.credentialId);
          bumpOwnerInvalidationEpoch(ownerKey, Date.now());
        }
      }
      cacheTarget = { owner, credentialId: connection.credentialId };
      configuration = await decryptAwsEc2ByocConfiguration(
        env,
        {
          ...owner,
          credentialId: connection.credentialId,
        },
        connection
      );
      if (cacheConnection && resolutionToken !== undefined) {
        storeConnection(env, owner, connection, configuration, resolutionToken);
      }
    }
    // A stack update can change the live host AMI without rewriting the saved connection, so the
    // build target names the live base that the launch will read.
    const resolutionSuperseded =
      resolutionToken !== undefined &&
      connectionResolutionTokens.get(connectionCacheKey(ownerKey, connectionBackendKey(env))) !==
        resolutionToken;
    const finishedAt = Date.now();
    const cacheRuntime =
      finishedAt >= startedAt &&
      finishedAt - startedAt < AWS_BYOC_CONFIGURATION_CACHE_TTL_MS &&
      currentInvalidationToken(ownerKey, finishedAt) === startedInvalidationToken &&
      !resolutionSuperseded;
    const runtime = cacheRuntime
      ? cachedRuntimeAccess(owner, connection.credentialId)
      : createAwsEc2RuntimeAccess(undefined, undefined, { coalesceInFlight: false });
    const live = await (await runtime(configuration, { env, ctx })).resolveStack();
    return {
      ok: true as const,
      target: awsEc2BuildTargetSchema.parse({
        provider,
        instance: 'aws-ec2-8g',
        credentialId: connection.credentialId,
        baseImage: awsEc2FilesystemBase(connection.credentialId, live),
      }),
    };
  } catch (error) {
    // A connection lookup that fails before naming the credential can still have cached access
    // under this owner (for example a revoked BYOC connection), so evict the whole owner.
    invalidateAwsEc2BuildTargetRuntimeCache(cacheTarget ?? { owner });
    if (error instanceof ByocAwsProviderError) return unavailable;
    // A transient live-stack read refuses this build; the next attempt can succeed.
    if (isTransientAwsRequestError(error)) return unavailable;
    throw error;
  } finally {
    if (resolutionToken !== undefined) {
      finishConnectionResolution(env, owner, resolutionToken);
    }
  }
}

export async function resolveAwsEc2BuildConfiguration(
  env: Env,
  allocation: AwsEc2BuilderAllocation
) {
  const source = {
    ...awsBuildOwner(allocation.owner),
    credentialId: allocation.target.credentialId,
  };
  return resolveAwsEc2ByocConfiguration(env, source);
}
