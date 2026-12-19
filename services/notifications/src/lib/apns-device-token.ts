const APNS_DEVICE_TOKEN_PATTERN = /^[a-f0-9]{32,512}$/;
const APNS_DEVICE_TOKEN_ANY_CASE_PATTERN = /^[a-fA-F0-9]{32,512}$/;

/** True only for a canonical (lowercase) hexadecimal APNs device token. */
export function isValidApnsDeviceToken(token: string): boolean {
  return APNS_DEVICE_TOKEN_PATTERN.test(token);
}

/** Lowercase a hexadecimal APNs device token; leave other push tokens untouched. */
export function canonicalizeApnsDeviceToken(token: string): string {
  return APNS_DEVICE_TOKEN_ANY_CASE_PATTERN.test(token) ? token.toLowerCase() : token;
}
