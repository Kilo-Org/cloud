import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';
import { requestCountryCode } from '../custom-llm/country-deny-list';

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
 * Lifetime of a cached shared serialization, matching the 60-second origin
 * catalog config cache (`PUBLIC_CATALOG_CACHE_CONTROL` s-maxage).
 */
export const CATALOG_RESPONSE_CACHE_TTL_MS = 60_000;
/** Hard upper bound on cached shared serializations. */
export const CATALOG_RESPONSE_CACHE_MAX_ENTRIES = 64;
/** Maximum share of the cache reserved for entries reused more than once. */
const CATALOG_RESPONSE_CACHE_PROTECTED_MAX = 48;

interface SerializedCatalogBody {
  payload: string;
  contentLength: string;
  etag?: string;
  expiresAt: number;
  revisionKey?: string;
  bodyId?: number;
}

interface CatalogCacheKey {
  key: string;
  revisionKey?: string;
  bodyId?: number;
}

const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;

function objectIdOf(object: object): number {
  let id = objectIds.get(object);
  if (id === undefined) {
    id = nextObjectId++;
    objectIds.set(object, id);
  }
  return id;
}

/**
 * Builds a stable cache revision token from snapshot objects and primitives.
 * Objects are identified by reference so callers can include cached snapshots
 * without serializing or hashing them.
 */
export function catalogRevisionKey(...parts: readonly unknown[]): string {
  let key = '';
  for (let index = 0; index < parts.length; index++) {
    if (index > 0) key += '\u0000';
    const part = parts[index];
    if (typeof part === 'object' && part !== null) {
      key += `o:${objectIdOf(part)}`;
    } else if (typeof part === 'string') {
      key += `s:${part.length}:${part}`;
    } else {
      key += `v:${typeof part}:${String(part)}`;
    }
  }
  return key;
}

// Segmented LRU: first-seen bodies enter probation so one-shot bodies cannot
// evict actively reused snapshots, which are promoted to protected.
const probationCache = new Map<string, SerializedCatalogBody>();
const protectedCache = new Map<string, SerializedCatalogBody>();

function revisionKeyReferencesObject(revisionKey: string, objectId: number): boolean {
  const target = `o:${objectId}`;
  let index = 0;
  while (index < revisionKey.length) {
    if (revisionKey.startsWith('s:', index)) {
      const colon = revisionKey.indexOf(':', index + 2);
      if (colon === -1) return false;
      const length = Number(revisionKey.slice(index + 2, colon));
      if (!Number.isSafeInteger(length) || length < 0) return false;
      index = colon + 1 + length;
    } else {
      const end = revisionKey.indexOf('\u0000', index);
      const segment = revisionKey.slice(index, end === -1 ? revisionKey.length : end);
      if (segment === target) return true;
      index = end === -1 ? revisionKey.length : end;
    }
    if (index < revisionKey.length) {
      if (revisionKey[index] !== '\u0000') return false;
      index++;
    }
  }
  return false;
}

function pruneExpiredResponseCache(now: number): void {
  for (const [key, entry] of probationCache) {
    if (entry.expiresAt <= now) probationCache.delete(key);
  }
  for (const [key, entry] of protectedCache) {
    if (entry.expiresAt <= now) protectedCache.delete(key);
  }
}

function trimResponseCache(): void {
  while (probationCache.size + protectedCache.size > CATALOG_RESPONSE_CACHE_MAX_ENTRIES) {
    const source = probationCache.size > 0 ? probationCache : protectedCache;
    const oldest = source.keys().next();
    if (oldest.done) break;
    source.delete(oldest.value);
  }
}

function readResponseCache(key: string): SerializedCatalogBody | undefined {
  const now = Date.now();
  const protectedEntry = protectedCache.get(key);
  if (protectedEntry !== undefined) {
    if (protectedEntry.expiresAt <= now) {
      protectedCache.delete(key);
      return undefined;
    }
    protectedCache.delete(key);
    protectedCache.set(key, protectedEntry);
    return protectedEntry;
  }

  const probationEntry = probationCache.get(key);
  if (probationEntry === undefined) return undefined;
  if (probationEntry.expiresAt <= now) {
    probationCache.delete(key);
    return undefined;
  }
  probationCache.delete(key);
  if (protectedCache.size >= CATALOG_RESPONSE_CACHE_PROTECTED_MAX) {
    const oldest = protectedCache.keys().next();
    if (!oldest.done) {
      const demoted = protectedCache.get(oldest.value);
      protectedCache.delete(oldest.value);
      if (demoted !== undefined) probationCache.set(oldest.value, demoted);
    }
  }
  protectedCache.set(key, probationEntry);
  return probationEntry;
}

function writeResponseCache(key: string, entry: SerializedCatalogBody, now: number): void {
  probationCache.delete(key);
  protectedCache.delete(key);
  pruneExpiredResponseCache(now);
  probationCache.set(key, entry);
  trimResponseCache();
}

/**
 * Drops cached shared serializations. Pass a revision key or body object to
 * evict one entry, or omit the target to clear the whole cache.
 */
export function invalidateCatalogResponseCache(target?: string | object): void {
  if (target === undefined) {
    probationCache.clear();
    protectedCache.clear();
    return;
  }
  const bodyId = typeof target === 'object' ? objectIds.get(target) : undefined;
  for (const cache of [probationCache, protectedCache]) {
    for (const [key, entry] of cache) {
      const matches =
        typeof target === 'string'
          ? entry.revisionKey === target
          : bodyId !== undefined &&
            (entry.bodyId === bodyId ||
              (entry.revisionKey !== undefined &&
                revisionKeyReferencesObject(entry.revisionKey, bodyId)));
      if (matches) cache.delete(key);
    }
  }
}

function requestCacheRoute(request: Request | undefined): string {
  if (request === undefined) return '';
  try {
    const url = new URL(request.url);
    return `${url.pathname}${url.search}`;
  } catch {
    return request.url;
  }
}

function cacheKeySegment(value: string): string {
  return `${value.length}:${value}`;
}

function sharedCacheKey(
  cacheScope: CatalogCacheScope,
  status: number,
  body: unknown,
  request: Request | undefined,
  revisionKey: string | undefined,
  cacheRoute: string | undefined
): CatalogCacheKey | undefined {
  if (status !== 200) return undefined;
  if (cacheScope !== 'shared' && cacheScope !== 'sharedByCountry') return undefined;

  const route = cacheRoute ?? requestCacheRoute(request);
  const country =
    cacheScope === 'sharedByCountry' ? (requestCountryCode(request?.headers) ?? '') : '';
  const namespace = `${cacheKeySegment(cacheScope)}\u0000${cacheKeySegment(country)}\u0000${cacheKeySegment(route)}`;

  if (revisionKey !== undefined) {
    return { key: `${namespace}\u0000revision:${cacheKeySegment(revisionKey)}`, revisionKey };
  }
  if (typeof body === 'object' && body !== null) {
    const bodyId = objectIdOf(body);
    return { key: `${namespace}\u0000body:${bodyId}`, bodyId };
  }
  return undefined;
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
    /** Stable route identifier; defaults to the request path when omitted. */
    cacheRoute?: string;
    /** Identifies the catalog revision when `body` is rebuilt per request. */
    revisionKey?: string;
  }
): NextResponse<T> {
  const { cacheScope, status = 200 } = options;
  const allowNotModified =
    options.allowNotModified ?? (cacheScope !== 'perCaller' && status === 200);
  const needsEtag = cacheScope !== 'perCaller' || allowNotModified;

  const cacheKey = sharedCacheKey(
    cacheScope,
    status,
    body,
    request,
    options.revisionKey,
    options.cacheRoute
  );
  const cached = cacheKey === undefined ? undefined : readResponseCache(cacheKey.key);
  let payload: string;
  let contentLength: string;
  let etag: string | undefined;
  if (cached !== undefined) {
    payload = cached.payload;
    contentLength = cached.contentLength;
    etag = cached.etag;
  } else {
    payload = JSON.stringify(body);
    contentLength = String(Buffer.byteLength(payload));
    if (needsEtag) {
      etag = catalogEtag(payload);
      if (cacheKey !== undefined) {
        const now = Date.now();
        writeResponseCache(
          cacheKey.key,
          {
            payload,
            contentLength,
            etag,
            expiresAt: now + CATALOG_RESPONSE_CACHE_TTL_MS,
            revisionKey: cacheKey.revisionKey,
            bodyId: cacheKey.bodyId,
          },
          now
        );
      }
    }
  }

  const headers = new Headers(CATALOG_CACHE_HEADERS[cacheScope]);
  if (options.headers) {
    for (const [name, value] of Object.entries(options.headers)) {
      headers.set(name, value);
    }
  }
  headers.set('Content-Length', contentLength);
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

/**
 * The signed-in unpersonalized baseline catalog: its bodies are identical for
 * callers proven to have no caller-specific edits, but they must never share
 * the public cache namespace and must never carry a shared validator. This
 * reuses the bounded serialization cache under its own private-base namespace,
 * caches only the immutable serialized payload and length (no ETag), and
 * returns fresh private, no-store headers with no Vary or ETag on every hit.
 */
export function privateBaselineCatalogJsonResponse<T>(
  request: Request | undefined,
  options: {
    revisionKey: string;
    buildBody: () => T;
  }
): NextResponse<T> {
  const country = requestCountryCode(request?.headers) ?? '';
  const key = `private-base\u0000${cacheKeySegment(country)}\u0000revision:${cacheKeySegment(options.revisionKey)}`;
  const cached = readResponseCache(key);
  let payload: string;
  let contentLength: string;
  if (cached !== undefined) {
    payload = cached.payload;
    contentLength = cached.contentLength;
  } else {
    payload = JSON.stringify(options.buildBody());
    contentLength = String(Buffer.byteLength(payload));
    const now = Date.now();
    writeResponseCache(
      key,
      {
        payload,
        contentLength,
        expiresAt: now + CATALOG_RESPONSE_CACHE_TTL_MS,
        revisionKey: options.revisionKey,
      },
      now
    );
  }

  const headers = new Headers(CATALOG_CACHE_HEADERS.perCaller);
  headers.set('Content-Length', contentLength);
  headers.set('Content-Type', 'application/json');
  if (request?.method === 'HEAD') {
    return new NextResponse<T>(null, { status: 200, headers });
  }
  return new NextResponse<T>(payload, { status: 200, headers });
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
