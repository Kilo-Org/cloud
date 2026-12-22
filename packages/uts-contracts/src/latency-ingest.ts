import { UTS_ENDPOINTS, type UtsEnvironment } from './environment';

/**
 * Canonical client-latency ingest service contract: the UTS audience and telemetry write scope
 * its ingest gate verifies, the resource origin each environment registers, the local
 * development port, and the deployment identity each environment runs under.
 *
 * The Worker, its STS workload policy, the UTS origin and scope tables, the uts-feed admission
 * allowlist, and the mobile client all derive from these values. Static deployment configs
 * (wrangler.jsonc, STS policy, local mobile env templates) stay literal and are checked against
 * this contract by `services/latency-ingest/src/ingest.test.ts`.
 */
export const LATENCY_INGEST_AUDIENCE = 'latency-ingest';

export const LATENCY_INGEST_TELEMETRY_WRITE_SCOPE =
  `${LATENCY_INGEST_AUDIENCE}:telemetry.write` as const;

/** The fixed local development port (`services/latency-ingest/wrangler.jsonc` `dev.port`). */
export const LATENCY_INGEST_DEV_PORT = 8816;

/** The development loopback origin shares the UTS issuer host, on the ingest Worker's port. */
function developmentLoopbackOrigin(port: number): string {
  const origin = new URL(UTS_ENDPOINTS.development.issuer);
  origin.port = String(port);
  return origin.origin;
}

/** The HTTPS/loopback resource origin each UTS environment registers for the audience. */
export const LATENCY_INGEST_ORIGINS = {
  production: 'https://latency.kiloapps.io',
  development: developmentLoopbackOrigin(LATENCY_INGEST_DEV_PORT),
} as const satisfies Readonly<Record<UtsEnvironment, string>>;

/** The deployed Worker name and `props.caller` in each environment. */
export const LATENCY_INGEST_DEPLOYMENTS = {
  production: LATENCY_INGEST_AUDIENCE,
  development: `${LATENCY_INGEST_AUDIENCE}-local`,
} as const satisfies Readonly<Record<UtsEnvironment, string>>;

/** The one UTS user route the ingest Worker admits. */
export const LATENCY_INGEST_UTS_ROUTES = {
  telemetryWrite: {
    scope: LATENCY_INGEST_TELEMETRY_WRITE_SCOPE,
    requiresSession: true,
    org: 'optional',
  },
} as const;
