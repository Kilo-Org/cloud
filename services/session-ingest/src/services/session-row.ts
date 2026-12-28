import { sql } from 'drizzle-orm';
import type { SessionDeleteTransaction } from './session-delete-serialization';

type RetirementLockMode = 'shared' | 'exclusive';

/**
 * Locks every retirement key in one statement, so the database grants them in
 * ascending key order. Every caller uses this order, which keeps overlapping
 * key sets from deadlocking. A key requested in both modes is locked
 * exclusively.
 */
async function lockRetirementKeys(
  tx: SessionDeleteTransaction,
  kiloUserId: string,
  exclusiveSessionIds: readonly string[],
  sharedSessionIds: readonly string[]
): Promise<void> {
  await tx.execute(sql`
    SELECT CASE
      WHEN locks.mode = 'exclusive' THEN pg_advisory_xact_lock(locks.key)
      ELSE pg_advisory_xact_lock_shared(locks.key)
    END
    FROM (
      SELECT key,
        CASE WHEN bool_or(mode = 'exclusive') THEN 'exclusive' ELSE 'shared' END AS mode
      FROM (
        SELECT hashtextextended(
          jsonb_build_array('session-retirement', ${kiloUserId}::text, id)::text,
          0
        ) AS key,
        'exclusive' AS mode
        FROM unnest(${sql.param(exclusiveSessionIds)}::text[]) AS ids(id)
        UNION ALL
        SELECT hashtextextended(
          jsonb_build_array('session-retirement', ${kiloUserId}::text, id)::text,
          0
        ) AS key,
        'shared' AS mode
        FROM unnest(${sql.param(sharedSessionIds)}::text[]) AS ids(id)
      ) AS requested
      GROUP BY key
      ORDER BY key
    ) AS locks
  `);
}

// Creation, ingest metadata and personal deletion take the same owner/ID
// retirement lock before taking any session row locks. A writer holds its own
// session exclusively and its parent shared; deletion holds every key
// exclusively.
export async function lockSessionRetirement(
  tx: SessionDeleteTransaction,
  kiloUserId: string,
  sessionIds: readonly string[],
  mode: RetirementLockMode = 'exclusive'
): Promise<void> {
  await lockRetirementKeys(
    tx,
    kiloUserId,
    mode === 'exclusive' ? sessionIds : [],
    mode === 'shared' ? sessionIds : []
  );
}

/**
 * A writer's fence and lock order. The writer's own session stays exclusive:
 * two writers for one session serialize here, before any row locks, so a Cloud
 * Agent adoption that holds the root row and a metadata projection that holds
 * the child row cannot wait on each other. The parent stays shared: sibling
 * writers under one parent do not serialize on it.
 */
export async function lockWriterRetirementFence(
  tx: SessionDeleteTransaction,
  kiloUserId: string,
  sessionId: string,
  parentSessionId?: string | null
): Promise<void> {
  await lockRetirementKeys(
    tx,
    kiloUserId,
    [sessionId],
    parentSessionId && parentSessionId !== sessionId ? [parentSessionId] : []
  );
}
