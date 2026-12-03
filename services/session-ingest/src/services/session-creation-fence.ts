import { cli_session_retirements } from '@kilocode/db/schema';
import { and, eq, sql } from 'drizzle-orm';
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
  identity: { kiloUserId: string; sessionId: string; parentSessionId?: string | null }
): Promise<SessionRetirement> {
  const { kiloUserId, sessionId, parentSessionId } = identity;
  const ids =
    !parentSessionId || parentSessionId === sessionId ? [sessionId] : [sessionId, parentSessionId];
  await lockSessionRetirement(tx, kiloUserId, ids);
  for (const id of ids) {
    if (await isSessionRetired(tx, kiloUserId, id)) return { kind: 'retired' };
  }
  return { kind: 'available' };
}

export function readCommittedSessionRetirement(
  env: Env,
  kiloUserId: string,
  sessionId: string
): Promise<boolean> {
  return isSessionRetired(getWorkerDb(env.HYPERDRIVE.connectionString), kiloUserId, sessionId);
}

async function isSessionRetired(
  db: Pick<WorkerDb, 'select'>,
  kiloUserId: string,
  sessionId: string
): Promise<boolean> {
  const [row] = await db
    .select({ sessionId: cli_session_retirements.session_id })
    .from(cli_session_retirements)
    .where(
      and(
        eq(cli_session_retirements.kilo_user_id, kiloUserId),
        eq(cli_session_retirements.session_id, sessionId)
      )
    )
    .limit(1)
    .for('key share');
  return row !== undefined;
}

export function sendWithSessionRetirementFence(
  db: Pick<WorkerDb, 'transaction'>,
  kiloUserId: string,
  sessionIds: readonly string[],
  send: (retired: ReadonlySet<string>) => void
): Promise<void> {
  return db.transaction(
    async tx => {
      await tx.execute(
        sql`SELECT set_config('lock_timeout', '1s', true), set_config('statement_timeout', '2s', true)`
      );
      await lockSessionRetirement(tx, kiloUserId, sessionIds, 'shared');
      const { rows } = await tx.execute<{ session_id: string }>(sql`
      SELECT session_id FROM ${cli_session_retirements}
      WHERE kilo_user_id = ${kiloUserId} AND session_id = ANY(${sql.param(sessionIds)}::text[])
    `);
      // The send is synchronous: a delete cannot commit while this transaction
      // still holds the shared locks.
      send(new Set(rows.map(row => row.session_id)));
    },
    { isolationLevel: 'read committed' }
  );
}
