import { PAT_PREFIX } from '@kilocode/verify';

function jsonSegment(segment: string): unknown {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  try {
    const padded = segment.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(padded.padEnd(padded.length + ((4 - (padded.length % 4)) % 4), '='));
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return null;
  }
}

/**
 * The `scope` an unverified UTS token names, or null. Only selects which route scope to verify;
 * every claim is re-checked against the signature afterwards.
 */
export function utsTokenScope(token: string): string | null {
  const segments = token.split('.');
  if (segments.length !== 3 || segments[1] === undefined) return null;
  const payload = jsonSegment(segments[1]);
  if (typeof payload !== 'object' || payload === null || !('scope' in payload)) return null;
  return typeof payload.scope === 'string' ? payload.scope : null;
}

/** Unverified shape selects a verifier; it never authenticates a bearer. */
export function isUtsBearer(token: string): boolean {
  if (token.startsWith(PAT_PREFIX)) return true;
  const separator = token.indexOf('.');
  if (separator < 1 || separator > 2048) return false;
  const header = jsonSegment(token.slice(0, separator));
  return (
    typeof header === 'object' &&
    header !== null &&
    (('alg' in header && header.alg === 'EdDSA') || ('typ' in header && header.typ === 'at+jwt'))
  );
}
