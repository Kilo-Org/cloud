import { z } from 'zod';
import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import { awsEc2ImageIdSchema } from '@kilocode/worker-utils/aws-ec2';
import type { EnvironmentReference } from '@kilocode/cloud-agent-profile';
import { awsEc2FilesystemBase } from '../byoc/aws-ec2-provider.js';
import {
  decryptAwsEc2ByocConfiguration,
  fetchAwsByocConnection,
  resolveAwsEc2ByocConfiguration,
} from '../byoc/aws-credential-resolver.js';
import { ByocAwsProviderError } from '../byoc/aws-errors.js';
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
  .refine(target => {
    // Matches awsEc2FilesystemBase: the connection, its installation, and its host image.
    const prefix = `aws-ec2-image:v1:${target.credentialId}/`;
    if (!target.baseImage.startsWith(prefix)) return false;
    const [installation, imageId, ...rest] = target.baseImage.slice(prefix.length).split('/');
    return (
      rest.length === 0 &&
      z.uuid().safeParse(installation).success &&
      awsEc2ImageIdSchema.safeParse(imageId).success
    );
  });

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
  preloadedConnection?: Awaited<ReturnType<typeof fetchAwsByocConnection>>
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
  let cacheTarget: { owner: ByocOwner; credentialId: string } | undefined;
  try {
    const connection =
      preloadedConnection ?? (await fetchAwsByocConnection(env, owner, undefined, ctx));
    if (connection.setupStatus !== 'ready') {
      invalidateAwsEc2BuildTargetRuntimeCache({ owner, credentialId: connection.credentialId });
      return unavailable;
    }
    cacheTarget = { owner, credentialId: connection.credentialId };
    const configuration = await decryptAwsEc2ByocConfiguration(
      env,
      {
        ...owner,
        credentialId: connection.credentialId,
      },
      connection,
      ctx
    );
    // A stack update can change the live host AMI without rewriting the saved connection, so the
    // build target names the live base that the launch will read.
    const runtime = cachedRuntimeAccess(owner, connection.credentialId);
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
    if (
      error instanceof AwsRequestError &&
      (error.status === 0 || error.status === 429 || error.status >= 500)
    )
      return unavailable;
    throw error;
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
