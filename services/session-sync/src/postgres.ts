import { getWorkerDb } from '@kilocode/db/client';
import { organizationAccessQuery } from '@kilocode/worker-utils/organization-membership';

import type { Env } from './env';

/** Matches the Worker auth-lookup budget in `@kilocode/worker-utils`. */
export const SESSION_SYNC_DB_TIMEOUT_MS = 2_000;

export const SESSION_SYNC_DB_OPTIONS = {
  connectionTimeoutMillis: SESSION_SYNC_DB_TIMEOUT_MS,
  query_timeout: SESSION_SYNC_DB_TIMEOUT_MS,
};

/** One bounded Hyperdrive client for every Session Sync account and policy query. */
export function getSessionSyncDb(connectionString: string) {
  return getWorkerDb(connectionString, { ...SESSION_SYNC_DB_OPTIONS });
}

/**
 * The live organization check every internal route applies after STS admits the workload. Postgres
 * stays the authority on current membership; a tenant-scoped read or mutation never trusts a
 * service-supplied organization claim alone.
 */
export async function liveOrganizationAccess(
  env: Pick<Env, 'HYPERDRIVE'>,
  input: { userID: string; organizationID: string }
): Promise<boolean> {
  const db = getSessionSyncDb(env.HYPERDRIVE.connectionString);
  const rows = await organizationAccessQuery(db, {
    kiloUserId: input.userID,
    organizationId: input.organizationID,
  });
  return rows.length > 0;
}
