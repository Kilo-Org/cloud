import {
  audienceOfScope,
  firstPartyClient,
  KILO_API_AUDIENCE,
  KILO_API_PROFILE_READ_SCOPE,
  KILO_API_UTS_SCOPES,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  resourceOfAudience,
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
export const ORGANIZATIONS_SCOPE = KILO_API_UTS_SCOPES.organizationsRead;
export const DELIVERY_SCOPE = KILO_API_UTS_SCOPES.deliveryManage;
export const EVENT_SCOPE = 'event-service:events.subscribe';
export const GATEWAY_SCOPE = KILO_GATEWAY_INFERENCE_SCOPE;
/**
 * The native sync client exchanges this scope at the Session Sync origin
 * (`POST /v1/auth/exchange`). The token is personal: the organization-bound exchange needs a
 * grant bound to that organization, which this sign-in does not request.
 */
export const SESSION_SYNC_SCOPE = 'session-sync:grants.exchange';
/**
 * The change view of a personal session: the cumulative diff only, never the transcript. The
 * grant is asked for it at sign-in, so a session that predates it keeps what it consented to and
 * the app re-authorizes before it can read a diff.
 */
export const SESSION_INGEST_DIFF_SCOPE = 'session-ingest:sessions.diff';
export const MOBILE_SCOPES: readonly string[] = [
  KILO_API_PROFILE_READ_SCOPE,
  ORGANIZATIONS_SCOPE,
  DELIVERY_SCOPE,
  EVENT_SCOPE,
  GATEWAY_SCOPE,
  SESSION_SYNC_SCOPE,
  SESSION_INGEST_DIFF_SCOPE,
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

export function mobileUtsEnvironment() {
  return UtsEnvironmentSchema.options.find(
    candidate =>
      (__DEV__ || candidate !== 'development') &&
      resourceOriginOf(candidate, KILO_API_AUDIENCE) === WEB_BASE_URL
  );
}

export function mobileUtsRecordKey(environment: UtsEnvironment): string {
  return `mobile.uts.credentials.v1.${environment}`;
}

export function mobileUtsConfig() {
  const environment = mobileUtsEnvironment();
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
    localAndroidAttestation:
      __DEV__ &&
      environment === 'development' &&
      process.env.EXPO_PUBLIC_MOBILE_UTS_LOCAL_ANDROID_ATTESTATION === 'true',
  };
}
