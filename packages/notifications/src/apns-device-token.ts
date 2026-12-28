/** Canonical (lowercase) hexadecimal APNs device tokens of length 32..512. */
export const APNS_DEVICE_TOKEN_PATTERN = /^[a-f0-9]{32,512}$/;

/** Hexadecimal APNs device tokens of length 32..512, in either case. */
export const APNS_DEVICE_TOKEN_ANY_CASE_PATTERN = /^[a-fA-F0-9]{32,512}$/;

/** True only for a canonical (lowercase) hexadecimal APNs device token. */
export function isValidApnsDeviceToken(token: string): boolean {
  return APNS_DEVICE_TOKEN_PATTERN.test(token);
}

/** True for a hexadecimal APNs device token, in either case. */
export function isApnsDeviceToken(token: string): boolean {
  return APNS_DEVICE_TOKEN_ANY_CASE_PATTERN.test(token);
}

/** Lowercase a hexadecimal APNs device token; leave other push tokens untouched. */
export function canonicalizeApnsDeviceToken(token: string): string {
  return APNS_DEVICE_TOKEN_ANY_CASE_PATTERN.test(token) ? token.toLowerCase() : token;
}
