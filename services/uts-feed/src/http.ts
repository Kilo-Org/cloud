import {
  FeedListHashesSchema,
  UTS_BOOTSTRAP_PATH,
  UTS_FEED_HEAD_AGE_HEADER,
  UTS_FEED_HEAD_PATH,
  UTS_FEED_LISTS_PATH,
  UTS_FEED_LIST_PATH_PREFIX,
  UTS_JWKS_MAX_AGE_SECONDS,
  UTS_JWKS_INCOMPLETE_SIGNERS_HEADER,
  UTS_JWKS_OLDEST_AGE_HEADER,
  UTS_JWKS_OLDEST_READ_AT_HEADER,
  UTS_JWKS_PATH,
  UTS_JWKS_STALE_IF_ERROR_SECONDS,
  UTS_SIGNER_KEYS_HOLD_MS,
  type UtsBootstrapWire,
} from '@kilocode/uts-contracts';
import { serveBootstrap } from './bootstrap';
import { readConfig, type Env, type FeedConfig } from './env';
import { admitFeedRequest } from './https-auth';
import { jsonError } from './responses';
import { KEY_SET_READ_GUARD_MS, serveKeySet } from './jwks';
import {
  FEED_LIST_CACHE_SECONDS,
  FEED_RETRY_AFTER_SECONDS,
  encodedListForHash,
  serveHead,
  serveList,
  serveLists,
  type FeedUnavailable,
} from './revocation';

/**
 * Headers for a key set whose newest keys were read from their signer objects `ageMs` ago and
 * whose oldest keys `oldestAgeMs` ago, both sent in whole seconds. `Age` (RFC 9111 section 5.1)
 * gives the 5-minute lifetime from the last fresh keys, so one failing signer does not expire the
 * set; the oldest age gives the verifier's 24-hour last-good limit (design 5.7, 7). A standard HTTP
 * cache reads only `Age` and `Cache-Control`: it serves the response fresh until `max-age` minus
 * `Age` after it arrived, and on error for `stale-if-error` more (RFC 5861). So both limits are cut
 * to end, from arrival, no later than the oldest keys' hold, counted down to whole seconds; no
 * cache can then keep a key past 24 hours after its last good read.
 */
function keySetHeaders(
  ageMs: number,
  oldestAgeMs: number,
  oldestReadAt: number,
  incompleteSigners: readonly number[]
): Record<string, string> {
  const age = Math.floor(ageMs / 1000);
  const holdLeft = Math.floor((UTS_SIGNER_KEYS_HOLD_MS - oldestAgeMs) / 1000);
  const maxAge = Math.min(UTS_JWKS_MAX_AGE_SECONDS, age + holdLeft);
  const staleIfError = Math.min(UTS_JWKS_STALE_IF_ERROR_SECONDS, holdLeft - (maxAge - age));
  return {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': `Age, Retry-After, ${UTS_JWKS_OLDEST_AGE_HEADER}, ${UTS_JWKS_OLDEST_READ_AT_HEADER}, ${UTS_JWKS_INCOMPLETE_SIGNERS_HEADER}`,
    'Cache-Control': `max-age=${maxAge}, stale-if-error=${staleIfError}`,
    Age: String(age),
    [UTS_JWKS_OLDEST_AGE_HEADER]: String(Math.floor(oldestAgeMs / 1000)),
    // Absolute and immutable in a cached response: a proxy's residence time must never make
    // the oldest keys look younger than their read, past their 24-hour removal tombstone.
    [UTS_JWKS_OLDEST_READ_AT_HEADER]: String(Math.floor(oldestReadAt / 1000)),
    ...(incompleteSigners.length === 0
      ? {}
      : {
          [UTS_JWKS_INCOMPLETE_SIGNERS_HEADER]: [...incompleteSigners]
            .sort((a, b) => a - b)
            .join(','),
        }),
  };
}

async function keySet(env: Env, ctx: ExecutionContext): Promise<Response> {
  const config = readConfig(env);
  const read = await serveKeySet(env.UTS_MINT, config, ctx, 'public');
  switch (read.status) {
    case 'ok':
      return new Response(read.body, {
        headers: keySetHeaders(
          read.ageMs,
          read.oldestAgeMs,
          read.oldestReadAt,
          read.incompleteSigners
        ),
      });
    case 'unavailable':
      // Reached only when the isolate holds no usable set; the next read may start this late.
      return jsonError('temporarily_unavailable', 503, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Expose-Headers': 'Retry-After',
        'Retry-After': String(KEY_SET_READ_GUARD_MS / 1000),
      });
    case 'misconfigured':
      return jsonError('server_error', 500, { 'Access-Control-Allow-Origin': '*' });
  }
}

/** The answer for a feed read that failed: 503 to retry after a backfill, 500 for a deploy error. */
function feedFailure(read: FeedUnavailable | { status: 'misconfigured' }): Response {
  return read.status === 'misconfigured'
    ? jsonError('server_error', 500)
    : jsonError('temporarily_unavailable', 503, {
        'Retry-After': String(read.retryAfterSeconds ?? FEED_RETRY_AFTER_SECONDS),
      });
}

/**
 * The revocation feed over HTTPS, for Vercel and Fly verifiers (design 5.6), in every environment
 * behind the caller check of `src/https-auth.ts`. The answers carry the feed's
 * names, so a shared cache keeps none (`private`); the caller's own cache may revalidate:
 *
 * - head: `no-cache` with a weak `ETag` of the head's time and list hash; an `If-None-Match` that
 *   matches answers 304 with no body. Two feed objects can sign the same time and list under
 *   different keys; either head says the same, so the tag is weak (RFC 9110 section 8.8.1).
 * - list: named by its hash, so it never changes: `max-age=600, immutable` and the hash as a
 *   strong `ETag`. The route reads the list before deciding a conditional answer, so a match on an
 *   absent list answers 404, never 304.
 * - lists: batched list read by comma-separated hashes, answered as NDJSON with one line per hash
 *   in request order (the list JSON, or `null` when every object holds no such list); when every
 *   hash resolves to a list, the same `max-age=600, immutable` because every requested hash names
 *   its immutable bytes; a batch with a `null` entry is not immutable and answers
 *   `private, no-cache`.
 * - bootstrap: `no-store`; it runs once per cold verifier.
 */
type FeedRoute =
  | { kind: 'head' }
  | { kind: 'list'; hash: string }
  | { kind: 'lists'; hashes: string[] }
  | { kind: 'bootstrap' };

function feedRoute(url: URL): FeedRoute | null {
  const { pathname } = url;
  if (pathname === UTS_FEED_HEAD_PATH) return { kind: 'head' };
  if (pathname === UTS_FEED_LISTS_PATH) {
    return { kind: 'lists', hashes: (url.searchParams.get('hashes') ?? '').split(',') };
  }
  if (pathname === UTS_BOOTSTRAP_PATH) return { kind: 'bootstrap' };
  if (pathname.startsWith(UTS_FEED_LIST_PATH_PREFIX)) {
    return { kind: 'list', hash: pathname.slice(UTS_FEED_LIST_PATH_PREFIX.length) };
  }
  return null;
}

const NO_STORE = { 'Cache-Control': 'no-store' };
const REVALIDATE_CACHE = { 'Cache-Control': 'private, no-cache' };
const LIST_CACHE = { 'Cache-Control': `private, max-age=${FEED_LIST_CACHE_SECONDS}, immutable` };
const HTTPS_FEED_RETRY_HEADERS = { 'Retry-After': '10' };
const UTF8_DECODER = new TextDecoder();

type HttpsFeedLimitContext = {
  route: 'head' | 'list' | 'bootstrap';
  workload: string;
};

/**
 * Applies the production HTTPS feed rate limiter for `key`, failing closed when the limiter is
 * missing or fails, and returns the rejection response or null when the request may proceed.
 */
async function enforceHttpsFeedLimit(
  env: Env,
  key: string,
  unavailableEvent: string,
  { route, workload }: HttpsFeedLimitContext
): Promise<Response | null> {
  const unavailable = (errorCategory: 'missing_limiter' | 'limiter_error', error: string) => {
    console.error(
      JSON.stringify({
        event: unavailableEvent,
        route,
        workload,
        status_code: 503,
        error_category: errorCategory,
        error,
      })
    );
    return jsonError('temporarily_unavailable', 503, HTTPS_FEED_RETRY_HEADERS);
  };
  const limiter = env.HTTPS_FEED_LIMITER;
  if (limiter === undefined) return unavailable('missing_limiter', 'Error');
  try {
    if (!(await limiter.limit({ key })).success) {
      return jsonError('rate_limited', 429, HTTPS_FEED_RETRY_HEADERS);
    }
  } catch (error) {
    return unavailable('limiter_error', error instanceof Error ? error.name : typeof error);
  }
  return null;
}

/**
 * Whether `If-None-Match` names `etag`, by the weak comparison RFC 9110 section 13.1.2 prescribes
 * for it: `W/` is ignored on both sides, and `*` matches any current representation.
 */
function noneMatch(request: Request, etag: string): boolean {
  const header = request.headers.get('If-None-Match');
  if (header === null) return false;
  const opaque = (tag: string) => tag.trim().replace(/^W\//, '');
  return header.split(',').some(tag => tag.trim() === '*' || opaque(tag) === opaque(etag));
}

/** Whole seconds since a head's `iat`; 0 for a head up to 5 seconds ahead of this clock. */
function headAge(issuedAt: number): string {
  return String(Math.max(0, Math.floor(Date.now() / 1000) - issuedAt));
}

async function revocationFeed(
  route: FeedRoute,
  request: Request,
  env: Env,
  config: FeedConfig,
  ctx: ExecutionContext,
  workload: string
): Promise<Response> {
  const https = {
    limiter: env.HTTPS_FEED_UPSTREAM_LIMITER,
    workload,
    route: route.kind === 'lists' ? 'list' : route.kind,
  };
  switch (route.kind) {
    case 'head': {
      const read = await serveHead(env.UTS_FEED_READS, config, ctx, https);
      if (read.status !== 'ok') return feedFailure(read);
      const etag = `W/"${read.issuedAt}-${read.listHash}"`;
      const headers = {
        ETag: etag,
        [UTS_FEED_HEAD_AGE_HEADER]: headAge(read.issuedAt),
        ...REVALIDATE_CACHE,
      };
      if (noneMatch(request, etag)) return new Response(null, { status: 304, headers });
      return new Response(read.head, {
        headers: { 'Content-Type': 'application/jwt', ...headers },
      });
    }
    case 'list': {
      const read = await serveList(env.UTS_FEED_READS, config, route.hash, ctx, https);
      if (read.status === 'not_found') return jsonError('not_found', 404);
      if (read.status !== 'ok') return feedFailure(read);
      const etag = `"${route.hash}"`;
      // The bytes hash to the requested name, so only an existing list may answer 304.
      if (noneMatch(request, etag)) {
        return new Response(null, { status: 304, headers: { ETag: etag, ...LIST_CACHE } });
      }
      return new Response(read.bytes, {
        headers: { 'Content-Type': 'application/json', ETag: etag, ...LIST_CACHE },
      });
    }
    case 'lists': {
      const hashes = FeedListHashesSchema.safeParse(route.hashes);
      if (!hashes.success) return jsonError('not_found', 404);
      const read = await serveLists(env.UTS_FEED_READS, config, hashes.data, ctx, https);
      if (read.status === 'too_large') return jsonError('payload_too_large', 413);
      if (read.status !== 'ok') return feedFailure(read);
      const body = read.lists
        .map(entry => (entry.status === 'ok' ? UTF8_DECODER.decode(entry.bytes) : 'null'))
        .join('\n');
      const cache = read.lists.every(entry => entry.status === 'ok')
        ? LIST_CACHE
        : REVALIDATE_CACHE;
      return new Response(body, {
        headers: { 'Content-Type': 'application/x-ndjson', ...cache },
      });
    }
    case 'bootstrap': {
      const read = await serveBootstrap(env, config, ctx, https, undefined, 'https');
      if (read.status !== 'ok') return feedFailure(read);
      const body: UtsBootstrapWire = {
        jwks: read.jwks,
        key_ages: read.keyAges,
        head: read.head,
        list: encodedListForHash(read.listHash, read.list),
      };
      // The body keeps exactly the shape every reader release accepts; the incomplete signers
      // travel only in the header, as on the key-set response.
      return Response.json(body, {
        headers: {
          ...NO_STORE,
          Age: String(read.keyAges.newest),
          [UTS_JWKS_OLDEST_AGE_HEADER]: String(read.keyAges.oldest),
          [UTS_FEED_HEAD_AGE_HEADER]: headAge(read.headIssuedAt),
          ...(read.incompleteSigners.length === 0
            ? {}
            : {
                [UTS_JWKS_INCOMPLETE_SIGNERS_HEADER]: [...read.incompleteSigners]
                  .sort((a, b) => a - b)
                  .join(','),
              }),
        },
      });
    }
  }
}

/**
 * The key set is public. The feed paths answer 503 with `Retry-After` while no STS issuer is set,
 * then 401 or 403 without a valid STS token of an admitted workload; only an admitted request
 * reads the feed.
 */
export async function handleRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;
  const route = feedRoute(url);
  if (pathname !== UTS_JWKS_PATH && route === null) return jsonError('not_found', 404);
  if (route === null) {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Allow-Headers': 'Accept',
          'Access-Control-Max-Age': '86400',
          'Cache-Control': 'no-store',
        },
      });
    }
    if (request.method !== 'GET') {
      return jsonError('method_not_allowed', 405, {
        Allow: 'GET, OPTIONS',
        'Access-Control-Allow-Origin': '*',
      });
    }
    return await keySet(env, ctx);
  }
  const routeName = route.kind === 'lists' ? 'list' : route.kind;
  if (request.method !== 'GET') return jsonError('method_not_allowed', 405, { Allow: 'GET' });
  const config = readConfig(env);
  // Fail closed with the unconfigured-issuer Retry-After before touching limiters or bearers.
  if (config.https.status === 'unconfigured') {
    const unconfigured = await admitFeedRequest(request, config, ctx);
    if (unconfigured.status !== 'admitted') return unconfigured.response;
  }
  // Pre-verification ingress limit on the trusted client-IP identity, ahead of Ed25519
  // verification, so plausible-but-bad bearers cannot spend verify CPU for free. The post-auth
  // per-workload quota below still applies to admitted callers.
  if (config.environment === 'production') {
    const ingress = request.headers.get('cf-connecting-ip') ?? 'unknown';
    const rejection = await enforceHttpsFeedLimit(
      env,
      `preauth:${ingress}`,
      'uts_feed.https.preauth_limiter_unavailable',
      { route: routeName, workload: 'preauth' }
    );
    if (rejection !== null) return rejection;
  }
  const admission = await admitFeedRequest(request, config, ctx);
  if (admission.status !== 'admitted') return admission.response;
  if (config.environment === 'production') {
    const rejection = await enforceHttpsFeedLimit(
      env,
      admission.workload,
      'uts_feed.https.limiter_unavailable',
      { route: routeName, workload: admission.workload }
    );
    if (rejection !== null) return rejection;
  }
  return await revocationFeed(route, request, env, config, ctx, admission.workload);
}
