import 'server-only';
import { captureMessage } from '@sentry/nextjs';
import { checkRateLimit } from '@vercel/firewall';

/**
 * A limiter that cannot answer affects every request an instance serves, so
 * one report a minute raises the alarm just as well as one per request.
 * Reporting per request would flood Sentry at exactly the moment the limiter
 * is not working.
 *
 * The throttle is per instance and per rule id, so a fleet of N instances
 * reports up to N times a minute for each affected rule. That is the ceiling
 * worth paying for module-level timestamps.
 */
const RATE_LIMIT_REPORT_INTERVAL_MS = 60_000;
const lastReportAt = new Map<string, number>();

/**
 * Emits one error-level Sentry message per rule id per interval. Every caller
 * shares this throttle, so the whole app keeps a single reporting cadence.
 */
export function reportFirewallRateLimitIssue(
  rateLimitId: string,
  source: string,
  message: string
): void {
  const now = Date.now();
  if (now - (lastReportAt.get(rateLimitId) ?? 0) >= RATE_LIMIT_REPORT_INTERVAL_MS) {
    lastReportAt.set(rateLimitId, now);
    captureMessage(message, {
      level: 'error',
      tags: { source },
    });
  }
}

export type FirewallRoutingHeaders = {
  host: string;
  'x-real-ip': string;
  'x-forwarded-for': string;
};

/**
 * Extracts only the routing headers `@vercel/firewall` needs (`host`,
 * `x-real-ip`, `x-forwarded-for`). Passing a full `Request` copies every
 * header as `x-rr-*`, which would forward credentials such as `authorization`
 * or `cookie` to the firewall endpoint.
 */
export function firewallRateLimitHeaders(request: Pick<Request, 'headers' | 'url'>): {
  host: string;
  'x-real-ip': string;
  'x-forwarded-for': string;
} {
  // A missing, relative, or malformed URL (test doubles, nonstandard
  // callers) must not throw: fall back to the `host` header, then to ''.
  let host = '';
  try {
    host = new URL(request.url).host;
  } catch {
    host = typeof request.headers?.get === 'function' ? (request.headers.get('host') ?? '') : '';
  }
  return firewallRateLimitHeadersFrom(request.headers, host);
}

/**
 * The same routing-header allowlist for a caller that holds bare headers
 * instead of a `Request`. Credential-bearing headers never cross into the
 * firewall SDK through either entry point.
 */
export function firewallRateLimitHeadersFrom(
  headers: Headers | Record<string, string | string[] | undefined>,
  fallbackHost = ''
): {
  host: string;
  'x-real-ip': string;
  'x-forwarded-for': string;
} {
  // Next.js request-scope headers and other Headers-compatible wrappers are
  // not `instanceof Headers`, so match them by their accessor instead.
  const accessor = headers as { get?: (name: string) => string | null };
  const record = headers as Record<string, string | string[] | undefined>;
  const get = (name: string): string => {
    if (typeof accessor?.get === 'function') return accessor.get(name) ?? '';
    for (const [key, value] of Object.entries(record)) {
      if (key.toLowerCase() === name) {
        return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
      }
    }
    return '';
  };
  return {
    host: get('host') || fallbackHost,
    'x-real-ip': get('x-real-ip'),
    'x-forwarded-for': get('x-forwarded-for'),
  };
}

/**
 * The result of a firewall rate-limit check. `unavailable` means the limiter
 * itself could not be consulted, so the caller returns a refusal instead of
 * proceeding.
 */
export type FirewallRateLimitResult = 'allowed' | 'limited' | 'unavailable';

export type FirewallRateLimitCheckOptions = {
  /** Sentry `source` tag identifying the calling branch. */
  source: string;
  /** The request whose headers the firewall evaluates. */
  request?: Pick<Request, 'headers' | 'url'>;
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
  /** Throws when no host can be resolved instead of calling the firewall without one. */
  requireHost?: boolean;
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
  rateLimitId: string,
  {
    source,
    blockedMessage,
    unavailableOnThrow = false,
    unavailableOnBlocked = false,
    requireHost = false,
    request,
    headers,
    rateLimitKey,
  }: FirewallRateLimitCheckOptions
): Promise<FirewallRateLimitResult> {
  // The allowlist is enforced here, at the one boundary every caller crosses:
  // a full `Request` or header collection handed in by a caller can never
  // forward credential-bearing headers to the firewall endpoint.
  const safeHeaders = request
    ? firewallRateLimitHeaders(request)
    : headers
      ? firewallRateLimitHeadersFrom(headers)
      : undefined;

  if (requireHost && (!safeHeaders || !safeHeaders.host)) {
    throw new Error(`Cannot check the '${rateLimitId}' rate limit without a host header`);
  }

  let result: Awaited<ReturnType<typeof checkRateLimit>>;
  try {
    result = await checkRateLimit(rateLimitId, {
      ...(rateLimitKey !== undefined ? { rateLimitKey } : {}),
      ...(safeHeaders ? { headers: safeHeaders } : {}),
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

/** Clears the report throttle between tests that share this module instance. */
export const __test__ = {
  resetReportThrottle(): void {
    lastReportAt.clear();
  },
};
