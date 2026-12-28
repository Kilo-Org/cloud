import 'server-only';
import { bareIpLiteral } from '@kilocode/web-shared/lib/bouncer/inference';
import { firstForwardedHop } from '@kilocode/web-shared/lib/http/forwarded-hop';

/**
 * The single trusted client address for signup-bound flows: Turnstile
 * Siteverify/JWT binding, Bouncer signup admission, and stored `signup_ip`.
 *
 * The platform-observed `x-vercel-forwarded-for` hop wins on Vercel, whose edge
 * overwrites whatever the client sent. Any other production deployment has no
 * such edge, so every forwarding header is client-controlled there and none is
 * trusted. Only a local, non-production stack may fall back to
 * `x-forwarded-for`. The returned value is a normalized bare IPv4/IPv6 literal.
 */
export function getTrustedSignupClientIp(headers: Headers): string | undefined {
  const onVercel = Boolean(process.env.VERCEL || process.env.VERCEL_ENV);
  if (!onVercel && process.env.NODE_ENV === 'production') return undefined;
  const platformAddress = bareIpLiteral(
    firstForwardedHop(headers.get('x-vercel-forwarded-for')) ?? undefined
  );
  if (platformAddress) return platformAddress;
  if (onVercel) return undefined;
  return bareIpLiteral(firstForwardedHop(headers.get('x-forwarded-for')) ?? undefined);
}
