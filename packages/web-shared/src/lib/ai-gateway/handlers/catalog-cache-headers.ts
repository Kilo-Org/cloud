import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';

/**
 * Cache directives for the public model catalog routes.
 *
 * Unauthenticated bodies are shared across callers, so they are cached at the
 * Edge with a short TTL matching the 60-second origin config cache, revalidated
 * with an ETag, and vary on the request dimensions the body depends on.
 * Per-caller bodies stay out of shared caches entirely.
 */
export const PUBLIC_CATALOG_CACHE_CONTROL =
  'public, max-age=0, s-maxage=60, stale-while-revalidate=60';

export const CATALOG_CACHE_HEADERS = {
  /** A body derived for the calling user or organization. */
  perCaller: { 'Cache-Control': 'private, no-store' },
  /** A body that does not vary between callers, accounts or request countries. */
  shared: {
    'Cache-Control': PUBLIC_CATALOG_CACHE_CONTROL,
    Vary: 'Authorization',
  },
  /**
   * A body that is the same for every caller in one request country, and is
   * built from the request country before it is stored.
   */
  sharedByCountry: {
    'Cache-Control': PUBLIC_CATALOG_CACHE_CONTROL,
    Vary: 'Authorization, x-vercel-ip-country',
  },
} as const;

export type CatalogCacheScope = keyof typeof CATALOG_CACHE_HEADERS;

/**
 * True when the request carries a credential other than the literal anonymous
 * bearer that `resolveGatewayBearer` treats as unauthenticated.
 */
export function hasNonAnonymousAuthorization(headers: Headers): boolean {
  const authorization = headers.get('authorization');
  if (authorization === null) return false;
  const trimmed = authorization.trim();
  if (trimmed === '') return false;
  if (trimmed.length === 16 && trimmed.slice(7) === 'anonymous') {
    const scheme = trimmed.slice(0, 7).toLowerCase();
    if (scheme === 'bearer ') return false;
  }
  return true;
}

export function catalogEtag(body: string): string {
  return `"${createHash('sha256').update(body).digest('hex')}"`;
}

/**
 * RFC 9110 weak validator comparison for `If-None-Match`: comma-separated tag
 * lists, weak tags (`W/"..."`), and `*` all match their strong equivalent.
 */
export function ifNoneMatchMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (ifNoneMatch === null) return false;
  const stripWeak = (tag: string) => (tag.startsWith('W/') ? tag.slice(2) : tag);
  const target = stripWeak(etag.trim());
  return ifNoneMatch.split(',').some(part => {
    const candidate = part.trim();
    if (candidate === '*') return true;
    return stripWeak(candidate) === target;
  });
}

export function catalogJsonResponse<T = unknown>(
  request: Request | undefined,
  body: T,
  options: {
    cacheScope: CatalogCacheScope;
    status?: number;
    headers?: Record<string, string>;
    allowNotModified?: boolean;
  }
): NextResponse<T> {
  const { cacheScope, status = 200 } = options;
  const payload = JSON.stringify(body);
  const headers = new Headers(CATALOG_CACHE_HEADERS[cacheScope]);
  if (options.headers) {
    for (const [name, value] of Object.entries(options.headers)) {
      headers.set(name, value);
    }
  }
  headers.set('Content-Length', String(Buffer.byteLength(payload)));

  const allowNotModified =
    options.allowNotModified ?? (cacheScope !== 'perCaller' && status === 200);
  const etag = cacheScope === 'perCaller' && !allowNotModified ? undefined : catalogEtag(payload);
  if (etag !== undefined) headers.set('ETag', etag);

  if (
    etag !== undefined &&
    allowNotModified &&
    ifNoneMatchMatches(request?.headers.get('if-none-match') ?? null, etag)
  ) {
    headers.delete('Content-Type');
    return new NextResponse<T>(null, { status: 304, headers });
  }
  headers.set('Content-Type', 'application/json');
  if (request?.method === 'HEAD') {
    return new NextResponse<T>(null, { status, headers });
  }
  return new NextResponse<T>(payload, { status, headers });
}

/** Returns a bodyless response for HEAD while preserving status and headers. */
export function withoutHeadBody<T extends NextResponse>(
  request: Request | undefined,
  response: T
): T {
  if (request?.method !== 'HEAD' || response.body === null) return response;
  return new NextResponse(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  }) as T;
}
