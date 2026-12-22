/** Wire header carrying a per-request execution callback capability. */
export const CALLBACK_CAPABILITY_HEADER = 'x-webhook-callback-capability';

/** Wire header carrying the capability's expiry in Unix milliseconds. */
export const CALLBACK_CAPABILITY_EXPIRY_HEADER = 'x-webhook-callback-capability-expires-at';

/** A capability value: base64url of 32 random bytes, unpadded. */
export const CALLBACK_CAPABILITY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
