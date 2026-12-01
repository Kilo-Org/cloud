import {
  firstPartyClient,
  KILO_API_AUDIENCE,
  KILO_API_PROFILE_READ_SCOPE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_MOBILE_CLIENT_ID,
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
export { KILO_API_PROFILE_READ_SCOPE as PROFILE_SCOPE };
export const ORGANIZATIONS_SCOPE = 'kilo-api:organizations.read';
export const EVENT_SCOPE = 'event-service:events.subscribe';
export const GATEWAY_SCOPE = KILO_GATEWAY_INFERENCE_SCOPE;
export const MOBILE_SCOPES: readonly string[] = [
  KILO_API_PROFILE_READ_SCOPE,
  ORGANIZATIONS_SCOPE,
  EVENT_SCOPE,
  GATEWAY_SCOPE,
];

export function mobileUtsConfig() {
  const environment = UtsEnvironmentSchema.options.find(
    candidate =>
      (__DEV__ || candidate !== 'development') &&
      resourceOriginOf(candidate, KILO_API_AUDIENCE) === WEB_BASE_URL
  );
  if (!environment || MOBILE_SCOPES.length > UTS_MAX_TOKENS_PER_CALL) {
    throw new Error('Mobile sign-in is unavailable for this API environment or scope set');
  }
  return {
    environment,
    issuer: UTS_ENDPOINTS[environment].issuer,
    unattestedLoopback:
      __DEV__ &&
      environment === 'development' &&
      process.env.EXPO_PUBLIC_MOBILE_UTS_LOCAL_UNATTESTED === 'true',
  };
}
