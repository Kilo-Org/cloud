import 'server-only';
import { callerAddressFromHeaders } from './caller-address';
import { checkFirewallRateLimit } from './firewall-rate-limit';

const UTS_BROWSER_START_RATE_LIMIT_ID = 'uts-browser-start';

/**
 * Per-IP Vercel Firewall rate limit for UTS browser sign-in starts and
 * unbound binding mints. Refuses only on `limited`; fails open on
 * `unavailable` so sign-in does not outage if the live rule is absent.
 */
export async function isUtsBrowserStartRateLimited(request: Request): Promise<boolean> {
  const address = callerAddressFromHeaders(request.headers);
  const limit = await checkFirewallRateLimit(UTS_BROWSER_START_RATE_LIMIT_ID, {
    source: 'uts_browser_start',
    request,
    rateLimitKey: `${UTS_BROWSER_START_RATE_LIMIT_ID}:${address}`,
    unavailableOnThrow: true,
  });
  return limit === 'limited';
}
