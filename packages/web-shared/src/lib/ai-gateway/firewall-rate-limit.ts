import 'server-only';
import type { AiGatewayFirewallRateLimitId } from '@kilocode/web-shared/lib/firewall-rate-limit-manifest';
import { checkFirewallRateLimit } from '@kilocode/web-shared/lib/firewall-rate-limit';

type FirewallRateLimitRule = {
  /** Rate limit ID of the `@vercel/firewall` rule in the project's firewall configuration. */
  id: AiGatewayFirewallRateLimitId;
  /** Bucket the request counts against. */
  key: string;
  /** Sentry `source` tag for the firewall reports. */
  sentrySource: string;
};

/**
 * Counts the request against a Vercel Firewall rate limit rule.
 *
 * `checkRateLimit` reports an unknown rule id as "not rate limited", so the
 * shared Sentry report is the only signal that the rule has gone missing.
 */
export async function isFirewallRateLimited(
  request: Pick<Request, 'headers' | 'url'>,
  rule: FirewallRateLimitRule
): Promise<boolean> {
  const result = await checkFirewallRateLimit(rule.id, {
    source: rule.sentrySource,
    request,
    rateLimitKey: `${rule.id}:${rule.key}`,
    requireHost: true,
  });
  return result === 'limited';
}
