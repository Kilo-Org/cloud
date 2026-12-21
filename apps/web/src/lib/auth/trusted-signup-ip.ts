import 'server-only';
import { bareIpLiteral } from '@kilocode/web-shared/lib/bouncer/inference';
import { firstForwardedHop } from '@kilocode/web-shared/lib/http/forwarded-hop';

/**
 * The single trusted client address for signup-bound flows: Turnstile
 * Siteverify/JWT binding, Bouncer signup admission, and stored `signup_ip`.
 *
 * The platform-observed `x-vercel-forwarded-for` hop wins when present. On a
 * Vercel-labelled request or in production, the client-controlled
 * `x-forwarded-for` is never trusted; only a local, non-production stack may
 * fall back to it. The returned value is a normalized bare IPv4/IPv6 literal.
 */
export function getTrustedSignupClientIp(headers: Headers): string | undefined {
  const platformAddress = bareIpLiteral(
    firstForwardedHop(headers.get('x-vercel-forwarded-for')) ?? undefined
  );
  if (platformAddress) return platformAddress;
  if (process.env.VERCEL || process.env.VERCEL_ENV || process.env.NODE_ENV === 'production') {
    return undefined;
  }
  return bareIpLiteral(firstForwardedHop(headers.get('x-forwarded-for')) ?? undefined);
}
