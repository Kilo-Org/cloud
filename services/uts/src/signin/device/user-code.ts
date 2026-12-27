import { Buffer } from 'node:buffer';
import { z } from 'zod';
import type { UtsSecrets } from '../../secrets';

/**
 * RFC 8628 user codes (section 6.1): 8 characters from 20 consonants, shown as `XXXX-XXXX`, so a
 * code is easy to read and type and spells no word. 20^8 is about 2^34.6 codes; the identity store
 * keeps only an HMAC-SHA-256 of the normalized code under a key only UTS holds (design 5.2). An
 * account may enter at most 10 wrong codes per hour over all its sessions, and a client network
 * 30 (`checkUserCode` in `src/signin/rate-store.ts`).
 */
export const USER_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';
export const USER_CODE_LENGTH = 8;
export const USER_CODE_GROUP_LENGTH = 4;

const KeySchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** A random normalized user code. Rejection sampling keeps every character equally likely. */
export function newUserCode(): string {
  const characters: string[] = [];
  // 240 is the largest multiple of 20 below 256.
  const size = USER_CODE_ALPHABET.length;
  const limit = Math.floor(256 / size) * size;
  while (characters.length < USER_CODE_LENGTH) {
    for (const byte of crypto.getRandomValues(new Uint8Array(USER_CODE_LENGTH * 2))) {
      if (byte < limit && characters.length < USER_CODE_LENGTH) {
        characters.push(USER_CODE_ALPHABET[byte % size]);
      }
    }
  }
  return characters.join('');
}

/**
 * The code a user typed, normalized (RFC 8628 section 6.1): upper case, with punctuation and
 * whitespace dropped. Null when what is left is not 8 characters of the alphabet.
 */
export function normalizeUserCode(input: string): string | null {
  if (input.length > 32) return null;
  const normalized = input.toUpperCase().replace(/[\s\p{P}]+/gu, '');
  if (normalized.length !== USER_CODE_LENGTH) return null;
  return [...normalized].every(character => USER_CODE_ALPHABET.includes(character))
    ? normalized
    : null;
}

/** `XXXX-XXXX`, as the device shows it. */
export function formatUserCode(normalized: string): string {
  return `${normalized.slice(0, USER_CODE_GROUP_LENGTH)}-${normalized.slice(USER_CODE_GROUP_LENGTH)}`;
}

export type UserCodeKey = CryptoKey;

/**
 * The environment's user-code secret, `DEVICE_USER_CODE_KEY` from the UTS bundle
 * (src/secrets.ts): `off` where it is unset or empty (a manager placeholder), `misconfigured` where
 * it is not 32 bytes in base64url, `unavailable` where STS gave no usable bundle. It never throws:
 * in each of these cases the device grant is not served, and a bad value cannot fail the token,
 * metadata or any other route.
 */
export type UserCodeSecret =
  | { status: 'on'; secret: string }
  | { status: 'off' }
  | { status: 'misconfigured' }
  | { status: 'unavailable' };

export function userCodeSecret(secrets: UtsSecrets): UserCodeSecret {
  if (secrets.status === 'unavailable') return { status: 'unavailable' };
  const value = secrets.values.DEVICE_USER_CODE_KEY;
  if (value === undefined || value === '') return { status: 'off' };
  const parsed = KeySchema.safeParse(value);
  return parsed.success ? { status: 'on', secret: parsed.data } : { status: 'misconfigured' };
}

export async function importUserCodeKey(secret: string): Promise<UserCodeKey> {
  return await crypto.subtle.importKey(
    'raw',
    Buffer.from(secret, 'base64url'),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
}

/** HMAC-SHA-256 of the normalized code, the value `uts.device_codes.user_code_hash` holds. */
export async function userCodeHash(key: UserCodeKey, normalized: string): Promise<Uint8Array> {
  return new Uint8Array(
    await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(normalized))
  );
}
