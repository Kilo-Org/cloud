import {
  findKiloUserPepper,
  queryKiloUserPepperWithDeviceSession,
  type KiloUserAuthWithDeviceSessionResult,
  type KiloUserPepperResult,
} from '@kilocode/worker-utils/kilo-token-auth';

import { reportDbFailureOnce, retryDbOperation } from '../util/db-failure';

/**
 * Bearer verification reads the account row before every authenticated request. A
 * terminated backend connection fails that read once, and the next attempt opens a fresh pool
 * and connection, so one repeat absorbs the fault instead of answering a valid credential with
 * a 503. A connect timeout is not repeated: it already spent the pool's whole connection budget.
 * The cost is at most one more round-trip when the fault occurs; the alternative costs the
 * client its whole backoff.
 */
const USER_PEPPER_READ_ATTEMPTS = 2;

const USER_PEPPER_CACHE_MAX_ENTRIES = 1_024;

/**
 * Short revalidation window: block and pepper-rotation notifications only reach one isolate, so
 * other warm isolates must re-read the account row before this bound. Explicit invalidation still
 * drops rows immediately on the isolate that receives the notification.
 */
const USER_PEPPER_CACHE_TTL_MS = 2_000;

type CachedUserPepper = {
  result: KiloUserPepperResult;
  expiresAt: number;
};

/**
 * Non-blocked account rows keyed by connection string and user id. Missing, blocked, and failed
 * lookups are never cached; a previously cached active entry remains until the revalidation
 * window expires or an explicit invalidation clears it on this isolate.
 */
const userPepperCache = new Map<string, CachedUserPepper>();

/**
 * Cold misses for the same account in the same invalidation generation share one database read.
 * An invalidation removes matching entries so later callers start a fresh read instead of joining
 * a lookup whose answer may have been superseded.
 */
const inFlightUserPepperReads = new Map<string, Promise<KiloUserPepperResult | null | undefined>>();

/**
 * Bumped on every invalidation. A cache miss captures it before awaiting the database read and
 * only writes its answer back when the generation is unchanged, so an invalidation that races
 * with an in-flight read cannot be undone by that read completing.
 */
let userPepperCacheGeneration = 0;

function userPepperCacheKey(connectionString: string, userId: string): string {
  return `${connectionString}\0${userId}`;
}

/** Removes cached account rows for one user, or every cached row when no user is named. */
export function invalidateKiloUserPepperCache(userId?: string): void {
  userPepperCacheGeneration += 1;
  if (userId === undefined) {
    userPepperCache.clear();
    inFlightUserPepperReads.clear();
    return;
  }
  const suffix = `\0${userId}`;
  for (const key of userPepperCache.keys()) {
    if (key.endsWith(suffix)) userPepperCache.delete(key);
  }
  for (const key of inFlightUserPepperReads.keys()) {
    if (key.endsWith(suffix)) inFlightUserPepperReads.delete(key);
  }
}

function cacheKiloUserPepper(key: string, result: KiloUserPepperResult): void {
  userPepperCache.delete(key);
  userPepperCache.set(key, { result, expiresAt: Date.now() + USER_PEPPER_CACHE_TTL_MS });
  while (userPepperCache.size > USER_PEPPER_CACHE_MAX_ENTRIES) {
    const oldest = userPepperCache.keys().next().value;
    if (oldest === undefined) break;
    userPepperCache.delete(oldest);
  }
}

/**
 * The account row a bearer is verified against. The read is idempotent, so a retryable transport
 * fault is repeated once; an invalid, blocked or stale-pepper answer is returned unchanged.
 * Existing active accounts are served from a bounded TTL cache so repeated requests skip the
 * per-request pool and query, and concurrent cold misses share one in-flight lookup.
 */
export function readKiloUserPepper(
  connectionString: string,
  userId: string
): Promise<KiloUserPepperResult | null | undefined> {
  const key = userPepperCacheKey(connectionString, userId);
  const cached = userPepperCache.get(key);
  if (cached !== undefined) {
    if (cached.expiresAt > Date.now()) {
      // Refresh insertion order so the map evicts the least recently used entry first.
      userPepperCache.delete(key);
      userPepperCache.set(key, cached);
      return Promise.resolve(cached.result);
    }
    userPepperCache.delete(key);
  }

  const inFlight = inFlightUserPepperReads.get(key);
  if (inFlight !== undefined) return inFlight;

  const generation = userPepperCacheGeneration;
  const pending = readAccountRow(() => findKiloUserPepper(connectionString, userId))
    .then(result => {
      if (
        generation === userPepperCacheGeneration &&
        result !== null &&
        result !== undefined &&
        !result.blocked
      ) {
        cacheKiloUserPepper(key, result);
      }
      return result;
    })
    .finally(() => {
      if (inFlightUserPepperReads.get(key) === pending) {
        inFlightUserPepperReads.delete(key);
      }
    });
  inFlightUserPepperReads.set(key, pending);
  return pending;
}

/**
 * The account row and the device session's live state in one query, so a device bearer costs
 * one connection. It shares the account read's repeat and its `kilo_user_pepper_read` label.
 * The unscrubbed query is used so the repeat can classify the driver error; it is reported
 * only through `reportDbFailureOnce`, which logs fixed fields.
 */
export function readKiloUserAuthWithDeviceSession(
  connectionString: string,
  userId: string,
  deviceSessionId: string
): Promise<KiloUserAuthWithDeviceSessionResult | null | undefined> {
  return readAccountRow(() =>
    queryKiloUserPepperWithDeviceSession(connectionString, userId, deviceSessionId)
  );
}

async function readAccountRow<T>(read: () => Promise<T>): Promise<T> {
  return retryDbOperation('kilo_user_pepper_read', {
    attempts: USER_PEPPER_READ_ATTEMPTS,
    run: read,
    onFinalFailure: (error, attempt) => {
      reportDbFailureOnce('kilo_user_pepper_read', error, { attempt });
      throw error;
    },
  });
}
