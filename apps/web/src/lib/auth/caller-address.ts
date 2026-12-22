import { isIP } from 'node:net';
import { firstForwardedHop } from '@kilocode/web-shared/lib/http/forwarded-hop';

/**
 * The caller address the platform labelled the request with: the first hop of
 * `x-vercel-forwarded-for`, which Vercel overwrites at the edge. Only a hop
 * that parses as an IP literal counts: a header value the platform did not
 * write can carry any string, and keying a rate limit on it would let the
 * caller rotate buckets at will. Null when that header carries no usable hop,
 * so a caller that must tell "no address" from a real one keeps that
 * distinction.
 */
export function callerAddressOrNull(headers: Headers): string | null {
  const hop = firstForwardedHop(headers.get('x-vercel-forwarded-for'));
  return hop !== null && isIP(hop) ? hop : null;
}

/**
 * The caller address a Vercel Firewall rule counts against: the platform
 * address above, then `'unknown'`, which keeps the rule key non-empty when
 * the header carries no usable hop.
 */
export function callerAddressFromHeaders(headers: Headers): string {
  return callerAddressOrNull(headers) ?? 'unknown';
}
