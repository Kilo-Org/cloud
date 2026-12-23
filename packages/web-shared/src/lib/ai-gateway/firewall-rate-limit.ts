import 'server-only';
import type { AiGatewayFirewallRateLimitId } from '@kilocode/web-shared/lib/firewall-rate-limit-manifest';
import {
  firewallRateLimitHeadersFrom,
  reportFirewallRateLimitIssue,
  runFirewallRateLimitCheck,
} from '../firewall-rate-limit';

type FirewallRateLimitRule = {
  /** Rate limit ID of the `@vercel/firewall` rule in the project's firewall configuration. */
  id: AiGatewayFirewallRateLimitId;
  /** Bucket the request counts against. */
  key: string;
  /** Sentry `source` tag for the missing-rule report. */
  sentrySource: string;
};

/**
 * Counts the request against a Vercel Firewall rate limit rule.
 *
 * `checkRateLimit` reports an unknown rule id as "not rate limited", so the
 * Sentry report below is the only signal that the rule has gone missing.
 *
 * Only the host and address headers are passed on: `checkRateLimit` copies
 * every header it is given onto its own request, and inference requests carry
 * the caller's credentials.
 */
export async function isFirewallRateLimited(
  request: Pick<Request, 'headers' | 'url'>,
  rule: FirewallRateLimitRule
): Promise<boolean> {
  const host = request.headers.get('host') ?? new URL(request.url).host;
  if (!host) {
    throw new Error(`Cannot check the '${rule.id}' rate limit without a host header`);
  }

  const { rateLimited, error } = await runFirewallRateLimitCheck(rule.id, {
    headers: firewallRateLimitHeadersFrom(request.headers, host),
    rateLimitKey: `${rule.id}:${rule.key}`,
  });

  if (error === 'not-found') {
    reportFirewallRateLimitIssue(
      rule.id,
      rule.sentrySource,
      `Firewall rate limit '${rule.id}' is not configured`
    );
  }

  return rateLimited;
}
