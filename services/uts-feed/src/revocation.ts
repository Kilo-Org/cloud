import {
  FeedListHashSchema,
  FeedReadsHeadSchema,
  FeedReadsListSchema,
  UTS_FEED_COUNT,
  UTS_FEED_LIST_BODY_LIMIT,
  encodeBase64Url,
  feedListHash,
  readCapped,
  type FeedReadsBinding,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import type { FeedConfig } from './env';
import { callWithFeedRpcProof, timedRpcCall } from './rpc';

/**
 * The feed Worker's side of the revocation feed (design 5.6, "Reading"): it reads a head from the
 * first feed object that answers in time and serves it from each data center's cache for 5
 * seconds; it reads a list by its hash and keeps it in that cache once the bytes match the hash.
 */

/** A feed object gets this long to answer before the next one is read. */
export const FEED_OBJECT_TIMEOUT_MS = 1000;

/** A feed object that failed is skipped for this long, unless every object failed. */
export const FEED_FAILED_OBJECT_MS = 30 * 1000;

/** How long a data center's cache keeps the head. */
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
  const healthy = (feed: number) => {
    const failedAt = state.failedAt[feed] ?? null;
    return failedAt === null || now - failedAt >= FEED_FAILED_OBJECT_MS;
  };
  return [...all.filter(healthy), ...all.filter(feed => !healthy(feed))];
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

const HTTPS_READ_DEADLINE_MS = UTS_FEED_COUNT * FEED_OBJECT_TIMEOUT_MS + 500;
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

export function encodedListForHash(hash: string, bytes: Uint8Array<ArrayBuffer>): string {
  const held = encodedListL1.get(hash);
  if (held !== undefined) {
    encodedListL1.delete(hash);
    encodedListL1.set(hash, held);
    return held;
  }
  const encoded = encodeBase64Url(bytes);
  while (encodedListL1.size >= ENCODED_LIST_MAX_ENTRIES) {
    const [oldest] = encodedListL1.keys();
    if (oldest === undefined) break;
    encodedListL1.delete(oldest);
  }
  encodedListL1.set(hash, encoded);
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
      if (slots.size >= maxSlots) {
        // Never evict an active fill to admit a different hash.
        for (const [otherKey, other] of slots) {
          if (other.result !== undefined) {
            slots.delete(otherKey);
            break;
          }
        }
      }
      if (slots.size >= maxSlots) return UPSTREAM_BUSY;
    }
    if (workload !== undefined) {
      // Per-workload occupancy is decided BEFORE reserving from the shared pool.
      let heldByWorkload = 0;
      for (const other of slots.values()) {
        if (
          other.workload === workload &&
          other.result === undefined &&
          !other.abandoned &&
          now < other.deadline
        ) {
          heldByWorkload += 1;
        }
      }
      if (heldByWorkload >= MAX_LIST_SLOTS_PER_WORKLOAD) return UPSTREAM_BUSY;
    }
    // Reserve the slot synchronously before awaiting the limiter so concurrent misses coalesce.
    // Re-insert so `Map` iteration order stays oldest-first for completed-slot eviction.
    const slot: ReadSlot<T> = { deadline: now + HTTPS_READ_DEADLINE_MS, workload };
    slots.delete(key);
    slots.set(key, slot);
    const pending = (async () => {
      try {
        if (!(await admit())) {
          slot.abandoned = true;
          if (slots.get(key) === slot) slots.delete(key);
          return UPSTREAM_BUSY;
        }
        const value = await read(slot.deadline);
        if (value === ADMISSION_DENIED) {
          slot.abandoned = true;
          if (slots.get(key) === slot) slots.delete(key);
          return UPSTREAM_BUSY;
        }
        const completedAt = Date.now();
        slot.result = { value, until: completedAt + HTTPS_RESULT_MS };
        if (slots.get(key) === slot) {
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
        pruneCompletedSlots(slots, completedAt);
        return value;
      } catch {
        slot.abandoned = true;
        if (slots.get(key) === slot) slots.delete(key);
        return UNAVAILABLE;
      }
    })();
    ctx.waitUntil(pending);
    return await pending;
  }
  return UPSTREAM_BUSY;
}

async function headFromObjects(
  reads: FeedReadsBinding,
  config: FeedConfig,
  deadline?: number,
  withList = false
): Promise<HeadRead> {
  const state = failuresFor(config.environment);
  let misconfigured = 0;
  const timedOutFeeds: number[] = [];
  const logTimedOutFeeds = (timedOut: number[]): void => {
    for (const timedOutFeed of timedOut) {
      console.error(JSON.stringify({ event: 'uts_feed.head.timed_out', feed: timedOutFeed }));
    }
  };
  const order = readOrder(state, Date.now());
  for (const feed of order) {
    if (deadline !== undefined && Date.now() + FEED_OBJECT_TIMEOUT_MS > deadline) {
      logTimedOutFeeds(timedOutFeeds);
      return UNAVAILABLE;
    }
    // Only a caller that asked for the list passes `{ list: true }`: an older mint Worker
    // ignores the extra argument and answers head-only, and a newer one then sends the list
    // its head covers. Either way the caller falls back to `serveList` when no list arrived.
    const timed = await timedRpcCall(
      () =>
        callWithFeedRpcProof(config, { entrypoint: 'FeedReads', method: 'head' }, (...auth) =>
          reads.head(feed, withList ? { list: true } : undefined, ...auth)
        ),
      FeedReadsHeadSchema,
      FEED_OBJECT_TIMEOUT_MS,
      'uts_feed.head',
      { context: { feed }, logTimeout: false }
    );
    if (timed.status === 'timed_out') timedOutFeeds.push(feed);
    const answer = timed.status === 'ok' ? timed.data : null;
    const now = Date.now();
    if (answer?.status === 'ok' && servable(answer.issuedAt, now)) {
      // This shard recovered the read: a timed-out shard is an expected failover, not an outage.
      for (const timedOutFeed of timedOutFeeds) {
        console.warn(JSON.stringify({ event: 'uts_feed.head.timed_out', feed: timedOutFeed }));
      }
      state.failedAt[feed] = null;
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
  }
  logTimedOutFeeds(timedOutFeeds);
  return misconfigured === order.length ? { status: 'misconfigured' } : { status: 'unavailable' };
}

/** One head fill: objects, then the isolate copy and the data-center cache under this deployment. */
async function fillHead(
  reads: FeedReadsBinding,
  config: FeedConfig,
  ctx: ExecutionContext,
  https: HttpsReadOptions | undefined,
  deadline?: number,
  withList = false
): Promise<HeadRead> {
  const result = await headFromObjects(reads, config, deadline, withList);
  if (result.status === 'ok' && result.listBytes !== undefined) {
    // The verified list beside the head: cache it exactly as a `serveList` fill does, so the
    // next list read for this hash answers from cache without another object call.
    listL1Put(listL1Key(config, result.listHash), result.listBytes);
    ctx.waitUntil(
      caches.default.put(
        feedCacheKey(config, `list/${result.listHash}`),
        new Response(result.listBytes, {
          headers: { 'Cache-Control': `max-age=${FEED_LIST_CACHE_SECONDS}` },
        })
      )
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
 * The current head: the isolate's copy while inside its 5-second cache life, then the data
 * center's cached copy while it is servable, otherwise a read of the feed objects, cached for
 * 5 seconds. A cached entry's time and list hash are read from its payload, and its put time
 * from the header this deployment wrote with it. With `options.list === true` a cache miss
 * also asks the object for the list beside the head (one round trip for a cold bootstrap);
 * cache hits answer head-only, and the caller reads the list separately, exactly as a caller
 * against an older mint Worker does.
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
 * The list with hash `listHash`: the data center's cached bytes when they still match the hash,
 * otherwise a read of the feed objects, skipped ones last. An object's list is served and cached
 * only when its bytes hash to `listHash`. `not_found` only when every object answered that it holds
 * no such list.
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
  const l1Key = listL1Key(config, hash.data);
  const held = listL1Get(l1Key);
  if (held !== null) return { status: 'ok', bytes: held };
  const key = feedCacheKey(config, `list/${hash.data}`);
  const read = (deadline?: number) =>
    listFromCacheOrObjects(reads, config, hash.data, l1Key, key, ctx, https, deadline);
  if (https === undefined) {
    return await coalesceRead(
      rpcStateFor(config).lists,
      hash.data,
      HTTPS_LIST_SLOTS,
      ctx,
      async () => true,
      read,
      owner
    );
  }
  // Upstream fill admission is charged inside `listFromCacheOrObjects` only when the zone cache
  // cannot satisfy the read and an authoritative feed-object RPC is required.
  return await coalesceRead(
    httpsStateFor(config).lists,
    hash.data,
    HTTPS_LIST_SLOTS,
    ctx,
    async () => true,
    read,
    https.workload
  );
}

async function listFromCacheOrObjects(
  reads: FeedReadsBinding,
  config: FeedConfig,
  hash: string,
  l1Key: string,
  key: Request,
  ctx: ExecutionContext,
  https?: HttpsReadOptions,
  deadline?: number
): Promise<ListRead | typeof ADMISSION_DENIED> {
  // Zone-cache validation runs inside `coalesceRead` so same-hash misses share one fill, and
  // concurrent different-hash misses share a tight isolate-wide cap on unverified cache bytes;
  // when that cap is busy, skip the zone cache and go straight to authoritative feed objects.
  if (zoneCacheListReadsInFlight < MAX_CONCURRENT_ZONE_CACHE_LIST_READS) {
    zoneCacheListReadsInFlight += 1;
    try {
      const cached = await caches.default.match(key);
      if (cached !== undefined) {
        const bytes = await readCapped(cached, UTS_FEED_LIST_BODY_LIMIT);
        if ((await feedListHash(bytes)) === hash) {
          // The same bytes are cached in the isolate and served: their hash is verified above,
          // and no caller mutates a verified list, so no copy is made for either store.
          listL1Put(l1Key, bytes);
          return { status: 'ok', bytes };
        }
      }
    } catch {
      // Oversized or malformed zone-cache entry: fall through to authoritative feed objects.
    } finally {
      zoneCacheListReadsInFlight -= 1;
    }
  }
  if (https !== undefined && !(await allowHttpsFill(config, https))) {
    return ADMISSION_DENIED;
  }
  return await listFromObjects(reads, config, hash, key, ctx, deadline);
}

async function listFromObjects(
  reads: FeedReadsBinding,
  config: FeedConfig,
  hash: string,
  key: Request,
  ctx: ExecutionContext,
  deadline?: number
): Promise<ListRead> {
  const state = failuresFor(config.environment);
  const timedOutFeeds: number[] = [];
  const logTimedOutFeeds = (timedOut: number[]): void => {
    for (const timedOutFeed of timedOut) {
      console.error(JSON.stringify({ event: 'uts_feed.list.timed_out', feed: timedOutFeed }));
    }
  };
  const order = readOrder(state, Date.now());
  let notFound = 0;
  let misconfigured = 0;
  for (const feed of order) {
    if (deadline !== undefined && Date.now() + FEED_OBJECT_TIMEOUT_MS > deadline) {
      logTimedOutFeeds(timedOutFeeds);
      return UNAVAILABLE;
    }
    const timed = await timedRpcCall(
      () =>
        callWithFeedRpcProof(config, { entrypoint: 'FeedReads', method: 'list' }, (...auth) =>
          reads.list(feed, hash, ...auth)
        ),
      FeedReadsListSchema,
      FEED_OBJECT_TIMEOUT_MS,
      'uts_feed.list',
      { context: { feed }, logTimeout: false }
    );
    if (timed.status === 'timed_out') timedOutFeeds.push(feed);
    const answer = timed.status === 'ok' ? timed.data : null;
    if (answer?.status === 'ok') {
      // Reject an over-limit list before encoding or hashing it; UTF-8 byte length is
      // always >= UTF-16 code-unit length. The wire schema already caps the string,
      // so this guards the encode even if a caller bypasses that parse.
      if (answer.list.length > UTS_FEED_LIST_BODY_LIMIT) {
        console.error(JSON.stringify({ event: 'uts_feed.list.too_large', feed }));
        state.failedAt[feed] = Date.now();
        continue;
      }
      // `encodeUtf8` narrows the TextEncoder output's ArrayBuffer without copying;
      // the same bytes are cached in the isolate and served, with no copy for either.
      const bytes = encodeUtf8(answer.list);
      if ((await feedListHash(bytes)) === hash) {
        listL1Put(listL1Key(config, hash), bytes);
        ctx.waitUntil(
          caches.default.put(
            key,
            new Response(bytes, {
              headers: { 'Cache-Control': `max-age=${FEED_LIST_CACHE_SECONDS}` },
            })
          )
        );
        // This shard recovered the read: a timed-out shard is an expected failover, not an outage.
        for (const timedOutFeed of timedOutFeeds) {
          console.warn(JSON.stringify({ event: 'uts_feed.list.timed_out', feed: timedOutFeed }));
        }
        state.failedAt[feed] = null;
        return { status: 'ok', bytes };
      }
      console.error(JSON.stringify({ event: 'uts_feed.list.hash_mismatch', feed }));
    } else if (answer?.status === 'not_found') {
      notFound += 1;
      continue;
    } else if (answer?.status === 'misconfigured' || answer?.status === 'refused') {
      misconfigured += 1;
    }
    state.failedAt[feed] = Date.now();
  }
  logTimedOutFeeds(timedOutFeeds);
  if (notFound === order.length) return { status: 'not_found' };
  return misconfigured === order.length ? { status: 'misconfigured' } : { status: 'unavailable' };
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
}
