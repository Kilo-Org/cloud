import { cli_session_retirements } from '@kilocode/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import type { Env } from '../env';
import {
  dbFailureFields,
  isRetryableTransportFailure,
  reportDbFailureOnce,
} from '../util/db-failure';
import type { SessionDeleteTransaction } from './session-delete-serialization';
import { lockSessionRetirement, lockWriterRetirementFence } from './session-row';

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
  // The target session stays exclusive so a create and a metadata projection
  // for one session serialize before any row lock: a Cloud Agent adoption locks
  // the root row before the existing child row, and a shared target would let a
  // projection hold that child row while it waits for the root's foreign-key
  // lock. The parent is shared so sibling writers under one parent do not
  // serialize. Deletion keeps every key exclusive, in the same sorted order.
  await lockWriterRetirementFence(tx, kiloUserId, sessionId, parentSessionId);
  for (const id of ids) {
    if (await isSessionRetired(tx, kiloUserId, id)) return { kind: 'retired' };
  }
  return { kind: 'available' };
}

/**
 * A terminated backend connection fails the statement it was running, and the
 * next attempt opens a fresh pool and connection. One repeat absorbs that. A
 * failure the connection layer reports with a proxy code gets the same one repeat
 * as a policy for this idempotent read, not because its wait was short: the proxy
 * can fail after waiting for a connection, so the repeat can cost another full
 * wait. A connect timeout is not repeated: it already spent the pool's whole
 * connection budget (15 s), so a repeat would double the wait for a failure that
 * may not clear.
 */
const RETIREMENT_READ_ATTEMPTS = 2;

/**
 * Whether this ID was retired by a committed personal delete. The read is
 * idempotent, so a transport fault is repeated once on a fresh connection instead
 * of failing the whole ingest request.
 */
export async function readCommittedSessionRetirement(
  env: Env,
  kiloUserId: string,
  sessionId: string
): Promise<boolean> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await isSessionRetired(
        getWorkerDb(env.HYPERDRIVE.connectionString),
        kiloUserId,
        sessionId
      );
    } catch (error) {
      const retried = attempt < RETIREMENT_READ_ATTEMPTS && isRetryableTransportFailure(error);
      if (retried) {
        console.warn({
          event: 'db_operation_retry',
          attempt,
          ...dbFailureFields('session_retirement_read', error),
        });
      } else {
        reportDbFailureOnce('session_retirement_read', error, { attempt });
        throw error;
      }
    }
  }
}

/**
 * Whether this ID was retired by a committed personal delete, read on the
 * caller's own database handle. Passing an open transaction reads on that
 * transaction's connection instead of opening a new one, so a caller that
 * already holds the session row lock observes every retirement committed
 * before the lock was granted.
 */
export async function isSessionRetired(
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

/**
 * A relayed batch rides on one transaction, and a failure drops every frame in
 * the batch and closes the object's viewers. A fault that the connection layer
 * reports before the fence releases the batch is repeated once: nothing has been
 * sent yet and the read is the same read. The pool that the caller passes holds
 * one connection and closes it after a release, so the repeat opens a new one.
 * A fault after the release is not repeated, because the batch may already be on
 * the wire and a second release would deliver it twice.
 */
const RELAY_FENCE_ATTEMPTS = 2;

export async function sendWithSessionRetirementFence(
  db: Pick<WorkerDb, 'transaction'>,
  kiloUserId: string,
  sessionIds: readonly string[],
  send: (retired: ReadonlySet<string>) => void
): Promise<void> {
  let released = false;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await db.transaction(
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
          released = true;
          send(new Set(rows.map(row => row.session_id)));
        },
        { isolationLevel: 'read committed' }
      );
      return;
    } catch (error) {
      const repeated =
        !released && attempt < RELAY_FENCE_ATTEMPTS && isRetryableTransportFailure(error);
      if (!repeated) throw error;
      console.warn({
        event: 'db_operation_retry',
        attempt,
        ...dbFailureFields('relay_retirement_fence', error),
      });
    }
  }
}
