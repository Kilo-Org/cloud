import type { WorkerDb } from '@kilocode/db/client';

export type SessionDeleteTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];

/** PostgreSQL `serialization_failure`; a repeatable-read transaction lost a race. */
const SERIALIZATION_FAILURE = '40001';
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

/**
 * The bounded in-transaction cleanup did not finish. The transaction rolled
 * back with every row intact, so the caller can retry the same request.
 */
export class SessionDeleteCleanupTimeoutError extends Error {
  constructor() {
    super('Session delete cleanup exceeded its transaction budget');
    this.name = 'SessionDeleteCleanupTimeoutError';
  }
}

function causeOf(error: unknown): unknown {
  if (typeof error !== 'object' || error === null) return undefined;
  if ('cause' in error) return error.cause;
  if ('originalError' in error) return error.originalError;
  return undefined;
}

/** A string driver field on the error or one of its wrapped causes. */
function driverField(error: unknown, read: (value: object) => unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4; depth += 1) {
    if (typeof current !== 'object' || current === null) return undefined;
    const value = read(current);
    if (typeof value === 'string') return value;
    current = causeOf(current);
  }
  return undefined;
}

export function isSerializationFailure(error: unknown): boolean {
  return (
    driverField(error, value => ('code' in value ? value.code : undefined)) ===
    SERIALIZATION_FAILURE
  );
}

/**
 * A retryable fragment of the same tree race: a serialization failure, or the
 * parent foreign key rejecting the delete because an uncovered child was
 * inserted after discovery. An unrelated foreign-key failure is not retried.
 */
export function isRetryableDeleteConflict(error: unknown): boolean {
  const code = driverField(error, value => ('code' in value ? value.code : undefined));
  if (code === SERIALIZATION_FAILURE) return true;
  return (
    code === FOREIGN_KEY_VIOLATION &&
    driverField(error, value => ('constraint' in value ? value.constraint : undefined)) ===
      SESSION_TREE_PARENT_CONSTRAINT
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
