import { bytesToBase64url } from './base64url';

/**
 * PostgreSQL SCRAM-SHA-256 verifier (RFC 5802 / RFC 7677) and ephemeral password generation for
 * CI database migration leases. Passing a SCRAM verifier to `create_lease` means the plaintext
 * password never crosses the wire to Postgres and never appears in any DDL or statement log.
 * This is the one implementation: `services/sts` keeps its own copy only until its lease code
 * moves onto this package.
 */

const SCRAM_ITERATIONS = 4096;
const SCRAM_SALT_BYTES = 16;

/** Safe base64 + separators pattern for a PostgreSQL SCRAM-SHA-256 verifier. */
export const SCRAM_VERIFIER_PATTERN =
  /^SCRAM-SHA-256\$[0-9]+:[A-Za-z0-9+/]+=*\$[A-Za-z0-9+/]+=*:[A-Za-z0-9+/]+=*$/;

const encoder = new TextEncoder();

function toBase64(bytes: ArrayBuffer | Uint8Array): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

async function hmacSha256(key: ArrayBuffer, message: string): Promise<ArrayBuffer> {
  const hmacKey = await crypto.subtle.importKey(
    'raw',
    key,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return await crypto.subtle.sign('HMAC', hmacKey, encoder.encode(message));
}

/**
 * Computes PostgreSQL's `SCRAM-SHA-256$<iter>:<salt>$<StoredKey>:<ServerKey>` verifier.
 * Passwords from `randomPostgresPassword()` are ASCII base64url, unchanged by SASLprep.
 */
export async function scramVerifier(
  password: string,
  salt: Uint8Array = crypto.getRandomValues(new Uint8Array(SCRAM_SALT_BYTES))
): Promise<string> {
  const passwordKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const salted = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: SCRAM_ITERATIONS },
    passwordKey,
    256
  );
  const clientKey = await hmacSha256(salted, 'Client Key');
  const storedKey = await crypto.subtle.digest('SHA-256', clientKey);
  const serverKey = await hmacSha256(salted, 'Server Key');
  const verifier = `SCRAM-SHA-256$${SCRAM_ITERATIONS}:${toBase64(salt)}$${toBase64(storedKey)}:${toBase64(serverKey)}`;
  if (!SCRAM_VERIFIER_PATTERN.test(verifier)) {
    throw new Error('generated SCRAM verifier did not match expected format');
  }
  return verifier;
}

/** Generates a 256-bit random base64url password (43 ASCII characters, URL-safe). */
export function randomPostgresPassword(): string {
  return bytesToBase64url(crypto.getRandomValues(new Uint8Array(32)));
}
