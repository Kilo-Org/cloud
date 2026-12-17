/**
 * The paths the proxy runs on, as a runtime value for tests. Next's static
 * config extractor rejects both a spread and an imported identifier in
 * `proxy.ts`, so `config.matcher` repeats these entries as a literal array
 * there; `proxy-matcher.test.ts` pins the two together.
 *
 * Every API and admin path is included except the AI Gateway `beforeFiles`
 * rewrites (see `ai-gateway-rewrites.mjs`), the machine-to-machine routes
 * below, and the PostHog analytics ingest rewrites (`/ingest` in
 * `next.config.mjs`): Next runs `proxy.ts` before rewrites, and those
 * non-browser JSON/SSE routes use none of the proxy's request stamps,
 * editor cookies, admin edge guards, or HTML CSP headers, so invoking the
 * Node.js proxy for them only adds hot-path latency. Static security
 * headers from `next.config.mjs` still apply.
 *
 * No exclusion takes a path containing a percent-encoding (`%`): prefix
 * exclusions (including `_next/static` and `_next/image`) require
 * `(?:/[^%]*)?$` and the organizations segment uses `[^/%]+`, so an encoded
 * spelling under an excluded prefix still runs the proxy and
 * `withAdminEdgePathGuard`, matching the static-asset invariant.
 *
 * A tRPC batch can still end in an image extension
 * (`/api/trpc/foo,admin.users.list.png`), an admin page or route can be named
 * with one (`/admin/users/x.png`), and the asset exclusion must never let
 * either through without the proxy. Exclusions use strict path boundaries
 * (`(?:/[^%]*)?$`, `/?$`, `$`) so prefix-adjacent routes (`/api/gateway-other`,
 * `/api/organizations/:id/user-tokens`, `/api/uploads`) still run the proxy.
 */
export const PROXY_MATCHER = [
  '/api/((?!gateway(?:/[^%]*)?$|openrouter(?:/[^%]*)?$|fim/completions/?$|organizations/[^/%]+/models(?:/validate)?/?$|internal(?:/[^%]*)?$|cron(?:/[^%]*)?$|webhooks(?:/[^%]*)?$|stripe/webhook/?$|up/?$).*)',
  '/admin/:path*',
  // A path carrying a `%` never takes the static-asset exclusion: an encoded
  // spelling of an admin path named with an image extension must still run
  // the proxy (and its admin edge guard) instead of skipping it as an asset.
  // The AI Gateway / M2M / ingest exclusions are repeated here so the
  // catch-all cannot re-include a path the `/api` entry above correctly
  // excludes.
  '/((?!_next/static(?:/[^%]*)?$|_next/image(?:/[^%]*)?$|favicon\\.ico$|[^%]*\\.(?:svg|png|jpg|jpeg|gif|webp)$|ingest(?:/[^%]*)?$|api/gateway(?:/[^%]*)?$|api/openrouter(?:/[^%]*)?$|api/fim/completions/?$|api/organizations/[^/%]+/models(?:/validate)?/?$|api/internal(?:/[^%]*)?$|api/cron(?:/[^%]*)?$|api/webhooks(?:/[^%]*)?$|api/stripe/webhook/?$|api/up/?$).*)',
] as const;

const ASSET_SUFFIX = /\.(?:svg|png|jpg|jpeg|gif|webp)$/;

const API_PREFIX_EXCLUSIONS = [
  '/api/gateway',
  '/api/openrouter',
  '/api/internal',
  '/api/cron',
  '/api/webhooks',
] as const;

const API_EXACT_EXCLUSIONS = new Set(['/api/fim/completions', '/api/stripe/webhook', '/api/up']);

const ORGANIZATIONS_MODELS = /^\/api\/organizations\/[^/%]+\/models(?:\/validate)?\/?$/;

/** Whether `pathname` is an AI Gateway rewrite or M2M route the proxy skips. */
function isProxyExcludedApiPath(pathname: string): boolean {
  if (pathname.includes('%')) return false;
  if (
    API_PREFIX_EXCLUSIONS.some(prefix => pathname === prefix || pathname.startsWith(`${prefix}/`))
  ) {
    return true;
  }
  if (API_EXACT_EXCLUSIONS.has(pathname) || API_EXACT_EXCLUSIONS.has(pathname.replace(/\/$/, ''))) {
    return true;
  }
  return ORGANIZATIONS_MODELS.test(pathname);
}

 const STATIC_PREFIX_EXCLUSION = /^\/(?:_next\/static|_next\/image)(?:\/[^%]*)?$/;

/** Whether the proxy matcher above runs for a request path. */
export function proxyMatcherMatches(rawPathname: string): boolean {
  const pathname = rawPathname.split('?')[0];
  if (isProxyExcludedApiPath(pathname)) return false;
  if (pathname === '/api' || pathname.startsWith('/api/')) return true;
  if (pathname === '/admin' || pathname.startsWith('/admin/')) return true;
  if (pathname === '/favicon.ico') return false;
  if (STATIC_PREFIX_EXCLUSION.test(pathname)) return false;
  if ((pathname === '/ingest' || pathname.startsWith('/ingest/')) && !pathname.includes('%')) {
    return false;
  }
  return pathname.includes('%') || !ASSET_SUFFIX.test(pathname);
}
