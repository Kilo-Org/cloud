import {
  audienceOfScope,
  firstPartyClient,
  KILO_API_AUDIENCE,
  KILO_API_PROFILE_READ_SCOPE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_MCP_CATALOG_INVOKE_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  resourceOfAudience,
  resourceOriginOf,
  UTS_ENDPOINTS,
  UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES,
  UtsEnvironmentSchema,
} from '@kilocode/uts-contracts';
import { WEB_BASE_URL } from '@/lib/config';

import { MOBILE_UTS_PROCEDURE_SCOPES } from './uts-procedure-scopes';

const client = firstPartyClient(KILO_MOBILE_CLIENT_ID);
if (client?.kind !== 'public_native' || client.redirect.kind !== 'private_use_scheme') {
  throw new Error('Mobile OAuth redirect is not registered');
}
export const MOBILE_UTS_REDIRECT = client.redirect.uri;
export { KILO_API_PROFILE_READ_SCOPE as PROFILE_SCOPE };
export const ORGANIZATIONS_SCOPE = 'kilo-api:organizations.read';
export const EXA_SCOPE = 'kilo-api:exa.search';
export const CLOUD_AGENT_SESSIONS_READ_SCOPE = 'kilo-api:cloud-agent.sessions.read';
export const EVENT_SCOPE = 'event-service:events.subscribe';
export const GATEWAY_SCOPE = KILO_GATEWAY_INFERENCE_SCOPE;
/**
 * The client latency telemetry write: the ingest Worker verifies it, so the app sends a token
 * issued for the latency resource rather than a Kilo API identity bearer.
 */
export const LATENCY_INGEST_SCOPE = 'latency-ingest:telemetry.write';
/**
 * The native sync client exchanges this scope at the Session Sync origin
 * (`POST /v1/auth/exchange`). The token is personal: the organization-bound exchange needs a
 * grant bound to that organization, which this sign-in does not request.
 */
export const SESSION_SYNC_SCOPE = 'session-sync:grants.exchange';

/**
 * A scope the sign-in does not ask the grant for even though the link routes it. The
 * pending-interactions read is gated by its own server switch and is not granted in every
 * deployment; asking for it in the baseline grant turns that missing grant into a failed sign-in
 * for every scope. The link mints it on its own exchange, so a deployment that grants it admits
 * the read and one that does not refuses only that call.
 */
const DEFERRED_SCOPES: ReadonlySet<string> = new Set([
  'kilo-api:cloud-agent.pending-interactions.read',
]);

/**
 * Every narrow scope the tRPC link routes, plus the three service scopes the app reads outside
 * `/api/trpc`. One grant holds them all: the issuer admits a first-party client up to
 * `UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES`, and every scope is registered for `kilo-mobile`.
 */
export const MOBILE_SCOPES: readonly string[] = [
  ...new Set([
    ...Object.values(MOBILE_UTS_PROCEDURE_SCOPES),
    EVENT_SCOPE,
    EXA_SCOPE,
    GATEWAY_SCOPE,
    SESSION_SYNC_SCOPE,
    LATENCY_INGEST_SCOPE,
    KILO_MCP_CATALOG_INVOKE_SCOPE,
  ]),
];

/** The scopes the sign-in asks the grant for: the routed set without the switch-gated ones. */
const GRANT_SCOPES: readonly string[] = MOBILE_SCOPES.filter(scope => !DEFERRED_SCOPES.has(scope));

/**
 * A development origin on the local network. A phone on the LAN reaches the dev server by its
 * address, which no environment registers, so development resolves the environment itself and
 * keeps the issuer's own endpoints.
 */
function isLanDevelopmentOrigin(origin: string): boolean {
  try {
    const { hostname, protocol } = new URL(origin);
    return (
      protocol === 'http:' &&
      (hostname === 'localhost' ||
        hostname === '127.0.0.1' ||
        hostname === '10.0.2.2' ||
        hostname.startsWith('10.') ||
        hostname.startsWith('192.168.') ||
        /^172\.(?:1[6-9]|2\d|3[01])\./u.test(hostname))
    );
  } catch {
    return false;
  }
}

/**
 * Every scope this build asks for must be expressible as the exact RFC 8707 resource indicator
 * `urn:kilo:service:<audience>`, which the issuer accepts in every environment. Sign-in and
 * restore therefore do not depend on the selected environment registering the service's HTTPS
 * origin: staging registers no Event Service or Session Sync origin, yet a staging grant still
 * names those scopes and leaves them to the exchange-time check. A scope whose origin the
 * environment does not register stays refused at exchange (`mobileAccessToken`).
 */
function scopesNameIssuerServices(): boolean {
  return GRANT_SCOPES.every(scope => {
    try {
      resourceOfAudience(audienceOfScope(scope));
      return true;
    } catch {
      return false;
    }
  });
}

export function mobileUtsConfig() {
  const environment =
    UtsEnvironmentSchema.options.find(
      candidate =>
        (__DEV__ || candidate !== 'development') &&
        resourceOriginOf(candidate, KILO_API_AUDIENCE) === WEB_BASE_URL
    ) ?? (__DEV__ && isLanDevelopmentOrigin(WEB_BASE_URL) ? 'development' : undefined);
  if (
    !environment ||
    !scopesNameIssuerServices() ||
    GRANT_SCOPES.length > UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES
  ) {
    throw new Error('Mobile sign-in is unavailable for this API environment or scope set');
  }
  return {
    environment,
    issuer: UTS_ENDPOINTS[environment].issuer,
    scopes: GRANT_SCOPES,
    unattestedLoopback:
      __DEV__ &&
      environment === 'development' &&
      process.env.EXPO_PUBLIC_MOBILE_UTS_LOCAL_UNATTESTED === 'true',
  };
}
