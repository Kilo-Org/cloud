import { SESSION_INGEST_PRODUCTION_ORIGIN } from '@kilocode/sts-contracts';
import { resourceOriginOf } from '@kilocode/uts-contracts';
import type { InternalRouteContract } from '@kilocode/worker-utils/internal-service-receiver';

/** The one receiver identity every session-ingest internal STS receiver reports. */
export const SESSION_INGEST_RECEIVER = 'session-ingest';

/** The workload that calls cloud-agent-next's session-ingest binding and RPC routes. */
export const CLOUD_AGENT_NEXT_WORKLOAD = 'cloud-agent-next';

/** The legacy shared-secret header every session-ingest internal receiver guards against mixing. */
export const SESSION_INGEST_LEGACY_HEADER = 'X-Internal-Secret';

/** The session-ingest resource origin in each STS environment (production only is deployed). */
export const SESSION_INGEST_RESOURCE_ORIGINS = {
  production: SESSION_INGEST_PRODUCTION_ORIGIN,
} as const;

/** The loopback origin a local development run uses for session-ingest, from the UTS resource table. */
function sessionIngestLocalOrigin(): string {
  const origin = resourceOriginOf('development', SESSION_INGEST_RECEIVER);
  if (origin === null) {
    throw new Error('UTS_RESOURCE_ORIGINS.development must name session-ingest');
  }
  return origin;
}

export const SESSION_INGEST_LOCAL_ORIGIN = sessionIngestLocalOrigin();

/** Build a route contract with the shared legacy header configuration. */
export function sessionIngestRoute(
  route: Omit<InternalRouteContract, 'legacyHeader'>
): InternalRouteContract {
  return { ...route, legacyHeader: SESSION_INGEST_LEGACY_HEADER };
}
