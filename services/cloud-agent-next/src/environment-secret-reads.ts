import { and, eq, gt, lt } from 'drizzle-orm';
import type { WorkerDb } from '@kilocode/db/client';
import type { EnvironmentOwner } from '@kilocode/cloud-agent-profile';
import { cloud_agent_environment_secret_reads } from '@kilocode/db/schema';

/**
 * How long a session start's environment read protects the environment's AWS network-secret
 * parameters. The window covers preflight through session registration and the first sandbox
 * preparation; cleanup keeps every candidate while an unexpired marker exists.
 */
export const ENVIRONMENT_SECRET_READ_TTL_MS = 5 * 60_000;

/**
 * The marker's scope: the owner that authorized the read plus the environment. The environment
 * row can be gone when the marker is read, so the owner must travel with the marker; user IDs
 * are case-sensitive, while organization and environment IDs are UUIDs and canonical lowercase.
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
 * Best effort at the call site: a failed marker leaves the existing cleanup behavior but never
 * fails the start. Expired markers are pruned here, so the table stays small.
 */
export async function recordEnvironmentSecretRead(
  db: WorkerDb,
  owner: EnvironmentOwner,
  environmentId: string,
  now = Date.now()
): Promise<void> {
  const scope = markerScope(owner, environmentId);
  const nowIso = new Date(now).toISOString();
  await db.transaction(async tx => {
    await tx
      .delete(cloud_agent_environment_secret_reads)
      .where(lt(cloud_agent_environment_secret_reads.expires_at, nowIso));
    await tx.insert(cloud_agent_environment_secret_reads).values({
      environment_id: scope.environmentId,
      owner_type: scope.ownerType,
      owner_id: scope.ownerId,
      expires_at: new Date(now + ENVIRONMENT_SECRET_READ_TTL_MS).toISOString(),
    });
  });
}

/** Whether this owner's session start read this environment's secrets recently enough to still be starting. */
export async function hasRecentEnvironmentSecretRead(
  db: Pick<WorkerDb, 'select'>,
  owner: EnvironmentOwner,
  environmentId: string,
  now = Date.now()
): Promise<boolean> {
  const scope = markerScope(owner, environmentId);
  const [row] = await db
    .select({ id: cloud_agent_environment_secret_reads.id })
    .from(cloud_agent_environment_secret_reads)
    .where(
      and(
        eq(cloud_agent_environment_secret_reads.owner_type, scope.ownerType),
        eq(cloud_agent_environment_secret_reads.owner_id, scope.ownerId),
        eq(cloud_agent_environment_secret_reads.environment_id, scope.environmentId),
        gt(cloud_agent_environment_secret_reads.expires_at, new Date(now).toISOString())
      )
    )
    .limit(1);
  return row !== undefined;
}
