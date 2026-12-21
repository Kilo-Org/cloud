import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import { organization_local_session_sync_policy as projection } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';

import type { AuthEnv } from './auth';

export function localSessionSyncPolicyQuery(db: WorkerDb, organizationID: string) {
  return db
    .select({ policy: projection.policy })
    .from(projection)
    .where(eq(projection.organization_id, organizationID));
}

export async function readLocalSessionSyncPolicy(
  env: Pick<AuthEnv, 'HYPERDRIVE'>,
  organizationID: string
) {
  const [row] = await localSessionSyncPolicyQuery(
    getWorkerDb(env.HYPERDRIVE.connectionString),
    organizationID
  );
  return row?.policy;
}
