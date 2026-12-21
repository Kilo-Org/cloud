import { UTS_ENDPOINTS, type UtsEnvironment } from './environment';

/**
 * The latency-ingest Worker's canonical UTS contract: its audience, telemetry write scope,
 * deployment names, and the origins each environment registers for it. UTS scope/resource
 * tables and the Worker's auth gate, health identity, STS broker proof, feed-auth caller,
 * uts-feed production reader allowlist, and mobile token resolution all read these values so
 * they cannot drift apart.
 */
export const LATENCY_INGEST_AUDIENCE = 'latency-ingest';

export const LATENCY_INGEST_TELEMETRY_WRITE_SCOPE = `${LATENCY_INGEST_AUDIENCE}:telemetry.write`;

export const LATENCY_INGEST_PRODUCTION_ORIGIN = 'https://latency.kiloapps.io';

export const LATENCY_INGEST_DEVELOPMENT_PORT = 8816;

/** The development origin is the UTS issuer origin on the Worker's local development port. */
function developmentOrigin(port: number): string {
  const issuer = new URL(UTS_ENDPOINTS.development.issuer);
  issuer.port = String(port);
  return issuer.origin;
}

export const LATENCY_INGEST_DEVELOPMENT_ORIGIN = developmentOrigin(LATENCY_INGEST_DEVELOPMENT_PORT);

export const LATENCY_INGEST_ORIGINS: Readonly<Record<UtsEnvironment, string>> = {
  production: LATENCY_INGEST_PRODUCTION_ORIGIN,
  development: LATENCY_INGEST_DEVELOPMENT_ORIGIN,
};

/** The deployed Worker name and `props.caller` / STS workload in each environment. */
export const LATENCY_INGEST_DEPLOYMENTS: Readonly<Record<UtsEnvironment, string>> = {
  production: LATENCY_INGEST_AUDIENCE,
  development: `${LATENCY_INGEST_AUDIENCE}-local`,
};
