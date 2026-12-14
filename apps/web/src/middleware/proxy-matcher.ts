/**
 * The paths the proxy runs on, as a runtime value for tests. Next's static
 * config extractor rejects both a spread and an imported identifier in
 * `proxy.ts`, so `config.matcher` repeats these entries as a literal array
 * there; `proxy-matcher.test.ts` pins the two together.
 *
 * Every API and admin path is included unconditionally: a tRPC batch can end in
 * an image extension (`/api/trpc/foo,admin.users.list`), an admin page or route
 * can be named with one (`/admin/users/x.png`), and the asset exclusion must
 * never let either through without the proxy's request stamps, admin edge
 * guard and security headers. Static assets keep the exclusion so the proxy
 * does not run for them.
 */
export const PROXY_MATCHER = [
  '/api/:path*',
  '/admin/:path*',
  // A path carrying a `%` never takes the static-asset exclusion: an encoded
  // spelling of an admin path named with an image extension must still run
  // the proxy (and its admin edge guard) instead of skipping it as an asset.
  '/((?!_next/static|_next/image|favicon.ico|[^%]*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
] as const;

const ASSET_SUFFIX = /\.(?:svg|png|jpg|jpeg|gif|webp)$/;

/** Whether the proxy matcher above runs for a request path. */
export function proxyMatcherMatches(pathname: string): boolean {
  if (pathname === '/api' || pathname.startsWith('/api/')) return true;
  if (pathname === '/admin' || pathname.startsWith('/admin/')) return true;
  if (pathname.startsWith('/_next/static') || pathname.startsWith('/_next/image')) return false;
  return pathname !== '/favicon.ico' && (pathname.includes('%') || !ASSET_SUFFIX.test(pathname));
}
