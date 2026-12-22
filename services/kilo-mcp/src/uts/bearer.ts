import {
  classifyBearerFamily,
  decodeBase64UrlJsonSegment,
  isUtsProtectedHeader,
  MAX_AUTHORIZATION_LENGTH,
  MAX_ENCODED_HEADER_LENGTH,
} from '@kilocode/verify';

/**
 * The `scope` an unverified UTS token names, or null. Only selects which route scope to verify;
 * every claim is re-checked against the signature afterwards.
 */
export function utsTokenScope(token: string): string | null {
  if (token.length > MAX_AUTHORIZATION_LENGTH) return null;
  const segments = token.split('.');
  if (segments.length !== 3) return null;
  const headerSegment = segments[0];
  const payloadSegment = segments[1];
  if (
    headerSegment === undefined ||
    payloadSegment === undefined ||
    headerSegment.length > MAX_ENCODED_HEADER_LENGTH ||
    !isUtsProtectedHeader(decodeBase64UrlJsonSegment(headerSegment))
  ) {
    return null;
  }
  const payload = decodeBase64UrlJsonSegment(payloadSegment);
  if (typeof payload !== 'object' || payload === null || !('scope' in payload)) return null;
  return typeof payload.scope === 'string' ? payload.scope : null;
}

/** Unverified shape selects a verifier; it never authenticates a bearer. */
export function isUtsBearer(token: string): boolean {
  return classifyBearerFamily(token) === 'uts';
}
