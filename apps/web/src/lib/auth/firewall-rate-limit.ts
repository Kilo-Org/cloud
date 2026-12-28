import 'server-only';
import { NextResponse } from 'next/server';
import type { WebFirewallRateLimitId } from '@kilocode/web-shared/lib/firewall-rate-limit-manifest';
import {
  __test__,
  checkFirewallRateLimit as checkSharedFirewallRateLimit,
  firewallRateLimitHeaders,
  firewallRateLimitHeadersFrom,
  reportFirewallRateLimitIssue as reportSharedFirewallRateLimitIssue,
  type FirewallRateLimitResult,
} from '@kilocode/web-shared/lib/firewall-rate-limit';
import { AUTH_REFUSAL_CODES } from './refusal-codes';

export { __test__, firewallRateLimitHeaders, firewallRateLimitHeadersFrom };
export type { FirewallRateLimitResult };

/**
 * Emits one error-level Sentry message per rule id per interval through the
 * shared firewall throttle, so the whole app keeps a single reporting cadence.
 */
export function reportFirewallRateLimitIssue(
  rateLimitId: WebFirewallRateLimitId,
  source: string,
  message: string
): void {
  reportSharedFirewallRateLimitIssue(rateLimitId, source, message);
}

type CheckOptions = {
  /** Sentry `source` tag identifying the calling branch. */
  source: string;
  /** The request whose headers the firewall evaluates. */
  request?: Request;
  /** Alternative to `request` for callers outside a request scope. */
  headers?: Headers | Record<string, string> | Record<string, string | string[]>;
  /** The key the firewall rule counts against. */
  rateLimitKey?: string;
  /** Replaces the report text for a blocked answer when the caller refuses on it. */
  blockedMessage?: string;
  /** Catches SDK or network throws, reports to Sentry, and returns `'unavailable'`. */
  unavailableOnThrow?: boolean;
  /** Returns `'unavailable'` on `error === 'blocked'` even when `rateLimited` is true. */
  unavailableOnBlocked?: boolean;
};

/**
 * Runs one Vercel Firewall rate-limit check through the shared firewall
 * module, which owns the routing-header allowlist and report throttling.
 */
export async function checkFirewallRateLimit(
  rateLimitId: WebFirewallRateLimitId,
  options: CheckOptions
): Promise<FirewallRateLimitResult> {
  return checkSharedFirewallRateLimit(rateLimitId, options);
}

/**
 * Routes that guard a branch call this so the status codes and `{ error }` bodies
 * are written once.
 *
 * `retryAfterSeconds` adds `Retry-After` to a 429. The limiter reports no
 * reset time, so a caller that sends it passes its rule's window.
 */
export function firewallRateLimitRefusal(
  limit: FirewallRateLimitResult,
  { retryAfterSeconds }: { retryAfterSeconds?: number } = {}
): NextResponse | null {
  if (limit === 'limited') {
    return NextResponse.json(
      { error: AUTH_REFUSAL_CODES.rateLimited },
      {
        status: 429,
        ...(retryAfterSeconds === undefined
          ? {}
          : { headers: { 'Retry-After': String(retryAfterSeconds) } }),
      }
    );
  }
  if (limit === 'unavailable') {
    return NextResponse.json({ error: AUTH_REFUSAL_CODES.rateLimitUnavailable }, { status: 503 });
  }
  return null;
}
