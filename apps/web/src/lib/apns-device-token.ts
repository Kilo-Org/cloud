const APNS_DEVICE_TOKEN_PATTERN = /^[a-fA-F0-9]{32,512}$/;

/** True for a hexadecimal APNs device token, in either case. */
export function isApnsDeviceToken(token: string): boolean {
  return APNS_DEVICE_TOKEN_PATTERN.test(token);
}

/** Lowercase a hexadecimal APNs device token; leave other push tokens untouched. */
export function canonicalizeApnsDeviceToken(token: string): string {
  return isApnsDeviceToken(token) ? token.toLowerCase() : token;
}
