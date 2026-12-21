import { decodeBase64UrlJsonSegment, PAT_PREFIX } from '@kilocode/verify';

/**
 * The `scope` an unverified UTS token names, or null. Only selects which route scope to verify;
 * every claim is re-checked against the signature afterwards.
 */
export function utsTokenScope(token: string): string | null {
  const segments = token.split('.');
  if (segments.length !== 3 || segments[1] === undefined) return null;
  const payload = decodeBase64UrlJsonSegment(segments[1]);
  if (typeof payload !== 'object' || payload === null || !('scope' in payload)) return null;
  return typeof payload.scope === 'string' ? payload.scope : null;
}

/** Unverified shape selects a verifier; it never authenticates a bearer. */
export function isUtsBearer(token: string): boolean {
  if (token.startsWith(PAT_PREFIX)) return true;
  const separator = token.indexOf('.');
  if (separator < 1 || separator > 2048) return false;
  const header = decodeBase64UrlJsonSegment(token.slice(0, separator));
  return (
    typeof header === 'object' &&
    header !== null &&
    (('alg' in header && header.alg === 'EdDSA') || ('typ' in header && header.typ === 'at+jwt'))
  );
}
