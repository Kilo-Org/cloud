import 'server-only';
import { NextResponse } from 'next/server';
import type { WebFirewallRateLimitId } from '@kilocode/web-shared/lib/firewall-rate-limit-manifest';
import {
  reportFirewallRateLimitIssue,
  runFirewallRateLimitCheck,
} from '@kilocode/web-shared/lib/firewall-rate-limit';

export {
  __test__,
  firewallRateLimitHeaders,
  firewallRateLimitHeadersFrom,
  reportFirewallRateLimitIssue,
} from '@kilocode/web-shared/lib/firewall-rate-limit';

/**
 * The result of a firewall rate-limit check. `unavailable` means the limiter
 * itself could not be consulted, so the caller returns a refusal instead of
 * proceeding.
 */
export type FirewallRateLimitResult = 'allowed' | 'limited' | 'unavailable';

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
 * Runs one Vercel Firewall rate-limit check and reports a limiter that cannot
 * answer. The rule lives in the project's firewall configuration;
 * `checkRateLimit` resolves an unknown id to "not rate limited", so the Sentry
 * report below is the signal that a rule needs to be created.
 *
 * Callers map `unavailable` to a refusal so that a branch only runs when the
 * limiter has confirmed it may proceed. `blockedMessage` serves callers whose
 * refusal policy differs from the default report text.
 */
export async function checkFirewallRateLimit(
  rateLimitId: WebFirewallRateLimitId,
  {
    source,
    blockedMessage,
    unavailableOnThrow = false,
    unavailableOnBlocked = false,
    request,
    headers,
    ...options
  }: CheckOptions
): Promise<FirewallRateLimitResult> {
  // The allowlist is enforced here, at the one boundary every caller crosses:
  // a full `Request` or header collection handed in by a caller can never
  // forward credential-bearing headers to the firewall endpoint.
  let result: Awaited<ReturnType<typeof runFirewallRateLimitCheck>>;
  try {
    result = await runFirewallRateLimitCheck(rateLimitId, {
      ...options,
      ...(request ? { request } : headers ? { headers } : {}),
    });
  } catch (error) {
    if (!unavailableOnThrow) {
      throw error;
    }
    reportFirewallRateLimitIssue(
      rateLimitId,
      source,
      `Firewall rate limit '${rateLimitId}' request failed`
    );
    return 'unavailable';
  }

  const { rateLimited, error } = result;

  if (error === 'not-found') {
    reportFirewallRateLimitIssue(
      rateLimitId,
      source,
      `Firewall rate limit '${rateLimitId}' is not configured`
    );
  } else if (error === 'blocked') {
    reportFirewallRateLimitIssue(
      rateLimitId,
      source,
      blockedMessage ?? `Firewall rate limit '${rateLimitId}' could not be evaluated`
    );
    if (unavailableOnBlocked) {
      return 'unavailable';
    }
  }

  if (rateLimited) {
    return 'limited';
  }
  return error ? 'unavailable' : 'allowed';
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
      { error: 'RATE_LIMITED' },
      {
        status: 429,
        ...(retryAfterSeconds === undefined
          ? {}
          : { headers: { 'Retry-After': String(retryAfterSeconds) } }),
      }
    );
  }
  if (limit === 'unavailable') {
    return NextResponse.json({ error: 'RATE_LIMIT_UNAVAILABLE' }, { status: 503 });
  }
  return null;
}
