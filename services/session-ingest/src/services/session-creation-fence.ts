import { cli_session_retirements } from '@kilocode/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import type { Env } from '../env';
import type { SessionDeleteTransaction } from './session-delete-serialization';
import { lockSessionRetirement } from './session-row';

export type SessionRetirement = { kind: 'retired' } | { kind: 'available' };

/**
 * Whether this ID was retired by a committed personal delete. The answer is a
 * committed PostgreSQL row read under the per-ID fence, so no Durable Object
 * outage can decide a retirement.
 */
export async function sessionRetirementForCreation(
  tx: SessionDeleteTransaction,
  identity: { kiloUserId: string; sessionId: string }
): Promise<SessionRetirement> {
  await lockSessionRetirement(tx, identity.kiloUserId, [identity.sessionId]);
  return (await isSessionRetired(tx, identity.kiloUserId, identity.sessionId))
    ? { kind: 'retired' }
    : { kind: 'available' };
}

export function readCommittedSessionRetirement(
  env: Env,
  kiloUserId: string,
  sessionId: string,
  parentSessionId?: string
): Promise<boolean> {
  return isSessionRetired(
    getWorkerDb(env.HYPERDRIVE.connectionString),
    kiloUserId,
    sessionId,
    parentSessionId
  );
}

async function isSessionRetired(
  db: Pick<WorkerDb, 'select'>,
  kiloUserId: string,
  sessionId: string,
  parentSessionId?: string
): Promise<boolean> {
  const [row] = await db
    .select({ sessionId: cli_session_retirements.session_id })
    .from(cli_session_retirements)
    .where(
      and(
        eq(cli_session_retirements.kilo_user_id, kiloUserId),
        parentSessionId === undefined || parentSessionId === sessionId
          ? eq(cli_session_retirements.session_id, sessionId)
          : inArray(cli_session_retirements.session_id, [sessionId, parentSessionId])
      )
    )
    .limit(1)
    .for('key share');
  return row !== undefined;
}
