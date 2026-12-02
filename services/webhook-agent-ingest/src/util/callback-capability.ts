/** A random per-request proof. Store only its hash in the claimed row; never put the value in a URL. */
export const CALLBACK_CAPABILITY_HEADER = 'x-webhook-callback-capability';

/** Legacy-compatible dispatches issue a timed capability; its expiry is not a drain signal. */
export const CALLBACK_CAPABILITY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Reserved stored expiry for a capability valid for as long as its exact request row exists. */
export const REQUEST_LIFETIME_CAPABILITY = -1;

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
