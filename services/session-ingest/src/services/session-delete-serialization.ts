import type { WorkerDb } from '@kilocode/db/client';
import { driverField } from '../util/db-failure';

export type SessionDeleteTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];

/** PostgreSQL `serialization_failure`; a repeatable-read transaction lost a race. */
const SERIALIZATION_FAILURE = '40001';
const DEADLOCK_DETECTED = '40P01';

/** PostgreSQL `foreign_key_violation` on the session tree's own parent constraint. */
const FOREIGN_KEY_VIOLATION = '23503';
const SESSION_TREE_PARENT_CONSTRAINT = 'cli_sessions_v2_parent_session_id_kilo_user_id_fk';

const MAX_DELETE_ATTEMPTS = 4;
const MIN_RETRY_DELAY_MS = 10;
const MAX_RETRY_DELAY_MS = 50;

export type SessionDeleteRetryOptions = {
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
};

const defaultSleep = (ms: number) => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
};

function retryDelayMs(random: () => number): number {
  const roll = Math.min(Math.max(random(), 0), 1);
  return MIN_RETRY_DELAY_MS + Math.round(roll * (MAX_RETRY_DELAY_MS - MIN_RETRY_DELAY_MS));
}

/**
 * The scoped delete lost the same race on every attempt: either a
 * repeatable-read write conflict, or a child inserted under the locked tree
 * after discovery. Both abort the transaction cleanly and the whole request
 * is safe to retry.
 */
export class SessionDeleteRaceError extends Error {
  constructor(message = 'Session delete lost a concurrent tree race') {
    super(message);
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
 * Runs one personal-delete transaction at `repeatable read`, retrying up to
 * three times in a fresh transaction with jittered backoff after a retryable
 * tree race. Exhausting all four attempts becomes `SessionDeleteRaceError`
 * for the route's retryable answer; unrelated errors rethrow immediately.
 */
export async function runSessionDeleteTransaction<T>(
  db: Pick<WorkerDb, 'transaction'>,
  run: (tx: SessionDeleteTransaction) => Promise<T>,
  options: SessionDeleteRetryOptions = {}
): Promise<T> {
  const { sleep = defaultSleep, random = Math.random } = options;
  for (let attempt = 1; attempt <= MAX_DELETE_ATTEMPTS; attempt += 1) {
    try {
      return await db.transaction(run, { isolationLevel: 'repeatable read' });
    } catch (error) {
      if (!isRetryableDeleteConflict(error)) throw error;
      if (attempt === MAX_DELETE_ATTEMPTS) {
        throw new SessionDeleteRaceError(
          `Session delete lost ${MAX_DELETE_ATTEMPTS} consecutive tree races`
        );
      }
      await sleep(retryDelayMs(random));
    }
  }
  throw new SessionDeleteRaceError(
    `Session delete lost ${MAX_DELETE_ATTEMPTS} consecutive tree races`
  );
}
