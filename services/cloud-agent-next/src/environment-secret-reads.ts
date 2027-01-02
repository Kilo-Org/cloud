import type { EnvironmentOwner, EnvironmentSessionLayer } from '@kilocode/cloud-agent-profile';
import { stubRetryForDeadline, withCallScope } from '@kilocode/worker-utils';
import type { Env } from './types.js';

/**
 * How long a session start's environment read protects the environment's AWS network-secret
 * parameters. The window covers preflight through session registration and the first sandbox
 * preparation; cleanup keeps every candidate while an unexpired marker exists.
 */
export const ENVIRONMENT_SECRET_READ_TTL_MS = 5 * 60_000;

/**
 * How long a session start waits for the EnvironmentBuild Durable Object to record its
 * secret-read marker. The write is not retryable, so it gets a single bounded attempt.
 */
export const ENVIRONMENT_SECRET_READ_RECORD_TIMEOUT_MS = 5_000;

/**
 * A stable form of the environment's pinned AWS secret references. Two reads that
 * answer the same value prove the references survived the marker write, so a
 * cleanup cannot have deleted the parameter a start is about to use.
 */
export function awsNetworkSecretReferences(layer: EnvironmentSessionLayer): string {
  const refs = Object.entries(layer.networkSecrets ?? {})
    .flatMap(([key, secret]) =>
      'aws' in secret ? [[key, secret.aws.parameter, secret.aws.version] as const] : []
    )
    .sort((left, right) => left[0].localeCompare(right[0]));
  return JSON.stringify(refs);
}

/**
 * The marker's scope: the owner that authorized the read. The environment row can be gone when
 * the marker is read, so the owner must travel with the marker; user IDs are case-sensitive,
 * while organization and environment IDs are UUIDs and canonical lowercase. The DO is named by
 * the environment, so its id is not part of the stored row.
 */
function markerScope(owner: EnvironmentOwner, environmentId: string) {
  return {
    ownerType: owner.type,
    ownerId: owner.type === 'organization' ? owner.id.toLowerCase() : owner.id,
    environmentId: environmentId.toLowerCase(),
  };
}

/**
 * Record that a session start loaded the environment's secret references before registration.
 * A failed marker fails the call: the caller refuses the start rather than run with a reference
 * that the cleanup may already have deleted. The EnvironmentBuild DO deletes the marker at
 * expiry, so no separate pruning pass is needed here.
 */
export async function recordEnvironmentSecretRead(
  env: Pick<Env, 'ENVIRONMENT_BUILD'>,
  owner: EnvironmentOwner,
  environmentId: string,
  deadlineAt: number = Date.now() + ENVIRONMENT_SECRET_READ_RECORD_TIMEOUT_MS
): Promise<void> {
  const scope = markerScope(owner, environmentId);
  const input = { ownerType: scope.ownerType, ownerId: scope.ownerId };
  await withCallScope({ deadlineAt }, () =>
    env.ENVIRONMENT_BUILD.getByName(scope.environmentId).recordSecretRead(input)
  );
}

/**
 * Whether this owner's session start read this environment's secrets recently enough to still
 * be starting. A `deadlineAt` bounds one report's total wait, like `readWorkspacePins`.
 */
export async function hasRecentEnvironmentSecretRead(
  env: Pick<Env, 'ENVIRONMENT_BUILD'>,
  owner: EnvironmentOwner,
  environmentId: string,
  deadlineAt?: number
): Promise<boolean> {
  const scope = markerScope(owner, environmentId);
  const input = { ownerType: scope.ownerType, ownerId: scope.ownerId };
  if (deadlineAt === undefined) {
    return await env.ENVIRONMENT_BUILD.getByName(scope.environmentId).hasRecentSecretRead(input);
  }
  const stub = env.ENVIRONMENT_BUILD.getByName(scope.environmentId, {
    retry: stubRetryForDeadline(deadlineAt),
  });
  return await withCallScope({ deadlineAt }, () => stub.hasRecentSecretRead(input));
}
