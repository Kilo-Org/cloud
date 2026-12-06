import { MAX_AUTHORIZATION_LENGTH } from '@kilocode/verify/limits';
import { BOT_KEY_PREFIX, PAT_PREFIX } from '@kilocode/verify/pat-format';

/**
 * The bearer-family classifier of the `kilo-api` gate. It reads only a token's shape, imports no
 * verifier, key set, feed or STS client, and keeps those behind the lazy
 * `kilo-api-uts-transport` module.
 */

/** Longest encoded JWS header the family check reads; an access-token header is far shorter. */
const MAX_ENCODED_HEADER_LENGTH = 512;

/** The JSON of one compact-JWS segment, or null when it is not base64url-encoded JSON. */
export function decodeSegment(segment: string): unknown {
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function utsProtectedHeader(segment: string): boolean {
  const header = decodeSegment(segment);
  return (
    typeof header === 'object' &&
    header !== null &&
    'alg' in header &&
    header.alg === 'EdDSA' &&
    'typ' in header &&
    header.typ === 'at+jwt'
  );
}

/**
 * The family a presented bearer belongs to, read from its shape before any verification, so each
 * credential reaches exactly one verifier: a `kilo_pat_` PAT or a JWS whose header names `EdDSA`
 * and `typ: at+jwt` is UTS; every other bearer is legacy, which verifies HS256 only, so no token
 * the legacy path accepts is ever UTS. Only the header segment is read, and at most
 * `MAX_ENCODED_HEADER_LENGTH` characters of it. A failure in one family never retries in the other.
 *
 * A truncated compact JWS whose delimiter is missing still names its family when the whole bearer
 * is an intact UTS protected header: it is UTS, so a dual mode refuses it as a UTS credential
 * instead of letting a failed UTS presentation reach legacy admission or a public fallback.
 */
export function kiloApiBearerFamily(token: string): 'legacy' | 'uts' {
  if (token.startsWith(PAT_PREFIX) || token.startsWith(BOT_KEY_PREFIX)) return 'uts';
  const head = token.slice(0, MAX_ENCODED_HEADER_LENGTH + 1);
  const headerEnd = head.indexOf('.');
  if (headerEnd === 0) return 'legacy';
  return utsProtectedHeader(headerEnd === -1 ? head : head.slice(0, headerEnd)) ? 'uts' : 'legacy';
}

/**
 * The `scope` an unverified compact UTS access token names, or null for any other bearer. It only
 * selects the policy a request is verified under; verification checks every claim itself.
 */
export function presentedUtsScope(token: string): string | null {
  if (token.length > MAX_AUTHORIZATION_LENGTH) return null;
  const segments = token.split('.');
  if (segments.length !== 3 || segments[0] === undefined || segments[1] === undefined) return null;
  if (!utsProtectedHeader(segments[0])) return null;
  const payload = decodeSegment(segments[1]);
  return typeof payload === 'object' &&
    payload !== null &&
    'scope' in payload &&
    typeof payload.scope === 'string'
    ? payload.scope
    : null;
}

/**
 * Whether verifying `token` warrants reading the feed token early: a compact UTS JWS within the
 * verifier's length bound whose unverified payload names no actor. A PAT, which this verifier
 * refuses, and a delegated token, which only the Kilo MCP reads accept, never start a read. This
 * answer only schedules work: verification ignores it and checks every claim itself.
 */
export function prewarmsFeedToken(token: string): boolean {
  if (token.length > MAX_AUTHORIZATION_LENGTH || token.startsWith(PAT_PREFIX)) return false;
  const segments = token.split('.');
  if (segments.length !== 3 || segments[1] === undefined) return false;
  const payload = decodeSegment(segments[1]);
  return typeof payload === 'object' && payload !== null && !('act' in payload);
}
