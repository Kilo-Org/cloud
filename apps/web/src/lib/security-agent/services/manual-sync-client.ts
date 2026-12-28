import 'server-only';
import { STS_SECURITY_SYNC_MANUAL_SYNC } from '@kilocode/sts-contracts';
import {
  MANUAL_SYNC_ROUTING_DISABLED_ERROR,
  MANUAL_SYNC_ROUTE_PATH,
  MANUAL_SYNC_SCHEMA_VERSION,
  type ManualSecuritySyncCommandInput,
} from '@kilocode/worker-utils/security-auto-analysis-policy';
import {
  postSecurityWorkerCommand,
  type AcceptedSecurityWorkerCommand,
} from './security-sync-worker-client';
import type { SecurityReviewOwner } from '../core/types';

type ManualSecuritySyncActor = {
  id: string;
  email?: string | null;
  name?: string | null;
};

type SubmitManualSecuritySyncParams = {
  owner: SecurityReviewOwner;
  actor: ManualSecuritySyncActor;
  repoFullName?: string;
  origin?: 'manual' | 'dashboard_refresh' | 'enable_initial_sync';
  /** Stable per-intent operation key; the Worker reuses the original command on a same-key retry. */
  operationKey?: string;
};

export async function submitManualSecuritySync(
  params: SubmitManualSecuritySyncParams
): Promise<AcceptedSecurityWorkerCommand> {
  const body: ManualSecuritySyncCommandInput = {
    schemaVersion: MANUAL_SYNC_SCHEMA_VERSION,
    owner: params.owner,
    actor: params.actor,
    origin: params.origin,
    repoFullName: params.repoFullName,
    ...(params.operationKey !== undefined ? { operationKey: params.operationKey } : {}),
  };
  return postSecurityWorkerCommand({
    path: MANUAL_SYNC_ROUTE_PATH,
    scope: STS_SECURITY_SYNC_MANUAL_SYNC,
    service: 'sync',
    disabledRoutingError: MANUAL_SYNC_ROUTING_DISABLED_ERROR,
    body,
  });
}
