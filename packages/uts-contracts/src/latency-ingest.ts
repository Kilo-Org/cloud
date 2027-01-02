import { localServiceOrigin } from '@kilocode/sts-contracts';

/**
 * The canonical latency-ingest contract: the Worker identity, its UTS audience and
 * telemetry-write scope, and the production and local development origins. Worker code,
 * the UTS scope and origin registries, the feed admission list, and mobile all read these
 * values instead of repeating literals.
 */
export const LATENCY_INGEST_SERVICE_NAME = 'latency-ingest';

/** The local-profile Worker name and its local STS/feed caller identity. */
export const LATENCY_INGEST_LOCAL_SERVICE_NAME = `${LATENCY_INGEST_SERVICE_NAME}-local`;

export const LATENCY_INGEST_AUDIENCE = LATENCY_INGEST_SERVICE_NAME;

/** The one UTS scope the app requests and the Worker's ingest gate accepts. */
export const LATENCY_INGEST_TELEMETRY_WRITE_SCOPE = `${LATENCY_INGEST_AUDIENCE}:telemetry.write`;

export const LATENCY_INGEST_PRODUCTION_HOST = 'latency.kiloapps.io';
export const LATENCY_INGEST_PRODUCTION_ORIGIN = `https://${LATENCY_INGEST_PRODUCTION_HOST}`;

export const LATENCY_INGEST_DEVELOPMENT_PORT = 8816;
export const LATENCY_INGEST_DEVELOPMENT_ORIGIN = localServiceOrigin(
  LATENCY_INGEST_DEVELOPMENT_PORT
);
