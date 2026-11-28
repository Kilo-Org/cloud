/**
 * The per-request callback capability (decision M190). The queue consumer generates one random
 * value when it dispatches a webhook request to Cloud Agent Next, stores only its SHA-256 hash and
 * expiry on that request's row, and hands the value to Cloud Agent Next in the callback target's
 * headers. An STS-authenticated execution callback must present the live value for the exact
 * namespace, trigger and request it names. The capability alone never admits a callback: it only
 * binds an already valid STS token to one webhook request, as the legacy `X-Callback-Token` HMAC
 * does. The value travels only in this header: never in a URL, a log line or the database.
 */
export const CALLBACK_CAPABILITY_HEADER = 'x-webhook-callback-capability';

/**
 * How long a capability stays live from when its dispatch issues it. It is not a bound on
 * execution length and does not prove that earlier dispatches have drained. Only expiry ends it
 * (a request is claimed once, so its capability is never replaced); a terminal request status does
 * not. A live capability on a finished request admits nothing new: the route answers it as already
 * completed without changing the request, as it answers a late legacy callback.
 */
export const CALLBACK_CAPABILITY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const CAPABILITY_BYTES = 32;
/** base64url of 32 bytes, unpadded. */
const CAPABILITY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** SHA-256 of the value, lowercase hex: the only form the request row holds. */
export async function hashCallbackCapability(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export type IssuedCallbackCapability = { value: string; hash: string; expiresAt: number };

/** A fresh capability: 256 random bits, its hash and its expiry (Unix milliseconds). */
export async function issueCallbackCapability(
  now: number = Date.now()
): Promise<IssuedCallbackCapability> {
  const value = base64url(crypto.getRandomValues(new Uint8Array(CAPABILITY_BYTES)));
  return {
    value,
    hash: await hashCallbackCapability(value),
    expiresAt: now + CALLBACK_CAPABILITY_TTL_MS,
  };
}

/** The hash of a well-formed presented value, or null for a missing or malformed one. */
export async function presentedCapabilityHash(value: string | undefined): Promise<string | null> {
  if (value === undefined || !CAPABILITY_PATTERN.test(value)) return null;
  return hashCallbackCapability(value);
}
