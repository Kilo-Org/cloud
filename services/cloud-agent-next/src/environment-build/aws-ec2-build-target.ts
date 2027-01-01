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
import type { AwsEc2ByocConfiguration } from '@kilocode/worker-utils/aws-ec2';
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
export const MAX_STATUS_CONNECTION_CACHE_ENTRIES = 64;
export const STATUS_CONNECTION_CACHE_TTL_MS = 5_000;

type AwsByocConnection = Awaited<ReturnType<typeof fetchAwsByocConnection>>;
type StatusConnectionCacheEntry = {
  ownerKey: string;
  credentialId: string;
  connection: AwsByocConnection;
  configuration: AwsEc2ByocConfiguration;
  expiresAt: number;
};

const statusConnectionCache = new Map<string, StatusConnectionCacheEntry>();
// Incremented on every invalidation so a resolution that started before an invalidation cannot
// repopulate the cache after it settles.
let statusConnectionCacheGeneration = 0;

function typedOwnerKey(owner: ByocOwner): string {
  return owner.organizationId !== undefined
    ? `organization:${owner.organizationId}`
    : `user:${owner.userId}`;
}

/**
 * The deployment and backend a connection was fetched from, plus the typed owner identity. A
 * connection from one deployment must never be served to another.
 */
function statusConnectionCacheKey(env: Env, owner: ByocOwner): string {
  const backend = env.KILOCODE_BACKEND_BASE_URL?.replace(/\/+$/, '') ?? '';
  return [
    env.ENVIRONMENT ?? '',
    env.STS_ENVIRONMENT ?? '',
    env.STS_ISSUER ?? '',
    backend,
    typedOwnerKey(owner),
  ].join('\n');
}

function pruneExpiredStatusConnections(now: number) {
  for (const [key, entry] of statusConnectionCache) {
    if (entry.expiresAt <= now) statusConnectionCache.delete(key);
  }
}

function cachedStatusConnection(
  env: Env,
  owner: ByocOwner,
  now: number
): StatusConnectionCacheEntry | undefined {
  const key = statusConnectionCacheKey(env, owner);
  const entry = statusConnectionCache.get(key);
  if (entry === undefined) return undefined;
  if (entry.expiresAt <= now) {
    statusConnectionCache.delete(key);
    return undefined;
  }
  statusConnectionCache.delete(key);
  statusConnectionCache.set(key, entry);
  return entry;
}

function cacheStatusConnection(
  env: Env,
  owner: ByocOwner,
  connection: AwsByocConnection,
  configuration: AwsEc2ByocConfiguration,
  generation: number,
  now: number
) {
  if (generation !== statusConnectionCacheGeneration) return;
  pruneExpiredStatusConnections(now);
  const key = statusConnectionCacheKey(env, owner);
  statusConnectionCache.delete(key);
  while (statusConnectionCache.size >= MAX_STATUS_CONNECTION_CACHE_ENTRIES) {
    const oldest = statusConnectionCache.keys().next().value;
    if (oldest === undefined) break;
    statusConnectionCache.delete(oldest);
  }
  statusConnectionCache.set(key, {
    ownerKey: typedOwnerKey(owner),
    credentialId: connection.credentialId,
    connection,
    configuration,
    expiresAt: now + STATUS_CONNECTION_CACHE_TTL_MS,
  });
}

function invalidateStatusConnectionCache(target?: { owner: ByocOwner; credentialId?: string }) {
  statusConnectionCacheGeneration++;
  if (target === undefined) {
    statusConnectionCache.clear();
    return;
  }
  const ownerKey = typedOwnerKey(target.owner);
  for (const [key, entry] of statusConnectionCache) {
    if (entry.ownerKey !== ownerKey) continue;
    if (target.credentialId !== undefined && entry.credentialId !== target.credentialId) continue;
    statusConnectionCache.delete(key);
  }
}

type AwsEc2RuntimeAccessor = ReturnType<typeof createAwsEc2RuntimeAccess>;
type RuntimeAccessCacheEntry = {
  ownerKey: string;
  credentialId: string;
  runtime: AwsEc2RuntimeAccessor;
  expiresAt: number;
};

const runtimeAccessCache = new Map<string, RuntimeAccessCacheEntry>();

function runtimeAccessCacheKey(ownerKey: string, credentialId: string) {
  return `${ownerKey}\n${credentialId}`;
}

function pruneExpiredRuntimeAccessEntries(now: number) {
  for (const [key, entry] of runtimeAccessCache) {
    if (entry.expiresAt <= now) runtimeAccessCache.delete(key);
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

export function invalidateAwsEc2BuildTargetRuntimeCache(target?: {
  owner: ByocOwner;
  credentialId?: string;
}) {
  invalidateStatusConnectionCache(target);
  if (target === undefined) {
    runtimeAccessCache.clear();
    return;
  }
  const ownerKey = byocOwnerKey(target.owner);
  if (target.credentialId !== undefined) {
    runtimeAccessCache.delete(runtimeAccessCacheKey(ownerKey, target.credentialId));
    return;
  }
  for (const [key, entry] of runtimeAccessCache) {
    if (entry.ownerKey === ownerKey) runtimeAccessCache.delete(key);
  }
}

export async function resolveAwsEc2EnvironmentBuildTarget(
  env: Env,
  reference: EnvironmentReference,
  ctx?: SecretsExecutionContext,
  preloadedConnection?: AwsByocConnection,
  options?: { forStatus?: boolean }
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
  // Only status polls opt in to reusing a settled connection and configuration. Admission,
  // launches and preloaded connections always resolve fresh authority and evict any cached status
  // entry, preventing an older in-flight status read from repopulating it.
  const reuseStatusConnection = options?.forStatus === true && preloadedConnection === undefined;
  const cacheGeneration = statusConnectionCacheGeneration;
  if (!reuseStatusConnection) {
    invalidateStatusConnectionCache({ owner });
  }
  let cacheTarget: { owner: ByocOwner; credentialId: string } | undefined;
  try {
    const readAt = Date.now();
    const cached = reuseStatusConnection ? cachedStatusConnection(env, owner, readAt) : undefined;
    const connection =
      cached?.connection ??
      preloadedConnection ??
      (await fetchAwsByocConnection(env, owner, undefined, ctx));
    if (connection.setupStatus !== 'ready') {
      invalidateAwsEc2BuildTargetRuntimeCache({ owner, credentialId: connection.credentialId });
      return unavailable;
    }
    cacheTarget = { owner, credentialId: connection.credentialId };
    const configuration =
      cached?.configuration ??
      (await decryptAwsEc2ByocConfiguration(
        env,
        {
          ...owner,
          credentialId: connection.credentialId,
        },
        connection
      ));
    // A stack update can change the live host AMI without rewriting the saved connection, so the
    // build target names the live base that the launch will read.
    const runtime = cachedRuntimeAccess(owner, connection.credentialId);
    const live = await (await runtime(configuration, { env, ctx })).resolveStack();
    if (reuseStatusConnection && cached === undefined) {
      cacheStatusConnection(env, owner, connection, configuration, cacheGeneration, Date.now());
    }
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
  }
}

export async function resolveAwsEc2BuildConfiguration(
  env: Env,
  allocation: AwsEc2BuilderAllocation
) {
  const owner = awsBuildOwner(allocation.owner);
  const source = {
    ...owner,
    credentialId: allocation.target.credentialId,
  };
  invalidateStatusConnectionCache({ owner, credentialId: source.credentialId });
  return resolveAwsEc2ByocConfiguration(env, source);
}
