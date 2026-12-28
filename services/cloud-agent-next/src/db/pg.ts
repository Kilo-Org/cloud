import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';

/**
 * Return a Drizzle client bound to the Postgres instance reachable via the
 * worker's `HYPERDRIVE` binding.
 *
 * `getWorkerDb` creates a new pool per call with `max: 1` — callers should
 * keep clients inside a request handler, not at module scope, to match the
 * Workers isolate lifecycle. Concurrent reads need separate clients, since a
 * shared client's pool runs them one at a time.
 */
export function getPgDb(env: Pick<Env, 'HYPERDRIVE'>): WorkerDb {
  return getWorkerDb(env.HYPERDRIVE.connectionString);
}
