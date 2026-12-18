/**
 * The paths the proxy runs on, as a runtime value for tests. Next's static
 * config extractor rejects both a spread and an imported identifier in
 * `proxy.ts`, so `config.matcher` repeats these entries as a literal array
 * there; `proxy-matcher.test.ts` pins the two together.
 *
 * Every API and admin path is included except the AI Gateway `beforeFiles`
 * rewrites (see `ai-gateway-rewrites.mjs`) and the machine-to-machine routes
 * below: Next runs `proxy.ts` before rewrites, and those non-browser
 * JSON/SSE routes use none of the proxy's request stamps, editor cookies,
 * admin edge guards, or HTML CSP headers, so invoking the Node.js proxy for
 * them only adds hot-path latency. Static security headers from
 * `next.config.mjs` still apply.
 *
 * A tRPC batch can still end in an image extension
 * (`/api/trpc/foo,admin.users.list.png`), an admin page or route can be named
 * with one (`/admin/users/x.png`), and the asset exclusion must never let
 * either through without the proxy. Exclusions use strict path boundaries
 * (`(?:/|$)`, `/?$`) so prefix-adjacent routes (`/api/gateway-other`,
 * `/api/organizations/:id/user-tokens`, `/api/uploads`) still run the proxy.
 */
export const PROXY_MATCHER = [
  '/api/((?!avatars(?:/[^%]*)?$|gateway(?:/[^%]*)?$|openrouter(?:/[^%]*)?$|fim/completions/?$|organizations/[^/%]+/models(?:/validate)?/?$|internal(?:/[^%]*)?$|cron(?:/[^%]*)?$|webhooks(?:/[^%]*)?$|stripe/webhook/?$|up/?$|chat/webhooks(?:/[^%]*)?$|discord/gateway/?$|kilo-pass/(?:apple|play)/notifications/?$|auth/apple-notifications/?$|code-reviews/up/?$|models/(?:up|live)/?$|cloud-agent/dispatch-health/?$).*)',
  '/admin/:path*',
  // A path carrying a `%` never takes the static-asset exclusion: an encoded
  // spelling of an admin path named with an image extension must still run
  // the proxy (and its admin edge guard) instead of skipping it as an asset.
  // The AI Gateway / M2M / S2S exclusions are repeated here so the catch-all
  // cannot re-include a path the `/api` entry above excludes.
  '/((?!_next/(?:static|image)(?:/[^%]*)?$|favicon.ico|[^%]*\\.(?:svg|png|jpg|jpeg|gif|webp)$|api/avatars(?:/[^%]*)?$|api/gateway(?:/[^%]*)?$|api/openrouter(?:/[^%]*)?$|api/fim/completions/?$|api/organizations/[^/%]+/models(?:/validate)?/?$|api/internal(?:/[^%]*)?$|api/cron(?:/[^%]*)?$|api/webhooks(?:/[^%]*)?$|api/stripe/webhook/?$|api/up/?$|api/chat/webhooks(?:/[^%]*)?$|api/discord/gateway/?$|api/kilo-pass/(?:apple|play)/notifications/?$|api/auth/apple-notifications/?$|api/code-reviews/up/?$|api/models/(?:up|live)/?$|api/cloud-agent/dispatch-health/?$|discord/webhook/?$).*)',
] as const;

const ASSET_SUFFIX = /\.(?:svg|png|jpg|jpeg|gif|webp)$/;
const NEXT_ASSET_PATH = /^\/_next\/(?:static|image)(?:\/[^%]*)?$/;

const API_PREFIX_EXCLUSIONS = [
  '/api/avatars',
  '/api/gateway',
  '/api/openrouter',
  '/api/internal',
  '/api/cron',
  '/api/webhooks',
  '/api/chat/webhooks',
] as const;

const API_EXACT_EXCLUSIONS = new Set([
  '/api/fim/completions',
  '/api/stripe/webhook',
  '/api/up',
  '/api/discord/gateway',
  '/api/kilo-pass/apple/notifications',
  '/api/kilo-pass/play/notifications',
  '/api/auth/apple-notifications',
  '/api/code-reviews/up',
  '/api/models/up',
  '/api/models/live',
  '/api/cloud-agent/dispatch-health',
  '/discord/webhook',
]);

const ORGANIZATIONS_MODELS = /^\/api\/organizations\/[^/%]+\/models(?:\/validate)?\/?$/;

/** Whether `pathname` is an AI Gateway rewrite or M2M/S2S route the proxy skips. */
function isProxyExcludedApiPath(pathname: string): boolean {
  // A percent-encoded path must never take an exclusion: the encoded spelling
  // could otherwise reach a guarded admin route without running the proxy.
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

/** Whether the proxy matcher above runs for a request path. */
export function proxyMatcherMatches(pathname: string): boolean {
  const queryIndex = pathname.indexOf('?');
  const cleanPath = queryIndex === -1 ? pathname : pathname.slice(0, queryIndex);
  if (isProxyExcludedApiPath(cleanPath)) return false;
  if (cleanPath === '/api' || cleanPath.startsWith('/api/')) return true;
  if (cleanPath === '/admin' || cleanPath.startsWith('/admin/')) return true;
  if (NEXT_ASSET_PATH.test(cleanPath)) return false;
  return cleanPath !== '/favicon.ico' && (cleanPath.includes('%') || !ASSET_SUFFIX.test(cleanPath));
}
