import { SESSION_INGEST_PRODUCTION_ORIGIN } from '@kilocode/sts-contracts';
import { resourceOriginOf } from '@kilocode/uts-contracts';

/** This Worker's receiver identity in STS observations and metadata. */
export const SESSION_INGEST_RECEIVER = 'session-ingest';

/** The legacy shared-secret header the internal routes still accept in non-STS modes. */
export const SESSION_INGEST_LEGACY_HEADER = 'X-Internal-Secret';

/**
 * This Worker's origin in each STS environment: the RFC 9728 `resource` and the base of the
 * challenge's metadata URL. Fixed here, never read from the request.
 */
export const SESSION_INGEST_RESOURCE_ORIGINS = {
  production: SESSION_INGEST_PRODUCTION_ORIGIN,
} as const;

/**
 * The local Worker origin on loopback for local development runs, taken from the canonical UTS
 * development resource table so the two stay in sync.
 */
const localOrigin = resourceOriginOf('development', SESSION_INGEST_RECEIVER);
if (localOrigin === null) {
  throw new Error(`No development resource origin registered for ${SESSION_INGEST_RECEIVER}`);
}
export const SESSION_INGEST_LOCAL_ORIGIN = localOrigin;
