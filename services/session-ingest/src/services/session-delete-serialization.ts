import type { WorkerDb } from '@kilocode/db/client';
import { driverField } from '../util/db-failure';

export type SessionDeleteTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];

/** PostgreSQL `serialization_failure`; a repeatable-read transaction lost a race. */
const SERIALIZATION_FAILURE = '40001';
const DEADLOCK_DETECTED = '40P01';

/** PostgreSQL `foreign_key_violation` on the session tree's own parent constraint. */
const FOREIGN_KEY_VIOLATION = '23503';
const SESSION_TREE_PARENT_CONSTRAINT = 'cli_sessions_v2_parent_session_id_kilo_user_id_fk';

/**
 * The scoped delete lost the same race twice: either a repeatable-read write
 * conflict, or a child inserted under the locked tree after discovery. Both
 * abort the transaction cleanly and the whole request is safe to retry.
 */
export class SessionDeleteRaceError extends Error {
  constructor() {
    super('Session delete lost two consecutive tree races');
    this.name = 'SessionDeleteRaceError';
  }
}

export function isSerializationFailure(error: unknown): boolean {
  return driverField(error, 'code') === SERIALIZATION_FAILURE;
}

/**
 * A retryable fragment of the same tree race: a serialization failure, or the
 * parent foreign key rejecting the delete because an uncovered child was
 * inserted after discovery. An unrelated foreign-key failure is not retried.
 */
export function isRetryableDeleteConflict(error: unknown): boolean {
  const code = driverField(error, 'code');
  if (code === SERIALIZATION_FAILURE || code === DEADLOCK_DETECTED) return true;
  return (
    code === FOREIGN_KEY_VIOLATION &&
    driverField(error, 'constraint') === SESSION_TREE_PARENT_CONSTRAINT
  );
}

/**
 * Runs one personal-delete transaction at `repeatable read`, retrying exactly
 * once in a fresh transaction after a retryable tree race. A second race
 * becomes `SessionDeleteRaceError` for the route's retryable answer.
 */
export async function runSessionDeleteTransaction<T>(
  db: Pick<WorkerDb, 'transaction'>,
  run: (tx: SessionDeleteTransaction) => Promise<T>
): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await db.transaction(run, { isolationLevel: 'repeatable read' });
    } catch (error) {
      if (!isRetryableDeleteConflict(error)) throw error;
      if (attempt === 1) throw new SessionDeleteRaceError();
    }
  }
  throw new SessionDeleteRaceError();
}
