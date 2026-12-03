import {
  audienceOfScope,
  firstPartyClient,
  KILO_API_AUDIENCE,
  KILO_API_UTS_SCOPES,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  resourceOfAudience,
  resourceOriginOf,
  UTS_ENDPOINTS,
  UTS_MAX_TOKENS_PER_CALL,
  UtsEnvironmentSchema,
} from '@kilocode/uts-contracts';
import { WEB_BASE_URL } from '@/lib/config';

const client = firstPartyClient(KILO_MOBILE_CLIENT_ID);
if (client?.kind !== 'public_native' || client.redirect.kind !== 'private_use_scheme') {
  throw new Error('Mobile OAuth redirect is not registered');
}
export const MOBILE_UTS_REDIRECT = client.redirect.uri;
/**
 * The one Kilo API scope this sign-in asks for: act as this signed-in user from the mobile app.
 * The Web admits the mobile router's procedures under it, minus its checked-in deny-list, so a
 * batch of procedures shares one token instead of one per procedure (the grant mints at most
 * `UTS_MAX_TOKENS_PER_CALL`). Authorization stays per procedure on the server.
 */
export const MOBILE_SESSION_SCOPE = KILO_API_UTS_SCOPES.mobileSession;
export const EVENT_SCOPE = 'event-service:events.subscribe';
export const GATEWAY_SCOPE = KILO_GATEWAY_INFERENCE_SCOPE;
/**
 * The native sync client exchanges this scope at the Session Sync origin
 * (`POST /v1/auth/exchange`). The token is personal: the organization-bound exchange needs a
 * grant bound to that organization, which this sign-in does not request.
 */
export const SESSION_SYNC_SCOPE = 'session-sync:grants.exchange';
export const MOBILE_SCOPES: readonly string[] = [
  MOBILE_SESSION_SCOPE,
  EVENT_SCOPE,
  GATEWAY_SCOPE,
  SESSION_SYNC_SCOPE,
];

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

export function mobileUtsConfig() {
  const environment = UtsEnvironmentSchema.options.find(
    candidate =>
      (__DEV__ || candidate !== 'development') &&
      resourceOriginOf(candidate, KILO_API_AUDIENCE) === WEB_BASE_URL
  );
  if (
    !environment ||
    !scopesNameIssuerServices() ||
    MOBILE_SCOPES.length > UTS_MAX_TOKENS_PER_CALL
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
