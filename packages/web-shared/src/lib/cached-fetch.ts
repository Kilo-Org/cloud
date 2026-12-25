import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';

/**
 * In-process TTL cache for async fetchers with single-flight refresh and failure backoff.
 *
 * Returns the cached value immediately if it's younger than `ttlMs`,
 * otherwise calls `fetcher` to refresh. If calling or awaiting the fetcher
 * throws (e.g. a network timeout), returns the last-known-good cached value,
 * or `defaultValue` if no fetch has succeeded yet.
 *
 * Callers that arrive while a refresh is in flight share that refresh, so an
 * expired entry never produces more than one concurrent underlying fetch.
 *
 * Every failed refresh is reported once, with `warnExceptInTest`, under the
 * `name` the caller gives its cache, and is negatively cached for
 * `failureBackoffMs`: callers keep receiving the last-known-good or default
 * value and no new fetch is attempted until the window passes, so an outage
 * does not amplify into one failing fetch per request. Because the returned
 * promise always resolves, the returned value alone cannot distinguish a fresh
 * result from a fallback; the warning, and the `onRefreshFailure` reporter when
 * one is passed, are how a failure becomes observable.
 * A failure does not make the stored value younger; once the backoff window
 * passes the next call refreshes normally.
 */

export const FAILURE_BACKOFF_MS = 30_000;

/** One awaited read from a `createCachedFetch` getter paired with whether it served a cold default. */
export type CachedFetchResult<T> = {
  value: T;
  /** True only when no fetch has succeeded yet and this read served the cold-start default fallback. */
  coldDefault: boolean;
};

export type CachedFetchGetter<T> = (() => Promise<T>) & {
  getWithSource?: () => Promise<CachedFetchResult<T>>;
};

/**
 * Reads a `createCachedFetch` getter and returns both its value and whether this exact
 * read served the cold-start default fallback (no TOCTOU across concurrent recoveries).
 * Plain test doubles without `getWithSource` report `coldDefault: false`.
 */
export async function readCachedWithSource<T>(
  getter: CachedFetchGetter<T>
): Promise<CachedFetchResult<T>> {
  if (getter.getWithSource) {
    return await getter.getWithSource();
  }
  return { value: await getter(), coldDefault: false };
}

/**
 * One cache entry: either a value a successful fetch stored, or the fallback
 * served until a failed refresh's backoff window passes.
 */
type CacheWrite<T> = { value: T } & (
  | {
      state: 'fresh';
      /** When the successful fetch stored the value. */
      at: number;
      /** How long this entry stays fresh, measured from `at`. */
      ttlMs: number;
    }
  | {
      state: 'failed';
      /** Earliest time at which the next refresh may start. */
      retryAfterMs: number;
      /** The value this failure served instead of a fresh result. */
      served: 'default' | 'last-known-good';
    }
);

/** What a failed refresh reports to `onRefreshFailure`. */
export type RefreshFailureInfo = {
  /** The cache's `name`. */
  name: string;
  /** The value the fetcher rejected with, unchanged. */
  error: unknown;
  /** The value this failure served instead of a fresh result. */
  served: 'default' | 'last-known-good';
  /** How long this failure suppresses further refresh attempts. */
  failureBackoffMs: number;
};

export type CreateCachedFetchOptions<T = unknown> = {
  /** Identifies this cache in the warning a failed refresh reports. */
  name: string;
  /**
   * How long a successful fetch's value stays fresh, measured from when it
   * arrived. Defaults to the `ttlMs` argument; return a shorter duration when
   * a result read from a shared cache has less freshness left than a fresh
   * fetch would.
   */
  ttlMsFor?: (value: T) => number;
  /**
   * How long a failed refresh suppresses further attempts. `0` retries on the
   * next call, which restores the pre-backoff behaviour.
   */
  failureBackoffMs?: number;
  /**
   * Clock the cache reads for its TTL and its failure deadline. Defaults to
   * `Date.now`; inject one to make the timing contract testable.
   */
  now?: () => number;
  /**
   * Called once per failed refresh window, after the fallback value is stored.
   * A report that throws or rejects cannot change what callers receive.
   */
  onRefreshFailure?: (info: RefreshFailureInfo) => void | Promise<void>;
};

export function createCachedFetch<T>(
  fetcher: () => Promise<T>,
  ttlMs: number,
  defaultValue: T,
  options: CreateCachedFetchOptions<T>
) {
  const { name, onRefreshFailure, ttlMsFor } = options;
  const failureBackoffMs = options.failureBackoffMs ?? FAILURE_BACKOFF_MS;
  // Read the ambient clock per call, so a cache created at module scope keeps
  // observing a `Date.now` that is replaced after it was created.
  const now = () => (options.now ?? Date.now)();
  let cached: CacheWrite<T> | null = null;
  let inFlight: Promise<CachedFetchResult<T>> | null = null;

  async function getWithSource(): Promise<CachedFetchResult<T>> {
    const nowMs = now();
    if (cached?.state === 'fresh' && nowMs - cached.at < cached.ttlMs) {
      return { value: cached.value, coldDefault: false };
    }
    if (cached?.state === 'failed' && nowMs < cached.retryAfterMs) {
      return { value: cached.value, coldDefault: cached.served === 'default' };
    }
    if (inFlight) {
      return await inFlight;
    }

    const refresh = (async (): Promise<CachedFetchResult<T>> => {
      try {
        const value = await fetcher();
        cached = {
          value,
          state: 'fresh',
          at: now(),
          ttlMs: ttlMsFor?.(value) ?? ttlMs,
        };
        return { value, coldDefault: false };
      } catch (error) {
        // A failure keeps serving what the entry already served: a value a
        // successful fetch stored is the last-known-good one, and a previous
        // failure's fallback is still whatever it served, so a repeated failure
        // after its window reports the same thing.
        const served: RefreshFailureInfo['served'] =
          cached === null
            ? 'default'
            : cached.state === 'fresh'
              ? 'last-known-good'
              : cached.served;
        const reason = (error instanceof Error ? error.message : String(error))
          .replace(/\s+/g, ' ')
          .trim();
        warnExceptInTest(
          `[cached-fetch] ${name} refresh failed: ${reason}; serving the ${served} value, retrying in ${failureBackoffMs}ms`
        );
        // A cached nullish value is still the last-known-good value. Choose by cache presence, so
        // a non-null default never replaces a successful `null` result.
        const value = cached === null ? defaultValue : cached.value;
        cached = {
          value,
          state: 'failed',
          retryAfterMs: now() + failureBackoffMs,
          served,
        };
        if (onRefreshFailure) {
          try {
            // The fallback is already stored, so a report that throws or rejects
            // must not reject the shared refresh every concurrent caller awaits,
            // nor become an unhandled rejection.
            void Promise.resolve(onRefreshFailure({ name, error, served, failureBackoffMs })).catch(
              () => {}
            );
          } catch {
            // A synchronous throw is swallowed for the same reason.
          }
        }
        return { value, coldDefault: served === 'default' };
      }
    })();

    inFlight = refresh;
    try {
      return await refresh;
    } finally {
      inFlight = null;
    }
  }

  const get: CachedFetchGetter<T> = async function get(): Promise<T> {
    return (await getWithSource()).value;
  };
  get.getWithSource = getWithSource;

  return get;
}
