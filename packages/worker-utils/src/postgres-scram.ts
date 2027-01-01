import { bytesToBase64url } from './base64url';

/**
 * PostgreSQL SCRAM-SHA-256 verifier (RFC 5802 / RFC 7677) and ephemeral password generation.
 * Passing a SCRAM verifier means the plaintext password never crosses the wire to Postgres and
 * never appears in any DDL or statement log.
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
    { name: 'PBKDF2', hash: 'SHA-256', salt: new Uint8Array(salt), iterations: SCRAM_ITERATIONS },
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

/** PostgreSQL SQLSTATEs for invalid password or invalid authorization specification. */
export const POSTGRES_AUTH_SQLSTATE_PATTERN = /^(28P01|28000)$/;

const POSTGRES_SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;
const POSTGRES_ERRNO_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

export class NotScramError extends Error {
  override readonly name = 'NotScramError';
}

export function postgresErrnoCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null;
  return typeof error.code === 'string' && POSTGRES_ERRNO_PATTERN.test(error.code)
    ? error.code
    : null;
}

function isPostgresErrnoCode(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = postgresErrnoCode(error);
  if (code === null || 'severity' in error) return false;
  return code.startsWith('E') || 'errno' in error || 'syscall' in error;
}

/**
 * Returns the PostgreSQL server SQLSTATE carried by an error. Node/socket errno codes such as
 * `EPIPE` are five uppercase letters and would otherwise read as a SQLSTATE; a real server error
 * always carries `severity`, so it keeps its code.
 */
export function postgresSqlState(error: unknown): string | null {
  if (isPostgresErrnoCode(error)) return null;
  if (typeof error !== 'object' || error === null || !('code' in error)) return null;
  return typeof error.code === 'string' && POSTGRES_SQLSTATE_PATTERN.test(error.code)
    ? error.code
    : null;
}

export interface ScramGuardableConnection {
  once(
    event: 'authenticationCleartextPassword' | 'authenticationMD5Password',
    listener: () => void
  ): unknown;
  stream?: { destroy?: (error?: Error) => void } | undefined;
}

/**
 * Builds a `pg` password callback and connection guard that refuse cleartext and MD5 password
 * requests before `pg` invokes the callback, so only SCRAM-SHA-256 is accepted.
 */
export function createScramOnlyAuth(
  password: string,
  options: { destroyStreamOnRefusal?: boolean } = {}
): {
  password: () => Promise<string>;
  guard: (connection: ScramGuardableConnection) => void;
  refused: () => boolean;
} {
  let notScram = false;
  return {
    password: async () => {
      if (notScram) throw new NotScramError('server did not ask for SCRAM-SHA-256');
      return password;
    },
    refused: () => notScram,
    guard: connection => {
      // These listeners run before the client's own, which then asks the password callback.
      const refuse = () => {
        notScram = true;
        if (options.destroyStreamOnRefusal) {
          connection.stream?.destroy?.(new NotScramError('server did not ask for SCRAM-SHA-256'));
        }
      };
      connection.once('authenticationCleartextPassword', refuse);
      connection.once('authenticationMD5Password', refuse);
    },
  };
}
