import { and, eq, gt, lt } from 'drizzle-orm';
import type { WorkerDb } from '@kilocode/db/client';
import { cloud_agent_environment_secret_reads } from '@kilocode/db/schema';

/**
 * How long a session start's environment read protects the environment's AWS network-secret
 * parameters. The window covers preflight through session registration and the first sandbox
 * preparation; cleanup keeps every candidate while an unexpired marker exists.
 */
export const ENVIRONMENT_SECRET_READ_TTL_MS = 5 * 60_000;

/**
 * Record that a session start loaded the environment's secret references before registration.
 * Best effort at the call site: a failed marker leaves the existing cleanup behavior but never
 * fails the start. Expired markers are pruned here, so the table stays small.
 */
export async function recordEnvironmentSecretRead(
  db: WorkerDb,
  environmentId: string,
  now = Date.now()
): Promise<void> {
  const nowIso = new Date(now).toISOString();
  await db.transaction(async tx => {
    await tx
      .delete(cloud_agent_environment_secret_reads)
      .where(lt(cloud_agent_environment_secret_reads.expires_at, nowIso));
    await tx.insert(cloud_agent_environment_secret_reads).values({
      environment_id: environmentId,
      expires_at: new Date(now + ENVIRONMENT_SECRET_READ_TTL_MS).toISOString(),
    });
  });
}

/** Whether a session start read this environment's secrets recently enough to still be starting. */
export async function hasRecentEnvironmentSecretRead(
  db: Pick<WorkerDb, 'select'>,
  environmentId: string,
  now = Date.now()
): Promise<boolean> {
  const [row] = await db
    .select({ id: cloud_agent_environment_secret_reads.id })
    .from(cloud_agent_environment_secret_reads)
    .where(
      and(
        eq(cloud_agent_environment_secret_reads.environment_id, environmentId),
        gt(cloud_agent_environment_secret_reads.expires_at, new Date(now).toISOString())
      )
    )
    .limit(1);
  return row !== undefined;
}
