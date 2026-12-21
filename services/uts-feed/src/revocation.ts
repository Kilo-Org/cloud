import {
  FEED_HEAD_TIMEOUT_MS,
  FEED_LISTS_MAX_TOTAL_BYTES,
  FEED_OBJECT_TIMEOUT_MS,
  FeedListHashSchema,
  FeedReadsHeadSchema,
  FeedReadsListSchema,
  FeedReadsListsSchema,
  UTS_FEED_COUNT,
  UTS_FEED_LIST_BODY_LIMIT,
  encodeBase64Url,
  feedListHash,
  readCapped,
  type FeedReadsBinding,
  type FeedReadsHead,
  type FeedReadsLists,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import type { FeedConfig } from './env';
import { callWithFeedRpcProof, timedRpcCall, type TimedRpcResult } from './rpc';

export { FEED_HEAD_TIMEOUT_MS, FEED_OBJECT_TIMEOUT_MS };

/**
 * The feed Worker's side of the revocation feed (design 5.6, "Reading"): it reads a head from the
 * first feed object that answers in time and serves it from isolate-local L1 state for 5
 * seconds; it reads a list by its hash and keeps it in isolate L1 and the data-center cache once
 * the bytes match the hash.
 */

/**
 * A feed object gets `FEED_OBJECT_TIMEOUT_MS` (shared with the mint Worker's call budgets) to
 * answer a list read before the next one is read.
 *
 * A feed object gets `FEED_HEAD_TIMEOUT_MS` (shared with the mint Worker's call budgets) to
 * answer a head read. The verifier gives the whole head stage 2.5 s; when both objects are
 * healthy, hedging starts after `FEED_HEAD_HEDGE_DELAY_MS` (1.7 s worst case), and a sequential
 * fallback onto a skipped object reserves `HTTPS_READ_OVERHEAD_MS` below the slot deadline
 * (2.0 s worst case) so both paths stay well inside the 2.5 s budget.
 */

/** How long a head read waits for the start feed before also reading the next object. */
export const FEED_HEAD_HEDGE_DELAY_MS = 300;

/** Response/network margin kept below `HTTPS_READ_DEADLINE_MS` for sequential fallbacks. */
const HTTPS_READ_OVERHEAD_MS = 500;

/** 2 x 1 s list attempts plus 500 ms overhead: within the verifier's 2.5 s stage. */
const HTTPS_READ_DEADLINE_MS = UTS_FEED_COUNT * FEED_OBJECT_TIMEOUT_MS + HTTPS_READ_OVERHEAD_MS;

/** A feed object that failed is skipped for this long, unless every object failed. */
export const FEED_FAILED_OBJECT_MS = 30 * 1000;

/** How long the isolate's L1 cache keeps the head. */
export const FEED_HEAD_CACHE_SECONDS = 5;

/**
 * The oldest head this Worker serves. A head's `iat` is the start of its object's last good
 * backfill, which runs every 5 seconds and is given up after 10; the cache adds 5 seconds. A head
 * an object answers older than this counts as that object failing, so a stalled object hands over
 * to the other one, and a verifier (which refuses heads over 30 seconds old) keeps 10 seconds of
 * margin.
 */
export const FEED_HEAD_MAX_SERVED_AGE_MS = 20 * 1000;

/** A head more than this far ahead of this Worker's clock counts as a failed read (design 5.6). */
const FEED_HEAD_MAX_FUTURE_MS = 5 * 1000;

/** A list never changes under its hash, so a data center keeps it 10 minutes. */
export const FEED_LIST_CACHE_SECONDS = 10 * 60;

/** The wait a refused feed read asks for: a feed object backfills every 5 seconds. */
export const FEED_RETRY_AFTER_SECONDS = 5;

export type FeedUnavailable = { status: 'unavailable'; retryAfterSeconds?: number };

/**
 * One admitted HTTPS read: the upstream limiter, and the STS workload and feed route the read is
 * charged to, so one workload's misses never spend another workload's or route's fills.
 */
export type HttpsReadOptions = {
  limiter: RateLimit | undefined;
  workload: string;
  route: 'head' | 'list' | 'bootstrap';
};

export type HeadRead =
  | {
      status: 'ok';
      head: string;
      listHash: string;
      issuedAt: number;
      /**
       * The list the head covers, beside it in the same read, only when the caller asked for
       * it (`serveHead(..., { list: true })`) on a cache miss and the object sent it: verified
       * against `listHash` exactly as `serveList` verifies, and already cached. Absent on
       * cache hits and whenever an older mint Worker sent no list.
       */
      listBytes?: Uint8Array<ArrayBuffer>;
    }
  | FeedUnavailable
  | { status: 'misconfigured' };

export type ListRead =
  | { status: 'ok'; bytes: Uint8Array<ArrayBuffer> }
  | { status: 'not_found' }
  | FeedUnavailable
  | { status: 'misconfigured' };

/**
 * When each feed object last failed, per isolate and environment, as plain data, and the feed
 * object this isolate reads first while it is healthy.
 */
type FeedFailures = {
  environment: UtsEnvironment;
  startFeed: number;
  failedAt: Array<number | null>;
};

let failures: FeedFailures | null = null;

function chooseStartFeed(): number {
  const byte = new Uint8Array(1);
  crypto.getRandomValues(byte);
  return byte[0] % UTS_FEED_COUNT;
}

function failuresFor(environment: UtsEnvironment): FeedFailures {
  if (failures === null || failures.environment !== environment) {
    failures = {
      environment,
      startFeed: chooseStartFeed(),
      failedAt: Array.from({ length: UTS_FEED_COUNT }, () => null),
    };
  }
  return failures;
}

/** Whether `feed` is outside its 30-second post-failure skip window at `now`. */
function isHealthyFeed(state: FeedFailures, feed: number, now: number): boolean {
  const failedAt = state.failedAt[feed] ?? null;
  return failedAt === null || now - failedAt >= FEED_FAILED_OBJECT_MS;
}

/**
 * The objects to read, in order: those that have not failed in the last 30 seconds, starting at
 * the isolate's start feed, then the skipped ones, which are read only when every other one fails
 * or holds no such list.
 */
function readOrder(state: FeedFailures, now: number): number[] {
  const all = Array.from(
    { length: UTS_FEED_COUNT },
    (_, index) => (state.startFeed + index) % UTS_FEED_COUNT
  );
  return [
    ...all.filter(feed => isHealthyFeed(state, feed, now)),
    ...all.filter(feed => !isHealthyFeed(state, feed, now)),
  ];
}

/** Whether a head signed at `issuedAt` (seconds) may be served at `now`. */
function servable(issuedAt: number, now: number): boolean {
  const signedAt = issuedAt * 1000;
  return now - signedAt <= FEED_HEAD_MAX_SERVED_AGE_MS && signedAt - now <= FEED_HEAD_MAX_FUTURE_MS;
}

const encoder = new TextEncoder();

/** Encodes UTF-8 into an `ArrayBuffer`-backed `Uint8Array` without copying. */
function encodeUtf8(text: string): Uint8Array<ArrayBuffer> {
  const bytes = encoder.encode(text);
  // `TextEncoder.encode` always allocates a non-shared `ArrayBuffer` (WHATWG Encoding); the guard
  // avoids an unchecked cast while copying only if a non-standard runtime ever backed it with SAB.
  return bytes.buffer instanceof ArrayBuffer
    ? (bytes as Uint8Array<ArrayBuffer>)
    : new Uint8Array(bytes);
}

/**
 * The data-center cache key of one feed path. Lists are content-addressed by their verified
 * hash, so their zone-cache keys carry no deployment secret at all: a sibling Worker that
 * plants bytes under a list key still cannot serve them, because every read re-hashes the
 * bytes against the name. Heads are no longer zone-cached (the isolate L1 copy remains), so
 * no cache entry relies on the deployment version id staying unknown.
 */
export function feedCacheKey(config: FeedConfig, path: string): Request {
  if (path.startsWith('list/')) {
    return new Request(
      `${config.endpoints.feedOrigin}/__feed-cache/${config.environment}/content/${path}`
    );
  }
  return new Request(
    `${config.endpoints.feedOrigin}/__feed-cache/${config.environment}/${config.cacheSegment}/${path}`
  );
}

/** Kept free of zone-cache probes for admission and timer overhead beyond both object attempts. */
const ZONE_CACHE_PROBE_MARGIN_MS = 100;
const HTTPS_RESULT_MS = 1_000;
const HTTPS_LIST_SLOTS = 96;
/** The most list bytes this isolate holds or answers inline, in bytes (512 KiB). */
export const HTTPS_MAX_HELD_LIST_BYTES = 512 * 1024;
const HTTPS_POLL_MS = 5;
/**
 * Isolate list cache bounds: enough entries for multiple 16-shard heads plus whole lists so
 * shards never thrash each other or evict the whole list by count; `HTTPS_MAX_HELD_LIST_BYTES`
 * still caps total retained bytes.
 */
const L1_LIST_MAX_ENTRIES = 64;
/** At most one unverified zone-cache list body may buffer/hash at once across RPC and HTTPS. */
const MAX_CONCURRENT_ZONE_CACHE_LIST_READS = 1;
let zoneCacheListReadsInFlight = 0;
const UNAVAILABLE = { status: 'unavailable' } as const;
const UPSTREAM_BUSY = { status: 'unavailable', retryAfterSeconds: 10 } as const;
/** Returned by a coalesced read when owner-specific fill admission denies, so waiters retry. */
const ADMISSION_DENIED = Symbol('admission_denied');

type ReadSlot<T> = {
  deadline: number;
  abandoned?: boolean;
  /** The workload whose fill this slot is, for per-workload occupancy caps. */
  workload?: string;
  result?: { value: T | FeedUnavailable; until: number };
};

/**
 * At most this many fills one workload may hold in a transport's shared slot pool at once: large
 * enough for a full 16-shard head plus its whole-list fallback from an un-updated verifier or
 * several concurrent bounded-concurrency verifiers, while staying capped at 1/4 of the 96-slot
 * pool so one admitted workload cannot monopolize the pool and starve peers.
 */
export const MAX_LIST_SLOTS_PER_WORKLOAD = 24;
type HttpsReadState = {
  environment: UtsEnvironment;
  cacheSegment: string;
  head: Map<string, ReadSlot<HeadRead>>;
  lists: Map<string, ReadSlot<ListRead>>;
};
let httpsState: HttpsReadState | undefined;
let rpcState: HttpsReadState | undefined;

function httpsStateFor(config: FeedConfig): HttpsReadState {
  if (
    httpsState?.environment !== config.environment ||
    httpsState.cacheSegment !== config.cacheSegment
  ) {
    httpsState = {
      environment: config.environment,
      cacheSegment: config.cacheSegment,
      head: new Map(),
      lists: new Map(),
    };
  }
  return httpsState;
}

/** RPC fills have their own plain-data slots: they never spend the HTTPS limiter's budget. */
function rpcStateFor(config: FeedConfig): HttpsReadState {
  if (
    rpcState?.environment !== config.environment ||
    rpcState.cacheSegment !== config.cacheSegment
  ) {
    rpcState = {
      environment: config.environment,
      cacheSegment: config.cacheSegment,
      head: new Map(),
      lists: new Map(),
    };
  }
  return rpcState;
}

type HeadL1Entry = { head: string; listHash: string; issuedAt: number; putAt: number };

/** The isolate's last served head, plain data only, keyed by environment and cache segment. */
let headL1: { key: string; entry: HeadL1Entry } | null = null;
/** Bounded LRU of verified list bytes by `${environment}:${cacheSegment}:${hash}`, plain data. */
const listL1 = new Map<string, Uint8Array<ArrayBuffer>>();
let listL1Bytes = 0;

function headL1Key(config: FeedConfig): string {
  return `${config.environment}:${config.cacheSegment}`;
}

function listL1Key(config: FeedConfig, hash: string): string {
  return `${config.environment}:${config.cacheSegment}:${hash}`;
}

/** Whether this isolate already holds a verified list in its L1 cache. */
export function hasHeldList(): boolean {
  return listL1.size > 0;
}

/** The isolate head while it is inside its cache life and still servable, else null. */
function headL1Get(config: FeedConfig, now: number): HeadL1Entry | null {
  if (headL1 === null || headL1.key !== headL1Key(config)) return null;
  const { entry } = headL1;
  return now - entry.putAt < FEED_HEAD_CACHE_SECONDS * 1000 && servable(entry.issuedAt, now)
    ? entry
    : null;
}

/**
 * Remembers a head only when it is at least as new as the one held, unless the held copy has
 * stopped being servable, so a late older fill never replaces a newer still-servable head.
 */
function rememberHead(config: FeedConfig, entry: HeadL1Entry): void {
  const key = headL1Key(config);
  const existing = headL1?.key === key ? headL1.entry : null;
  const now = Date.now();
  if (existing !== null && entry.issuedAt < existing.issuedAt && servable(existing.issuedAt, now)) {
    return;
  }
  headL1 = { key, entry };
}

/** The isolate's copy of verified list bytes, moved to newest, or null. */
function listL1Get(key: string): Uint8Array<ArrayBuffer> | null {
  const bytes = listL1.get(key);
  if (bytes === undefined) return null;
  listL1.delete(key);
  listL1.set(key, bytes);
  return bytes;
}

/** Remembers verified list bytes under the entry and byte bounds, evicting oldest first. */
function listL1Put(key: string, bytes: Uint8Array<ArrayBuffer>): void {
  if (bytes.byteLength > HTTPS_MAX_HELD_LIST_BYTES) return;
  const previous = listL1.get(key);
  if (previous !== undefined) {
    listL1.delete(key);
    listL1Bytes -= previous.byteLength;
  }
  while (
    listL1.size >= L1_LIST_MAX_ENTRIES ||
    listL1Bytes + bytes.byteLength > HTTPS_MAX_HELD_LIST_BYTES
  ) {
    const [oldest] = listL1.keys();
    if (oldest === undefined) break;
    listL1Bytes -= listL1.get(oldest)?.byteLength ?? 0;
    listL1.delete(oldest);
  }
  listL1.set(key, bytes);
  listL1Bytes += bytes.byteLength;
}

/** Bounded cache of a verified list's base64url encoding by its hash: bootstrap hits reuse it
 * instead of re-encoding the whole list on every response. */
const encodedListL1 = new Map<string, string>();
const ENCODED_LIST_MAX_ENTRIES = 4;
const ENCODED_LIST_MAX_BYTES = HTTPS_MAX_HELD_LIST_BYTES;
let encodedListL1Bytes = 0;

export function encodedListForHash(hash: string, bytes: Uint8Array<ArrayBuffer>): string {
  const held = encodedListL1.get(hash);
  if (held !== undefined) {
    encodedListL1.delete(hash);
    encodedListL1.set(hash, held);
    return held;
  }
  const encoded = encodeBase64Url(bytes);
  if (encoded.length > ENCODED_LIST_MAX_BYTES) return encoded;
  while (
    encodedListL1.size >= ENCODED_LIST_MAX_ENTRIES ||
    encodedListL1Bytes + encoded.length > ENCODED_LIST_MAX_BYTES
  ) {
    const [oldest] = encodedListL1.keys();
    if (oldest === undefined) break;
    encodedListL1Bytes -= encodedListL1.get(oldest)?.length ?? 0;
    encodedListL1.delete(oldest);
  }
  encodedListL1.set(hash, encoded);
  encodedListL1Bytes += encoded.length;
  return encoded;
}

/** The isolate's verified list bytes for `listHash`, or null: the L1 copy only, never a cache
 * or object read, so asking costs no round trip on a miss.
 */
export function getHeldList(config: FeedConfig, listHash: string): Uint8Array<ArrayBuffer> | null {
  const bytes = listL1Get(listL1Key(config, listHash));
  return bytes !== null && bytes.byteLength <= HTTPS_MAX_HELD_LIST_BYTES ? bytes : null;
}

/**
 * The list bytes a `FeedReader.head` answer carries inline for `head`: the verified bytes the
 * head read already brought (`head.listBytes`), else the isolate's L1 copy, and only when the
 * caller holds a different list and the bytes fit the inline cap. `undefined` answers the
 * head alone, so the caller reads the list separately exactly as before.
 */
export function inlineHeldListBytes(
  config: FeedConfig,
  head: HeadRead,
  heldListHash: string | undefined
): Uint8Array<ArrayBuffer> | undefined {
  if (heldListHash === undefined || head.status !== 'ok' || head.listHash === heldListHash) {
    return undefined;
  }
  const bytes = head.listBytes ?? getHeldList(config, head.listHash) ?? undefined;
  return bytes !== undefined && bytes.byteLength <= HTTPS_MAX_HELD_LIST_BYTES ? bytes : undefined;
}

/**
 * One charge per cache fill, which calls each feed object at most once before RPC retries. Each
 * workload and route has its own bucket.
 */
async function allowHttpsFill(config: FeedConfig, options: HttpsReadOptions): Promise<boolean> {
  if (config.environment !== 'production') return true;
  try {
    if (options.limiter === undefined) throw new Error('missing HTTPS upstream limiter');
    return (await options.limiter.limit({ key: `${options.workload}:${options.route}` })).success;
  } catch {
    console.error(JSON.stringify({ event: 'uts_feed.https.upstream_limiter_unavailable' }));
    return false;
  }
}

const RETRY_WAIT = Symbol('retry-https-read');

async function waitForHttpsRead<T>(
  slot: ReadSlot<T>
): Promise<T | FeedUnavailable | typeof RETRY_WAIT> {
  while (Date.now() < slot.deadline) {
    if (slot.abandoned) return RETRY_WAIT;
    const result = slot.result;
    if (result !== undefined) return result.value;
    await scheduler.wait(HTTPS_POLL_MS);
  }
  return UNAVAILABLE;
}

function retainedResultBytes<T extends HeadRead | ListRead>(slot: ReadSlot<T>): number {
  const value = slot.result?.value;
  if (value === undefined || value.status !== 'ok') return 0;
  if ('bytes' in value) return value.bytes.byteLength;
  if ('listBytes' in value && value.listBytes !== undefined) return value.listBytes.byteLength;
  return 0;
}

/**
 * Drops expired/abandoned slots and bounds retained completed-result bytes in `slots` to
 * `HTTPS_MAX_HELD_LIST_BYTES`, evicting oldest completed entries first. Active fills are never
 * evicted, and waiters already polling a completed slot keep their direct object reference.
 */
function pruneCompletedSlots<T extends HeadRead | ListRead>(
  slots: Map<string, ReadSlot<T>>,
  now: number
): void {
  let retainedBytes = 0;
  for (const [otherKey, other] of slots) {
    if (
      other.abandoned ||
      (other.result === undefined ? now >= other.deadline : now >= other.result.until)
    ) {
      slots.delete(otherKey);
      continue;
    }
    retainedBytes += retainedResultBytes(other);
  }
  if (retainedBytes <= HTTPS_MAX_HELD_LIST_BYTES) return;
  for (const [otherKey, other] of slots) {
    if (other.result === undefined) continue;
    const bytes = retainedResultBytes(other);
    if (bytes === 0) continue;
    slots.delete(otherKey);
    retainedBytes -= bytes;
    if (retainedBytes <= HTTPS_MAX_HELD_LIST_BYTES) return;
  }
}

/** Marks a fill slot abandoned and drops it from the map when it is still the mapped slot. */
function abandonSlot<T extends HeadRead | ListRead>(
  slots: Map<string, ReadSlot<T>>,
  key: string,
  slot: ReadSlot<T>
): void {
  slot.abandoned = true;
  if (slots.get(key) === slot) slots.delete(key);
}

/** Counts the active fills in `slots` held by `workload` at `now`. */
function activeSlotsForWorkload<T extends HeadRead | ListRead>(
  slots: Map<string, ReadSlot<T>>,
  workload: string,
  now: number
): number {
  let active = 0;
  for (const other of slots.values()) {
    if (
      other.workload === workload &&
      other.result === undefined &&
      !other.abandoned &&
      now < other.deadline
    ) {
      active += 1;
    }
  }
  return active;
}

/**
 * Records `value` as the result of `slot`, keeping it in `slots` for `HTTPS_RESULT_MS` only when
 * it is a verified list within the held-bytes cap; otherwise the slot leaves the map. Waiters
 * that hold the slot reference still see `slot.result`.
 */
function completeSlot<T extends HeadRead | ListRead>(
  slots: Map<string, ReadSlot<T>>,
  key: string,
  slot: ReadSlot<T>,
  value: T | FeedUnavailable,
  completedAt: number
): void {
  slot.result = { value, until: completedAt + HTTPS_RESULT_MS };
  if (slots.get(key) !== slot) return;
  if (
    value.status !== 'ok' ||
    ('bytes' in value && value.bytes.byteLength > HTTPS_MAX_HELD_LIST_BYTES) ||
    ('listBytes' in value &&
      value.listBytes !== undefined &&
      value.listBytes.byteLength > HTTPS_MAX_HELD_LIST_BYTES)
  ) {
    slots.delete(key);
  } else {
    // Move to the tail so completed-slot eviction stays oldest-completed-first.
    slots.delete(key);
    slots.set(key, slot);
  }
}

/**
 * Drops completed entries from `slots` (never an active fill, and never a key in `skip`) until
 * `fits` holds; false when no completed entry can free more space.
 */
function evictCompletedUntil<T extends HeadRead | ListRead>(
  slots: Map<string, ReadSlot<T>>,
  skip: ReadonlySet<string> | undefined,
  fits: () => boolean
): boolean {
  while (!fits()) {
    const completed = [...slots].find(
      ([key, slot]) => slot.result !== undefined && skip?.has(key) !== true
    );
    if (completed === undefined) return false;
    slots.delete(completed[0]);
  }
  return true;
}

/** Workers cannot await another request's I/O; join a fill by polling plain isolate state. */
async function coalesceRead<T extends HeadRead | ListRead>(
  slots: Map<string, ReadSlot<T>>,
  key: string,
  maxSlots: number,
  ctx: ExecutionContext,
  admit: () => Promise<boolean>,
  read: (deadline: number) => Promise<T | typeof ADMISSION_DENIED>,
  workload?: string
): Promise<T | FeedUnavailable> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const now = Date.now();
    const held = slots.get(key);
    const result = held?.result;
    if (
      result !== undefined &&
      now < result.until &&
      (!('issuedAt' in result.value) || servable(result.value.issuedAt, now))
    ) {
      return result.value;
    }
    if (held !== undefined && !held.abandoned && held.result === undefined && now < held.deadline) {
      const waited = await waitForHttpsRead(held);
      if (waited === RETRY_WAIT) continue;
      return waited;
    }
    if (held === undefined && slots.size >= maxSlots) {
      pruneCompletedSlots(slots, now);
      if (!evictCompletedUntil(slots, undefined, () => slots.size < maxSlots)) {
        return UPSTREAM_BUSY;
      }
    }
    if (
      workload !== undefined &&
      // Per-workload occupancy is decided BEFORE reserving from the shared pool.
      activeSlotsForWorkload(slots, workload, now) >= MAX_LIST_SLOTS_PER_WORKLOAD
    ) {
      return UPSTREAM_BUSY;
    }
    // Reserve the slot synchronously before awaiting the limiter so concurrent misses coalesce.
    // Re-insert so `Map` iteration order stays oldest-first for completed-slot eviction.
    const slot: ReadSlot<T> = { deadline: now + HTTPS_READ_DEADLINE_MS, workload };
    slots.delete(key);
    slots.set(key, slot);
    const pending = (async () => {
      try {
        if (!(await admit())) {
          abandonSlot(slots, key, slot);
          return UPSTREAM_BUSY;
        }
        const value = await read(slot.deadline);
        if (value === ADMISSION_DENIED) {
          abandonSlot(slots, key, slot);
          return UPSTREAM_BUSY;
        }
        const completedAt = Date.now();
        completeSlot(slots, key, slot, value, completedAt);
        pruneCompletedSlots(slots, completedAt);
        return value;
      } catch {
        abandonSlot(slots, key, slot);
        return UNAVAILABLE;
      }
    })();
    ctx.waitUntil(pending);
    return await pending;
  }
  return UPSTREAM_BUSY;
}

type HeadAttempt = {
  feed: number;
  pending: Promise<TimedRpcResult<FeedReadsHead>>;
};

const HEDGE_ELAPSED = Symbol('hedge_elapsed');

async function headFromObjects(
  reads: FeedReadsBinding,
  config: FeedConfig,
  deadline?: number,
  withList = false,
  ctx?: ExecutionContext
): Promise<HeadRead> {
  const state = failuresFor(config.environment);
  let misconfigured = 0;
  const timedOut: number[] = [];
  const logTimedOut = (level: 'warn' | 'error') => {
    for (const timedOutFeed of timedOut.splice(0)) {
      const line = JSON.stringify({ event: 'uts_feed.head.timed_out', feed: timedOutFeed });
      if (level === 'warn') console.warn(line);
      else console.error(line);
    }
  };
  const order = readOrder(state, Date.now());
  const attempts: HeadAttempt[] = [];
  let next = 0;
  let hedgePending = true;
  const launchNext = (): boolean => {
    const feed = order[next];
    if (feed === undefined) return false;
    // A healthy pair shares one 1,700 ms window: the primary stays eligible until the hedge's
    // 1,400 ms cap lands, while a skipped peer keeps the primary at 1,400 ms so the sequential
    // fallback still fits inside the slot's remaining budget.
    let timeoutMs =
      next === 0 && order[1] !== undefined && isHealthyFeed(state, order[1], Date.now())
        ? FEED_HEAD_HEDGE_DELAY_MS + FEED_HEAD_TIMEOUT_MS
        : FEED_HEAD_TIMEOUT_MS;
    if (deadline !== undefined) {
      const budget = deadline - Date.now() - HTTPS_READ_OVERHEAD_MS;
      if (budget <= 0) return false;
      timeoutMs = Math.min(timeoutMs, budget);
    }
    next += 1;
    // Only a caller that asked for the list passes `{ list: true }`: an older mint Worker
    // ignores the extra argument and answers head-only, and a newer one then sends the list
    // its head covers. Either way the caller falls back to `serveList` when no list arrived.
    attempts.push({
      feed,
      pending: timedRpcCall(
        () =>
          callWithFeedRpcProof(config, { entrypoint: 'FeedReads', method: 'head' }, (...auth) =>
            reads.head(feed, withList ? { list: true } : undefined, ...auth)
          ),
        FeedReadsHeadSchema,
        timeoutMs,
        'uts_feed.head',
        { context: { feed }, timeoutLogLevel: 'none' }
      ),
    });
    return true;
  };
  const settle = async (feed: number, timed: TimedRpcResult<FeedReadsHead>) => {
    if (timed.status === 'timed_out') timedOut.push(feed);
    const answer = timed.status === 'ok' ? timed.data : null;
    const now = Date.now();
    if (answer?.status === 'ok' && servable(answer.issuedAt, now)) {
      state.failedAt[feed] = null;
      logTimedOut('warn');
      if (answer.list === undefined) return answer;
      // The same integrity check `serveList` runs on a list read: the bytes must hash to the
      // head's `list_hash` before they are trusted, cached or served. A mismatch drops the
      // list (the head still answers) and the caller reads the list separately.
      const { list: listText, ...headOnly } = answer;
      // UTF-8 byte length is always >= UTF-16 code-unit length, so reject an obviously over-cap
      // list before allocating and encoding its UTF-8 bytes.
      if (listText.length > HTTPS_MAX_HELD_LIST_BYTES) {
        console.error(JSON.stringify({ event: 'uts_feed.head.list_too_large', feed }));
        return headOnly;
      }
      const bytes = encodeUtf8(listText);
      if (
        bytes.byteLength <= HTTPS_MAX_HELD_LIST_BYTES &&
        (await feedListHash(bytes)) === answer.listHash
      ) {
        return { ...headOnly, listBytes: bytes };
      }
      console.error(
        JSON.stringify({
          event:
            bytes.byteLength > HTTPS_MAX_HELD_LIST_BYTES
              ? 'uts_feed.head.list_too_large'
              : 'uts_feed.head.list_hash_mismatch',
          feed,
        })
      );
      return headOnly;
    }
    if (answer?.status === 'ok') {
      console.error(
        JSON.stringify({ event: 'uts_feed.head.stale', feed, issuedAt: answer.issuedAt })
      );
    }
    if (answer?.status === 'misconfigured' || answer?.status === 'refused') {
      console.error(
        JSON.stringify({ event: 'uts_feed.head.misconfigured', feed, status: answer.status })
      );
      misconfigured += 1;
    }
    state.failedAt[feed] = now;
    return undefined;
  };
  /** Handles a losing object after the other answered, so its timeout is still observed. */
  const detach = () => {
    for (const attempt of attempts.splice(0)) {
      const work = attempt.pending
        .then(async timed => {
          await settle(attempt.feed, timed);
          logTimedOut('warn');
        })
        .catch(() => {
          state.failedAt[attempt.feed] = Date.now();
        });
      if (ctx !== undefined) ctx.waitUntil(work);
      else void work;
    }
  };
  if (order.length > 0 && !launchNext()) {
    logTimedOut('error');
    return UNAVAILABLE;
  }
  while (attempts.length > 0) {
    let settled: { attempt: HeadAttempt; timed: TimedRpcResult<FeedReadsHead> };
    const nextFeed = order[next];
    if (
      attempts.length === 1 &&
      nextFeed !== undefined &&
      hedgePending &&
      isHealthyFeed(state, nextFeed, Date.now())
    ) {
      const hedged = Promise.withResolvers<typeof HEDGE_ELAPSED>();
      const timer = setTimeout(() => hedged.resolve(HEDGE_ELAPSED), FEED_HEAD_HEDGE_DELAY_MS);
      try {
        const first = attempts[0];
        if (first === undefined) break;
        const outcome = await Promise.race([
          first.pending.then(timed => ({ attempt: first, timed })),
          hedged.promise,
        ]);
        if (outcome === HEDGE_ELAPSED) {
          if (!isHealthyFeed(state, nextFeed, Date.now()) || !launchNext()) hedgePending = false;
          continue;
        }
        settled = outcome;
      } finally {
        clearTimeout(timer);
      }
    } else {
      settled = await Promise.race(
        attempts.map(attempt => attempt.pending.then(timed => ({ attempt, timed })))
      );
    }
    const index = attempts.indexOf(settled.attempt);
    if (index !== -1) attempts.splice(index, 1);
    const result = await settle(settled.attempt.feed, settled.timed);
    if (result !== undefined) {
      detach();
      return result;
    }
    if (attempts.length === 0 && next < order.length && !launchNext()) {
      logTimedOut('error');
      return UNAVAILABLE;
    }
  }
  logTimedOut('error');
  return misconfigured === order.length ? { status: 'misconfigured' } : UNAVAILABLE;
}

/** One head fill: objects, then the isolate-local L1 copy; heads are never zone-cached. */
async function fillHead(
  reads: FeedReadsBinding,
  config: FeedConfig,
  ctx: ExecutionContext,
  https: HttpsReadOptions | undefined,
  deadline?: number,
  withList = false
): Promise<HeadRead> {
  const result = await headFromObjects(reads, config, deadline, withList, ctx);
  if (result.status === 'ok' && result.listBytes !== undefined) {
    // The verified list beside the head: cache it exactly as a `serveList` fill does, so the
    // next list read for this hash answers from cache without another object call.
    cacheVerifiedList(
      config,
      result.listHash,
      result.listBytes,
      feedCacheKey(config, `list/${result.listHash}`),
      ctx
    );
  }
  if (result.status === 'ok') {
    const putAt = Date.now();
    rememberHead(config, {
      head: result.head,
      listHash: result.listHash,
      issuedAt: result.issuedAt,
      putAt,
    });
    // Heads are deliberately not zone-cached: a zone-cache entry's integrity cannot be
    // authenticated here, and its key would have to rely on the deployment id as a secret.
    // The isolate L1 copy above still serves the 5-second window per isolate.
  }
  return result;
}

/**
 * The current head: the isolate-local L1 copy while inside its 5-second cache life, otherwise a
 * read of the feed objects, then remembered in isolate L1 for 5 seconds. Heads are never read
 * from or written to the data-center zone cache. With `options.list === true` a cache miss also
 * asks the object for the list beside the head (one round trip for a cold bootstrap); cache
 * hits answer head-only, and the caller reads the list separately, exactly as a caller against
 * an older mint Worker does.
 */
export async function serveHead(
  reads: FeedReadsBinding,
  config: FeedConfig,
  ctx: ExecutionContext,
  https?: HttpsReadOptions,
  options?: { list?: boolean; owner?: string }
): Promise<HeadRead> {
  if (config.feedRpcKey.status === 'misconfigured') return UNAVAILABLE;
  const now = Date.now();
  const held = headL1Get(config, now);
  if (held !== null) {
    return { status: 'ok', head: held.head, listHash: held.listHash, issuedAt: held.issuedAt };
  }
  // No zone-cache head read: see `fillHead`. The isolate copy is the only cached head.
  const read = (deadline?: number) =>
    fillHead(reads, config, ctx, https, deadline, options?.list === true);
  const result =
    https === undefined
      ? await coalesceRead(
          rpcStateFor(config).head,
          'head',
          1,
          ctx,
          async () => true,
          read,
          options?.owner
        )
      : await coalesceRead(
          httpsStateFor(config).head,
          'head',
          1,
          ctx,
          () => allowHttpsFill(config, https),
          read,
          https.workload
        );
  return result.status === 'ok' && !servable(result.issuedAt, Date.now()) ? UNAVAILABLE : result;
}

/**
 * The list with hash `listHash`: one batched list read of that single hash, so single and batched
 * reads share one owner for the isolate copy, the data center cache, failover and verification.
 * `not_found` only when every object answered that it holds no such list.
 */
export async function serveList(
  reads: FeedReadsBinding,
  config: FeedConfig,
  listHash: unknown,
  ctx: ExecutionContext,
  https?: HttpsReadOptions,
  owner?: string
): Promise<ListRead> {
  if (config.feedRpcKey.status === 'misconfigured') return UNAVAILABLE;
  const hash = FeedListHashSchema.safeParse(listHash);
  if (!hash.success) return { status: 'not_found' };
  const read = await serveLists(reads, config, [hash.data], ctx, https, owner);
  if (read.status === 'too_large') return UNAVAILABLE;
  if (read.status !== 'ok') return read;
  return read.lists[0] ?? UNAVAILABLE;
}

/** Keeps a hash-verified list in the isolate copy and schedules the data center cache write. */
function cacheVerifiedList(
  config: FeedConfig,
  hash: string,
  bytes: Uint8Array<ArrayBuffer>,
  key: Request,
  ctx: ExecutionContext
): void {
  listL1Put(listL1Key(config, hash), bytes);
  ctx.waitUntil(
    caches.default.put(
      key,
      new Response(bytes, {
        headers: { 'Cache-Control': `max-age=${FEED_LIST_CACHE_SECONDS}` },
      })
    )
  );
}

/**
 * The answer of one batched list read: `ok` carries one entry per requested hash in request
 * order (`not_found` only for a hash every feed object holds no list for), or the call fails as a
 * whole into `unavailable` / `misconfigured`.
 */
export type ListsRead =
  | {
      status: 'ok';
      lists: readonly (
        | { status: 'ok'; bytes: Uint8Array<ArrayBuffer> }
        | { status: 'not_found' }
      )[];
    }
  | FeedUnavailable
  | { status: 'misconfigured' }
  | { status: 'too_large' };

/** Signals that collecting batched list bytes reached the batch byte budget. */
const LISTS_TOO_LARGE = Symbol('lists-too-large');

/** Bytes still available while collecting one batched request's distinct list results. */
type ListByteBudget = { remaining: number };

/**
 * The lists named by `listHashes`, answered together with one entry per hash in request order.
 * Each hash resolves from the isolate copy, the data center's cache when its bytes still hash to
 * the name, or the feed objects; every returned list is verified against its hash. All misses of
 * one call share at most one feed-object list RPC per object, so a full sharded refresh costs at
 * most two object RPCs instead of one per changed shard.
 */
export async function serveLists(
  reads: FeedReadsBinding,
  config: FeedConfig,
  listHashes: readonly string[],
  ctx: ExecutionContext,
  https?: HttpsReadOptions,
  owner?: string
): Promise<ListsRead> {
  if (config.feedRpcKey.status === 'misconfigured') return UNAVAILABLE;
  const parsed = listHashes.map(listHash => FeedListHashSchema.safeParse(listHash));
  const unique: string[] = [];
  for (const hash of parsed) {
    if (!hash.success || unique.includes(hash.data)) continue;
    unique.push(hash.data);
  }
  const batch = parsed.length > 1;
  const budget: ListByteBudget | undefined = batch
    ? { remaining: FEED_LISTS_MAX_TOTAL_BYTES }
    : undefined;
  const outcomes = new Map<string, ListRead>();
  const pending: string[] = [];
  for (const hash of unique) {
    const held = listL1Get(listL1Key(config, hash));
    if (held !== null) {
      if (budget !== undefined) {
        budget.remaining -= held.byteLength;
        if (held.byteLength > UTS_FEED_LIST_BODY_LIMIT || budget.remaining < 0) {
          return { status: 'too_large' };
        }
      }
      outcomes.set(hash, { status: 'ok', bytes: held });
    } else pending.push(hash);
  }
  if (pending.length > 0) {
    const slots = (https === undefined ? rpcStateFor(config) : httpsStateFor(config)).lists;
    const resolved = await coalesceLists(
      slots,
      pending,
      HTTPS_LIST_SLOTS,
      ctx,
      https === undefined ? owner : https.workload,
      budget,
      async (hashes, deadline, readBudget) =>
        await listsFromCacheOrObjects(reads, config, hashes, ctx, https, deadline, readBudget)
    );
    if (!(resolved instanceof Map)) return resolved;
    for (const [hash, outcome] of resolved) outcomes.set(hash, outcome);
  }
  const lists: Array<{ status: 'ok'; bytes: Uint8Array<ArrayBuffer> } | { status: 'not_found' }> =
    [];
  let totalBytes = 0;
  let unavailable: FeedUnavailable | null = null;
  let misconfigured = false;
  for (const hash of parsed) {
    if (!hash.success) {
      lists.push({ status: 'not_found' });
      continue;
    }
    const outcome = outcomes.get(hash.data);
    if (outcome?.status === 'ok' || outcome?.status === 'not_found') {
      if (outcome.status === 'ok' && batch) {
        totalBytes += outcome.bytes.byteLength;
        if (
          outcome.bytes.byteLength > UTS_FEED_LIST_BODY_LIMIT ||
          totalBytes > FEED_LISTS_MAX_TOTAL_BYTES
        ) {
          return { status: 'too_large' };
        }
      }
      lists.push(outcome);
    } else if (outcome?.status === 'misconfigured') {
      misconfigured = true;
    } else {
      unavailable ??= outcome ?? UNAVAILABLE;
    }
  }
  if (unavailable !== null) return unavailable;
  if (misconfigured) return { status: 'misconfigured' };
  return { status: 'ok', lists };
}

type ListSlots = Map<string, ReadSlot<ListRead>>;

/**
 * Joins concurrent requests for the same hashes: an active fill's slot is waited on rather than
 * repeated, and a completed result is reused for `HTTPS_RESULT_MS`. Misses this call owns reserve
 * one slot per hash synchronously before awaiting, then fill together in one batched read.
 */
async function coalesceLists(
  slots: ListSlots,
  hashes: readonly string[],
  maxSlots: number,
  ctx: ExecutionContext,
  workload: string | undefined,
  budget: ListByteBudget | undefined,
  read: (
    hashes: readonly string[],
    deadline: number,
    budget: ListByteBudget | undefined
  ) => Promise<Map<string, ListRead> | typeof ADMISSION_DENIED | typeof LISTS_TOO_LARGE>
): Promise<Map<string, ListRead> | FeedUnavailable | { status: 'too_large' }> {
  const outcomes = new Map<string, ListRead>();
  let pending = [...hashes];
  for (let attempt = 0; attempt < 4 && pending.length > 0; attempt += 1) {
    const now = Date.now();
    const waiting: Array<{ hash: string; slot: ReadSlot<ListRead> }> = [];
    const owned: string[] = [];
    for (const hash of pending) {
      const held = slots.get(hash);
      const result = held?.result;
      if (
        result !== undefined &&
        now < result.until &&
        (result.value.status === 'ok' || result.value.status === 'not_found')
      ) {
        outcomes.set(hash, result.value);
        continue;
      }
      if (
        held !== undefined &&
        !held.abandoned &&
        held.result === undefined &&
        now < held.deadline
      ) {
        waiting.push({ hash, slot: held });
        continue;
      }
      owned.push(hash);
    }
    let fill: Promise<void> | null = null;
    let tooLarge = false;
    if (owned.length > 0) {
      const reserved = reserveListSlots(slots, owned, maxSlots, workload, now);
      if (reserved === null) return UPSTREAM_BUSY;
      const deadline = now + HTTPS_READ_DEADLINE_MS;
      fill = (async () => {
        try {
          const readOutcomes = await read(owned, deadline, budget);
          if (readOutcomes === LISTS_TOO_LARGE) {
            for (const hash of owned) {
              const slot = reserved.get(hash);
              if (slot !== undefined) abandonSlot(slots, hash, slot);
            }
            tooLarge = true;
            return;
          }
          const completedAt = Date.now();
          for (const hash of owned) {
            const slot = reserved.get(hash);
            if (slot === undefined) continue;
            if (readOutcomes === ADMISSION_DENIED) {
              abandonSlot(slots, hash, slot);
              outcomes.set(hash, UPSTREAM_BUSY);
              continue;
            }
            const value = readOutcomes.get(hash) ?? UNAVAILABLE;
            completeSlot(slots, hash, slot, value, completedAt);
            outcomes.set(hash, value);
          }
          if (readOutcomes !== ADMISSION_DENIED) pruneCompletedSlots(slots, completedAt);
        } catch (error) {
          console.error(
            JSON.stringify({
              event: 'uts_feed.lists.fill_failed',
              count: owned.length,
              error: error instanceof Error ? error.name : typeof error,
            })
          );
          for (const hash of owned) {
            const slot = reserved.get(hash);
            if (slot === undefined) continue;
            abandonSlot(slots, hash, slot);
            outcomes.set(hash, UNAVAILABLE);
          }
        }
      })();
      ctx.waitUntil(fill);
    }
    const waits = Promise.all(
      waiting.map(async ({ hash, slot }) => ({ hash, result: await waitForHttpsRead(slot) }))
    );
    if (fill !== null) await fill;
    if (tooLarge) {
      void waits.catch(() => undefined);
      return { status: 'too_large' };
    }
    const waited = await waits;
    const retry: string[] = [];
    for (const { hash, result } of waited) {
      if (typeof result === 'symbol') retry.push(hash);
      else outcomes.set(hash, result);
    }
    pending = retry;
  }
  for (const hash of hashes) {
    if (!outcomes.has(hash)) outcomes.set(hash, UPSTREAM_BUSY);
  }
  return outcomes;
}

/**
 * Reserves one fill slot per owned hash, enforcing the shared pool, the per-workload occupancy
 * cap and evicting completed entries (oldest first) the same way a single list fill does.
 */
function reserveListSlots(
  slots: ListSlots,
  hashes: readonly string[],
  maxSlots: number,
  workload: string | undefined,
  now: number
): ListSlots | null {
  const owned = new Set(hashes);
  const fits = () => slots.size + hashes.filter(hash => !slots.has(hash)).length <= maxSlots;
  if (!fits()) {
    pruneCompletedSlots(slots, now);
    if (!evictCompletedUntil(slots, owned, fits)) return null;
  }
  if (
    workload !== undefined &&
    activeSlotsForWorkload(slots, workload, now) + hashes.length > MAX_LIST_SLOTS_PER_WORKLOAD
  ) {
    return null;
  }
  const reserved: ListSlots = new Map();
  for (const hash of hashes) {
    const slot: ReadSlot<ListRead> = { deadline: now + HTTPS_READ_DEADLINE_MS, workload };
    slots.delete(hash);
    slots.set(hash, slot);
    reserved.set(hash, slot);
  }
  return reserved;
}

/**
 * Bounded concurrent zone-cache match lookups per batch, below Workers' six simultaneous
 * open-connection limit. Response bodies are still buffered and verified one at a time.
 */
const ZONE_CACHE_MATCH_CONCURRENCY = 4;
const PROBE_TIMED_OUT = Symbol('zone-cache-probe-timed-out');

/** One unverified zone-cache lookup whose body a late completion must cancel itself. */
async function matchZoneCacheList(
  config: FeedConfig,
  hash: string,
  signal: AbortSignal
): Promise<Response | undefined> {
  const cached = await caches.default.match(feedCacheKey(config, `list/${hash}`));
  if (cached === undefined) return undefined;
  if (signal.aborted) {
    void cached.body?.cancel().catch(() => undefined);
    return undefined;
  }
  return cached;
}

/** Reads and verifies one matched zone-cache response body; failures answer null. */
async function verifyZoneCacheList(
  hash: string,
  cached: Response,
  cap: number,
  signal: AbortSignal
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (signal.aborted) {
    void cached.body?.cancel().catch(() => undefined);
    return null;
  }
  try {
    const bytes = await readCapped(cached, cap, signal);
    if (signal.aborted) return null;
    return (await feedListHash(bytes)) === hash ? bytes : null;
  } catch {
    return null;
  }
}

type ZoneCacheProbe = {
  found: Map<string, Uint8Array<ArrayBuffer>>;
  misses: string[];
  /** A verification that outlived the probe deadline and still holds its body bytes. */
  abandoned: Promise<unknown> | undefined;
};

/**
 * Probes the zone cache for one batch under a single deadline: up to
 * `ZONE_CACHE_MATCH_CONCURRENCY` matches float ahead, while response bodies are buffered,
 * capped and verified serially in request order. Every unconsumed or late-resolving response
 * body is cancelled on timeout, budget exhaustion or error.
 */
async function probeZoneCacheLists(
  config: FeedConfig,
  hashes: readonly string[],
  budget: ListByteBudget | undefined,
  probeDeadline: number
): Promise<ZoneCacheProbe | typeof LISTS_TOO_LARGE> {
  const found = new Map<string, Uint8Array<ArrayBuffer>>();
  const misses = new Set(hashes);
  const timeoutMs = probeDeadline - Date.now();
  if (timeoutMs <= 0) return { found, misses: [...misses], abandoned: undefined };

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<typeof PROBE_TIMED_OUT>(resolve => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(PROBE_TIMED_OUT);
    }, timeoutMs);
  });
  const unconsumed = new Set<Response>();
  const matchPromises: Array<Promise<Response | undefined>> = [];
  let nextMatch = 0;
  let abandoned: Promise<unknown> | undefined;

  const cancelResponse = (response: Response | undefined): void => {
    if (response?.body == null) return;
    void response.body.cancel().catch(() => undefined);
  };

  const startMatch = (index: number): Promise<Response | undefined> => {
    const existing = matchPromises[index];
    if (existing !== undefined) return existing;
    const hash = hashes[index];
    if (hash === undefined) return Promise.resolve(undefined);
    const promise = matchZoneCacheList(config, hash, controller.signal)
      .then(response => {
        if (response === undefined) return undefined;
        if (controller.signal.aborted) {
          cancelResponse(response);
          return undefined;
        }
        unconsumed.add(response);
        return response;
      })
      .catch(() => undefined);
    matchPromises[index] = promise;
    return promise;
  };

  const fillWindow = (index: number): void => {
    while (nextMatch < hashes.length && nextMatch < index + ZONE_CACHE_MATCH_CONCURRENCY) {
      void startMatch(nextMatch);
      nextMatch += 1;
    }
  };

  try {
    for (let index = 0; index < hashes.length; index += 1) {
      if (controller.signal.aborted || Date.now() >= probeDeadline) break;
      const hash = hashes[index];
      if (hash === undefined) continue;
      const cap =
        budget === undefined
          ? UTS_FEED_LIST_BODY_LIMIT
          : Math.min(UTS_FEED_LIST_BODY_LIMIT, budget.remaining);
      if (cap <= 0) return LISTS_TOO_LARGE;
      fillWindow(index);
      const matchPromise = matchPromises[index];
      if (matchPromise === undefined) continue;
      const matched = await Promise.race([matchPromise, timedOut]);
      if (matched === PROBE_TIMED_OUT) break;
      if (matched === undefined) continue;
      const cached = matched;
      unconsumed.delete(cached);
      const verification = verifyZoneCacheList(hash, cached, cap, controller.signal);
      const verified = await Promise.race([verification, timedOut]);
      if (verified === PROBE_TIMED_OUT) {
        abandoned = verification;
        break;
      }
      if (verified === null) continue;
      if (budget !== undefined) {
        if (
          verified.byteLength > UTS_FEED_LIST_BODY_LIMIT ||
          verified.byteLength > budget.remaining
        ) {
          return LISTS_TOO_LARGE;
        }
        budget.remaining -= verified.byteLength;
      }
      listL1Put(listL1Key(config, hash), verified);
      found.set(hash, verified);
      misses.delete(hash);
    }
    return { found, misses: [...misses], abandoned };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    controller.abort();
    for (const response of unconsumed) cancelResponse(response);
    unconsumed.clear();
    matchPromises.length = 0;
  }
}

async function listsFromCacheOrObjects(
  reads: FeedReadsBinding,
  config: FeedConfig,
  hashes: readonly string[],
  ctx: ExecutionContext,
  https: HttpsReadOptions | undefined,
  deadline: number,
  budget: ListByteBudget | undefined
): Promise<Map<string, ListRead> | typeof ADMISSION_DENIED | typeof LISTS_TOO_LARGE> {
  const outcomes = new Map<string, ListRead>();
  let misses = [...hashes];
  // Zone-cache validation runs under the same single unverified-cache slot as a single list
  // read; a hit never spends upstream fill admission or a feed-object call. A batched read caps
  // each cache body by the remaining batch budget before buffering it.
  if (zoneCacheListReadsInFlight < MAX_CONCURRENT_ZONE_CACHE_LIST_READS) {
    zoneCacheListReadsInFlight += 1;
    let releaseSlotImmediately = true;
    const releaseSlot = (): void => {
      zoneCacheListReadsInFlight -= 1;
    };
    try {
      // Keep enough of the fill deadline for both feed-object attempts, even when cache probes
      // are slow: after this cutoff the remaining hashes go straight to the objects.
      const probeDeadline =
        deadline - UTS_FEED_COUNT * FEED_OBJECT_TIMEOUT_MS - ZONE_CACHE_PROBE_MARGIN_MS;
      const probed = await probeZoneCacheLists(config, hashes, budget, probeDeadline);
      if (probed === LISTS_TOO_LARGE) return LISTS_TOO_LARGE;
      if (probed.abandoned !== undefined) {
        const abandoned = probed.abandoned;
        releaseSlotImmediately = false;
        void abandoned.catch(() => undefined).finally(releaseSlot);
      }
      for (const [hash, bytes] of probed.found) {
        outcomes.set(hash, { status: 'ok', bytes });
      }
      misses = probed.misses;
    } finally {
      if (releaseSlotImmediately) releaseSlot();
    }
  }
  if (misses.length === 0) return outcomes;
  if (https !== undefined && !(await allowHttpsFill(config, https))) {
    return ADMISSION_DENIED;
  }
  const fromObjects = await listsFromObjects(reads, config, misses, ctx, deadline, budget);
  if (fromObjects === LISTS_TOO_LARGE) return LISTS_TOO_LARGE;
  for (const [hash, value] of fromObjects) outcomes.set(hash, value);
  return outcomes;
}

/**
 * One feed object's list read for `requested`: a single hash uses the single-list RPC so a
 * one-hash miss keeps that wire path, and two or more hashes use one batched `reads.lists` call.
 * Both answers normalize to the batch entry shape; a failed or invalid call is `null`.
 */
async function readListsFromObject(
  reads: FeedReadsBinding,
  config: FeedConfig,
  feed: number,
  requested: readonly string[]
): Promise<{ answer: FeedReadsLists | null; timedOut: boolean }> {
  const only = requested.length === 1 ? requested[0] : undefined;
  if (only === undefined) {
    const timed = await timedRpcCall(
      () =>
        callWithFeedRpcProof(config, { entrypoint: 'FeedReads', method: 'lists' }, (...auth) =>
          reads.lists(feed, requested, ...auth)
        ),
      FeedReadsListsSchema,
      FEED_OBJECT_TIMEOUT_MS,
      'uts_feed.list',
      { context: { feed }, timeoutLogLevel: 'none' }
    );
    return {
      answer: timed.status === 'ok' ? timed.data : null,
      timedOut: timed.status === 'timed_out',
    };
  }
  const timed = await timedRpcCall(
    () =>
      callWithFeedRpcProof(config, { entrypoint: 'FeedReads', method: 'list' }, (...auth) =>
        reads.list(feed, only, ...auth)
      ),
    FeedReadsListSchema,
    FEED_OBJECT_TIMEOUT_MS,
    'uts_feed.list',
    { context: { feed }, timeoutLogLevel: 'none' }
  );
  if (timed.status !== 'ok') {
    return { answer: null, timedOut: timed.status === 'timed_out' };
  }
  const answer = timed.data;
  if (answer.status === 'not_found') {
    return { answer: { status: 'ok', lists: [{ status: 'not_found' }] }, timedOut: false };
  }
  if (answer.status !== 'ok') return { answer, timedOut: false };
  return { answer: { status: 'ok', lists: [answer] }, timedOut: false };
}

/**
 * Reads the unresolved hashes from the feed objects: one list call per object that still has a
 * chance to answer, with the same fail-over order, failure skip, hash verification and per-hash
 * `not_found` semantics for both single and batched reads.
 */
async function listsFromObjects(
  reads: FeedReadsBinding,
  config: FeedConfig,
  hashes: readonly string[],
  ctx: ExecutionContext,
  deadline?: number,
  budget?: ListByteBudget
): Promise<Map<string, ListRead> | typeof LISTS_TOO_LARGE> {
  const state = failuresFor(config.environment);
  const order = readOrder(state, Date.now());
  const outcomes = new Map<string, ListRead>();
  let remaining = [...hashes];
  const timedOut: number[] = [];
  const logTimedOut = (level: 'warn' | 'error') => {
    for (const timedOutFeed of timedOut.splice(0)) {
      const line = JSON.stringify({ event: 'uts_feed.list.timed_out', feed: timedOutFeed });
      if (level === 'warn') console.warn(line);
      else console.error(line);
    }
  };
  const allNotFound = new Set(remaining);
  const allMisconfigured = new Set(remaining);
  for (const feed of order) {
    if (remaining.length === 0) break;
    if (deadline !== undefined && Date.now() + FEED_OBJECT_TIMEOUT_MS > deadline) {
      for (const hash of remaining) {
        allNotFound.delete(hash);
        allMisconfigured.delete(hash);
      }
      break;
    }
    const requested = [...remaining];
    const read = await readListsFromObject(reads, config, feed, requested);
    const answer = read.answer;
    if (read.timedOut) timedOut.push(feed);
    if (answer?.status === 'ok') {
      if (answer.lists.length !== requested.length) {
        console.error(JSON.stringify({ event: 'uts_feed.list.invalid_answer', feed }));
        for (const hash of remaining) {
          allNotFound.delete(hash);
          allMisconfigured.delete(hash);
        }
        state.failedAt[feed] = Date.now();
        continue;
      }
      let verifiedAny = false;
      let failedAny = false;
      for (let index = 0; index < requested.length; index += 1) {
        const hash = requested[index];
        const entry = answer.lists[index];
        if (hash === undefined || entry === undefined) continue;
        if (entry.status === 'not_found') {
          allMisconfigured.delete(hash);
          continue;
        }
        if (budget !== undefined) {
          // Refuse over-budget batch content as a size refusal before encoding or caching it;
          // the feed object is healthy, not failed.
          if (
            entry.list.length > UTS_FEED_LIST_BODY_LIMIT ||
            entry.list.length > budget.remaining
          ) {
            logTimedOut('error');
            return LISTS_TOO_LARGE;
          }
        } else if (entry.list.length > UTS_FEED_LIST_BODY_LIMIT) {
          console.error(JSON.stringify({ event: 'uts_feed.list.too_large', feed }));
          allNotFound.delete(hash);
          allMisconfigured.delete(hash);
          failedAny = true;
          continue;
        }
        const bytes = encodeUtf8(entry.list);
        if (
          budget !== undefined &&
          (bytes.byteLength > UTS_FEED_LIST_BODY_LIMIT || bytes.byteLength > budget.remaining)
        ) {
          logTimedOut('error');
          return LISTS_TOO_LARGE;
        }
        if ((await feedListHash(bytes)) === hash) {
          if (budget !== undefined) budget.remaining -= bytes.byteLength;
          cacheVerifiedList(config, hash, bytes, feedCacheKey(config, `list/${hash}`), ctx);
          outcomes.set(hash, { status: 'ok', bytes });
          verifiedAny = true;
        } else {
          console.error(JSON.stringify({ event: 'uts_feed.list.hash_mismatch', feed }));
          allNotFound.delete(hash);
          allMisconfigured.delete(hash);
          failedAny = true;
        }
      }
      if (failedAny) state.failedAt[feed] = Date.now();
      else if (verifiedAny) state.failedAt[feed] = null;
    } else if (answer?.status === 'too_large') {
      logTimedOut('error');
      return LISTS_TOO_LARGE;
    } else if (answer?.status === 'misconfigured' || answer?.status === 'refused') {
      for (const hash of remaining) allNotFound.delete(hash);
      state.failedAt[feed] = Date.now();
    } else {
      for (const hash of remaining) {
        allNotFound.delete(hash);
        allMisconfigured.delete(hash);
      }
      state.failedAt[feed] = Date.now();
    }
    remaining = remaining.filter(hash => !outcomes.has(hash));
  }
  logTimedOut(remaining.length === 0 ? 'warn' : 'error');
  for (const hash of remaining) {
    if (allNotFound.has(hash)) outcomes.set(hash, { status: 'not_found' });
    else if (allMisconfigured.has(hash)) outcomes.set(hash, { status: 'misconfigured' });
    else outcomes.set(hash, UNAVAILABLE);
  }
  return outcomes;
}

/** Test seam: clears the state that a new isolate would not have, L1 copies included. */
export function resetFeedFailures(): void {
  failures = null;
  httpsState = undefined;
  rpcState = undefined;
  headL1 = null;
  listL1.clear();
  listL1Bytes = 0;
  zoneCacheListReadsInFlight = 0;
  encodedListL1.clear();
  encodedListL1Bytes = 0;
}
