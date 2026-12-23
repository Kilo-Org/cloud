import 'server-only';
import { captureMessage } from '@sentry/nextjs';
import { checkRateLimit } from '@vercel/firewall';
import type {
  AiGatewayFirewallRateLimitId,
  WebFirewallRateLimitId,
} from './firewall-rate-limit-manifest';

export type FirewallRateLimitId = WebFirewallRateLimitId | AiGatewayFirewallRateLimitId;

export type FirewallRateLimitHeaders = {
  host: string;
  'x-real-ip': string;
  'x-forwarded-for': string;
};

type HeaderInput = Headers | Record<string, string | string[] | undefined>;
type RequestInput = Pick<Request, 'headers' | 'url'>;

/** One report per rule id per interval: a broken limiter affects every request, and the throttle is shared per instance. */
const RATE_LIMIT_REPORT_INTERVAL_MS = 60_000;
const lastReportAt = new Map<string, number>();

export function reportFirewallRateLimitIssue(
  rateLimitId: FirewallRateLimitId,
  source: string,
  message: string
): void {
  const now = Date.now();
  if (now - (lastReportAt.get(rateLimitId) ?? 0) >= RATE_LIMIT_REPORT_INTERVAL_MS) {
    lastReportAt.set(rateLimitId, now);
    captureMessage(message, { level: 'error', tags: { source } });
  }
}

/** Routing-header allowlist for bare headers; credential headers never cross into the firewall SDK. */
export function firewallRateLimitHeadersFrom(
  headers: HeaderInput,
  fallbackHost = ''
): FirewallRateLimitHeaders {
  const get = (name: string): string => {
    if (headers instanceof Headers) return headers.get(name) ?? '';
    for (const [key, value] of Object.entries(headers)) {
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
 * Extracts only `host`, `x-real-ip`, and `x-forwarded-for` from a request.
 * Passing the full request would forward credentials such as `authorization`
 * or `cookie` to the firewall endpoint.
 */
export function firewallRateLimitHeaders(request: RequestInput): FirewallRateLimitHeaders {
  let host = '';
  try {
    host = new URL(request.url).host;
  } catch {
    host = typeof request.headers?.get === 'function' ? (request.headers.get('host') ?? '') : '';
  }
  return firewallRateLimitHeadersFrom(request.headers, host);
}

/** Runs a Firewall check with the routing-header allowlist enforced at this shared boundary. */
export async function runFirewallRateLimitCheck(
  rateLimitId: FirewallRateLimitId,
  {
    request,
    headers,
    ...rest
  }: { request?: RequestInput; headers?: HeaderInput; rateLimitKey?: string } = {}
): Promise<Awaited<ReturnType<typeof checkRateLimit>>> {
  const safeHeaders = request
    ? firewallRateLimitHeaders(request)
    : headers
      ? firewallRateLimitHeadersFrom(headers)
      : undefined;
  return checkRateLimit(rateLimitId, { ...rest, ...(safeHeaders ? { headers: safeHeaders } : {}) });
}

/** Clears the report throttle between tests that share this module instance. */
export const __test__ = {
  resetReportThrottle(): void {
    lastReportAt.clear();
  },
};
