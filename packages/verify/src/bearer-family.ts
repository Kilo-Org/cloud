import { BOT_KEY_PREFIX, PAT_PREFIX } from './pat-format';

/**
 * The runtime-neutral classifier of a presented bearer's family. It reads only the token's shape,
 * imports no verifier, key set, feed or STS client, and uses Web platform APIs only so Workers and
 * browsers share one implementation.
 */

export type BearerFamily = 'legacy' | 'uts';

/** Longest encoded JWS header the family check reads; an access-token header is far shorter. */
export const MAX_ENCODED_HEADER_LENGTH = 512;

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

/**
 * The JSON of one compact-JWS segment, or null when it is not base64url-encoded JSON. Base64url
 * must be strict (only the URL-safe alphabet, canonical padding) and the bytes must be valid UTF-8.
 */
export function decodeBase64UrlJsonSegment(segment: string): unknown {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  try {
    const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    return JSON.parse(UTF8_DECODER.decode(bytes));
  } catch {
    return null;
  }
}

/** RFC 9068 section 4: `at+jwt` or `application/at+jwt`, compared case-insensitively. */
function isAccessTokenTyp(typ: unknown): boolean {
  return typeof typ === 'string' && typ.toLowerCase().replace(/^application\//, '') === 'at+jwt';
}

/** Whether a decoded protected header names a UTS access token: an allowed algorithm, `typ: at+jwt`. */
export function isUtsProtectedHeader(header: unknown): boolean {
  return (
    typeof header === 'object' &&
    header !== null &&
    'alg' in header &&
    (header.alg === 'EdDSA' || header.alg === 'ML-DSA-87') &&
    'typ' in header &&
    isAccessTokenTyp(header.typ)
  );
}

/**
 * The family a presented bearer belongs to, read from its shape before any verification, so each
 * credential reaches exactly one verifier: a `kilo_pat_` PAT, a `kilo_bot_` org bot key, or a
 * compact JWS whose header names EdDSA or ML-DSA-87 and `typ: at+jwt` is UTS; every other bearer is legacy,
 * which verifies HS256 only. Only the header segment is read, and at most
 * `MAX_ENCODED_HEADER_LENGTH` characters of it. A failure in one family never retries in the other.
 *
 * A truncated compact JWS whose delimiter is missing still names its family when the whole bearer
 * is an intact UTS protected header: it is UTS, so a dual mode refuses it as a UTS credential
 * instead of letting a failed UTS presentation reach legacy admission or a public fallback.
 *
 * An optional pre-parsed `header` skips decoding the header segment on the happy path; the
 * long-lived prefixes and the encoded header bound are still checked first.
 */
export function classifyBearerFamily(
  token: string,
  header?: Readonly<Record<string, unknown>> | null
): BearerFamily {
  if (token.startsWith(PAT_PREFIX) || token.startsWith(BOT_KEY_PREFIX)) return 'uts';
  const head = token.slice(0, MAX_ENCODED_HEADER_LENGTH + 1);
  const headerEnd = head.indexOf('.');
  if (headerEnd === 0) return 'legacy';
  if (headerEnd === -1 && head.length > MAX_ENCODED_HEADER_LENGTH) return 'legacy';
  if (header !== undefined) return isUtsProtectedHeader(header) ? 'uts' : 'legacy';
  const segment = headerEnd === -1 ? head : head.slice(0, headerEnd);
  return isUtsProtectedHeader(decodeBase64UrlJsonSegment(segment)) ? 'uts' : 'legacy';
}
