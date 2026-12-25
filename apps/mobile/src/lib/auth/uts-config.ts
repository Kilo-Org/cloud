import {
  audienceOfScope,
  EVENT_SERVICE_SUBSCRIBE_SCOPE,
  firstPartyClient,
  KILO_API_AUDIENCE,
  KILO_API_PROFILE_READ_SCOPE,
  KILO_API_UTS_SCOPES,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_MCP_CATALOG_INVOKE_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  LATENCY_INGEST_TELEMETRY_WRITE_SCOPE,
  resourceOfAudience,
  resourceOriginOf,
  SESSION_INGEST_DIFF_SCOPE,
  SESSION_SYNC_GRANTS_EXCHANGE_SCOPE,
  UTS_ENDPOINTS,
  UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES,
  UTS_MAX_TOKENS_PER_CALL,
} from '@kilocode/uts-contracts';
import { WEB_BASE_URL } from '@/lib/config';

import { MOBILE_UTS_PROCEDURE_SCOPES } from './uts-procedure-scopes';

const client = firstPartyClient(KILO_MOBILE_CLIENT_ID);
if (client?.kind !== 'public_native' || client.redirect.kind !== 'private_use_scheme') {
  throw new Error('Mobile OAuth redirect is not registered');
}
export const MOBILE_UTS_REDIRECT = client.redirect.uri;
export { KILO_API_PROFILE_READ_SCOPE as PROFILE_SCOPE };
export const ORGANIZATIONS_SCOPE = KILO_API_UTS_SCOPES.organizationsRead;
export const ACCOUNT_SECURITY_WRITE_SCOPE = KILO_API_UTS_SCOPES.accountSecurityWrite;
export const EXA_SCOPE = KILO_API_UTS_SCOPES.exaSearch;
export const CLOUD_AGENT_SESSIONS_READ_SCOPE = KILO_API_UTS_SCOPES.cloudAgentSessionsRead;
export const EVENT_SCOPE = EVENT_SERVICE_SUBSCRIBE_SCOPE;
export const GATEWAY_SCOPE = KILO_GATEWAY_INFERENCE_SCOPE;
/**
 * The client latency telemetry write: the ingest Worker verifies it, so the app sends a token
 * issued for the latency resource rather than a Kilo API identity bearer.
 */
export const LATENCY_INGEST_SCOPE = LATENCY_INGEST_TELEMETRY_WRITE_SCOPE;
/**
 * The native sync client exchanges this scope at the Session Sync origin
 * (`POST /v1/auth/exchange`). The token is personal: the organization-bound exchange needs a
 * grant bound to that organization, which this sign-in does not request.
 */
export const SESSION_SYNC_SCOPE = SESSION_SYNC_GRANTS_EXCHANGE_SCOPE;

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
    SESSION_INGEST_DIFF_SCOPE,
    LATENCY_INGEST_SCOPE,
    KILO_MCP_CATALOG_INVOKE_SCOPE,
  ]),
];

/**
 * The scopes a cold launch reads before the first screen settles: the restore's profile token and
 * the service reads startup screens make. Their restore mints them in one `POST /token` call, so
 * the grant's remaining scopes stay lazy. One call carries at most `UTS_MAX_TOKENS_PER_CALL`
 * tokens.
 */
export const MOBILE_STARTUP_SCOPES: readonly string[] = [
  KILO_API_PROFILE_READ_SCOPE,
  ORGANIZATIONS_SCOPE,
  CLOUD_AGENT_SESSIONS_READ_SCOPE,
  SESSION_SYNC_SCOPE,
  EVENT_SCOPE,
  GATEWAY_SCOPE,
  LATENCY_INGEST_SCOPE,
].slice(0, UTS_MAX_TOKENS_PER_CALL);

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
  return MOBILE_SCOPES.every(scope => {
    try {
      resourceOfAudience(audienceOfScope(scope));
      return true;
    } catch {
      return false;
    }
  });
}

const ALLOWED_MOBILE_ENVIRONMENTS = ['production', 'development'] as const;

let cachedMobileUtsConfig:
  | {
      readonly dev: boolean;
      readonly unattested: string | undefined;
      readonly config: ReturnType<typeof resolveMobileUtsConfig>;
    }
  | undefined = undefined;

function resolveMobileUtsConfig() {
  const environment =
    ALLOWED_MOBILE_ENVIRONMENTS.find(
      candidate =>
        (__DEV__ || candidate !== 'development') &&
        resourceOriginOf(candidate, KILO_API_AUDIENCE) === WEB_BASE_URL
    ) ?? (__DEV__ && isLanDevelopmentOrigin(WEB_BASE_URL) ? 'development' : undefined);
  if (
    !environment ||
    !scopesNameIssuerServices() ||
    MOBILE_SCOPES.length > UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES
  ) {
    throw new Error('Mobile sign-in is unavailable for this API environment or scope set');
  }
  return {
    environment,
    issuer: UTS_ENDPOINTS[environment].issuer,
    scopes: MOBILE_SCOPES,
    unattestedLoopback:
      __DEV__ &&
      environment === 'development' &&
      process.env.EXPO_PUBLIC_MOBILE_UTS_LOCAL_UNATTESTED === 'true',
  };
}

export function mobileUtsConfig() {
  const dev = __DEV__;
  const unattested = process.env.EXPO_PUBLIC_MOBILE_UTS_LOCAL_UNATTESTED;
  if (cachedMobileUtsConfig?.dev === dev && cachedMobileUtsConfig.unattested === unattested) {
    return cachedMobileUtsConfig.config;
  }
  const config = resolveMobileUtsConfig();
  cachedMobileUtsConfig = { dev, unattested, config };
  return config;
}
