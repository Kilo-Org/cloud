import {
  audienceOfScope,
  firstPartyClient,
  KILO_API_AUDIENCE,
  KILO_API_PROFILE_READ_SCOPE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  resourceOriginOf,
  UTS_ENDPOINTS,
  UTS_MAX_TOKENS_PER_CALL,
  type UtsEnvironment,
  UtsEnvironmentSchema,
} from '@kilocode/uts-contracts';
import { WEB_BASE_URL } from '@/lib/config';

const client = firstPartyClient(KILO_MOBILE_CLIENT_ID);
if (client?.kind !== 'public_native' || client.redirect.kind !== 'private_use_scheme') {
  throw new Error('Mobile OAuth redirect is not registered');
}
export const MOBILE_UTS_REDIRECT = client.redirect.uri;
export { KILO_API_PROFILE_READ_SCOPE as PROFILE_SCOPE };
export const ORGANIZATIONS_SCOPE = 'kilo-api:organizations.read';
export const EVENT_SCOPE = 'event-service:events.subscribe';
export const GATEWAY_SCOPE = KILO_GATEWAY_INFERENCE_SCOPE;
/**
 * The native sync client exchanges this scope at the Session Sync origin
 * (`POST /v1/auth/exchange`). The token is personal: the organization-bound exchange needs a
 * grant bound to that organization, which this sign-in does not request.
 */
export const SESSION_SYNC_SCOPE = 'session-sync:grants.exchange';
export const MOBILE_SCOPES: readonly string[] = [
  KILO_API_PROFILE_READ_SCOPE,
  ORGANIZATIONS_SCOPE,
  EVENT_SCOPE,
  GATEWAY_SCOPE,
  SESSION_SYNC_SCOPE,
];

/**
 * Every scope this build asks for must name a service origin the selected environment
 * registers; the authorization endpoint refuses a resource that names no service there.
 */
function scopesRegisteredIn(environment: UtsEnvironment): boolean {
  return MOBILE_SCOPES.every(
    scope => resourceOriginOf(environment, audienceOfScope(scope)) !== null
  );
}

export function mobileUtsConfig() {
  const environment = UtsEnvironmentSchema.options.find(
    candidate =>
      (__DEV__ || candidate !== 'development') &&
      resourceOriginOf(candidate, KILO_API_AUDIENCE) === WEB_BASE_URL
  );
  if (
    !environment ||
    !scopesRegisteredIn(environment) ||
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
