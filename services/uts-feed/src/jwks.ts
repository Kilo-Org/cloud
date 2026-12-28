import {
  SignerKeysReadSchema,
  UTS_FEED_COUNT,
  UTS_SIGNER_COUNT,
  UTS_SIGNER_KEYS_HOLD_MS,
  type FeedKeysEntry,
  type SignerKeysAnswer,
  type SignerKeysBinding,
  type SignerKeysEntry,
  type UtsEnvironment,
  type UtsJwks,
  type UtsPublicJwk,
} from '@kilocode/uts-contracts';
import type { FeedConfig } from './env';
import { callWithFeedRpcProof, timedRpcCall } from './rpc';

/**
 * A set whose newest signer keys were read from their signer objects less than this long ago
 * serves with no new read. Past it, the first request starts one read in the background.
 */
export const KEY_SET_FRESH_MS = 10 * 1000;

/**
 * The oldest newest-signer-read a healthy feed Worker serves: past it, a request waits for the
 * read. It is the earlier 12 seconds plus the mint Worker's 5-second copy, so while the signer
 * reads succeed a signer key change reaches the key-set response within 17 seconds, and a
 * verifier within that plus its 5-minute `max-age` (design 5.6, 5.7).
 */
export const KEY_SET_MAX_SERVED_AGE_MS = 17 * 1000;

/**
 * An isolate starts a read at most once per this long, whatever the outcome, so it costs the mint
 * Worker at most one read per 10 seconds. A read gives up after this long (a later result is only
 * disposed), and a request waits at most this long for reads other requests started.
 */
export const KEY_SET_READ_GUARD_MS = 10 * 1000;

/**
 * No copy is shared between isolates. The Cache API is one cache per zone, shared by every Worker
 * on the zone, so a copy there could be written by another Worker; design 7 allows a shared cache
 * entry only under an HMAC from the workload's own secret bundle, which this Worker does not hold
 * yet. Each isolate reads on its own; requests inside one isolate share its read through `read`.
 */
const WAIT_STEP_MS = 5;
/** At most this many requests may wait on one origin fill in each waiter pool; excess answers retryable. */
export const KEY_SET_MAX_WAITERS = 64;

/** Trust-boundary pools for requests waiting on a key-set read. */
export type KeySetPool = 'public' | 'https' | 'rpc';

type WaiterMap = Map<symbol, number>;

function waiterPools(): Record<KeySetPool, WaiterMap> {
  return { public: new Map(), https: new Map(), rpc: new Map() };
}

export type KeySetFailure =
  /** The read failed or timed out, or every signer failed; a later read can succeed. */
  | { status: 'unavailable' }
  /**
   * A deploy error: the mint Worker does not answer this caller (`refused`), its key-set shard
   * refused to load (`shard_refused`), or the answer is not a valid signer-keys answer
   * (`invalid_answer`). `signer_refused` covers either key group when the set cannot be served and
   * the group has no live keys and at least one object in that group refused to load. A set
   * lacking every live signer key or every live feed-object key is also not servable and fails
   * the read here.
   */
  | {
      status: 'misconfigured';
      reason: 'refused' | 'shard_refused' | 'signer_refused' | 'invalid_answer';
    };

/**
 * `ageMs`: how long ago the newest keys in `body` were read from their signer object, the
 * response's `Age`. `oldestAgeMs`: the same for the oldest keys, which bounds the last-good hold.
 * `incompleteSigners`: the signers whose keys are not a fresh answer; sorted, empty when complete.
 */
export type KeySetRead =
  | {
      status: 'ok';
      /** The serialized set `http.ts` serves at `jwks_uri`; exact bytes, so a hash never shifts. */
      body: string;
      /** The same set as the object it was serialized from; no re-parse for RPC and bootstrap. */
      jwks: Record<string, unknown>;
      ageMs: number;
      oldestAgeMs: number;
      /** When the oldest keys were read, epoch ms: cache residence cannot make it younger. */
      oldestReadAt: number;
      incompleteSigners: number[];
    }
  | KeySetFailure;

type HeldSigner = { keys: UtsPublicJwk[]; readAt: number };

/** The key set of every signer and both feed objects held under 24 hours, serialized per change. */
type ServedSet = {
  body: string;
  jwks: Record<string, unknown>;
  oldestReadAt: number;
  newestReadAt: number;
  incompleteSigners: number[];
};

type ReadState =
  | { status: 'idle' }
  | { status: 'reading'; startedAt: number }
  | { status: 'succeeded'; startedAt: number }
  | { status: 'failed'; startedAt: number; failure: KeySetFailure };

/**
 * Isolate state, plain data only: a pending promise is never shared between requests, because
 * awaiting another request's I/O can hang once that request ends (design 7). A request that needs
 * a read another request started polls `read` instead. Each signer's and each feed object's keys
 * are held separately, with the time they were read from their object, so one failing object
 * leaves the others current. One state per environment, so no environment is served another's
 * keys.
 */
type FeedIsolate = {
  environment: UtsEnvironment;
  signers: ReadonlyArray<HeldSigner | null>;
  feeds: ReadonlyArray<HeldSigner | null>;
  evictedOidcKids: Map<string, number>;
  /** The signers the latest read carried no fresh keys for, plus those whose hold has ended. */
  incomplete: ReadonlySet<number>;
  /** `startedAt` of the newest read that wrote `incomplete`, so a late older read never clobbers it. */
  incompleteStartedAt: number;
  served: ServedSet | null;
  read: ReadState;
  /** Requests currently waiting on another request's fill, with their slot deadlines, per pool. */
  waiters: Record<KeySetPool, WaiterMap>;
};

let isolate: FeedIsolate | null = null;

type MintRead =
  | { status: 'answered'; answer: SignerKeysAnswer; receivedAt: number }
  | KeySetFailure;

/**
 * Reads every signer's and both feed objects' keys from the mint Worker's `SignerKeys`
 * entrypoint over the service binding. A call that has not answered after the read guard is a
 * failed read; its result, if it still lands while this context lives, is disposed. Feed keys
 * carry `uts-feed-` kids, token keys `uts-token-` kids, and the `ES384` keys of relying parties that
 * opted in `uts-oidc-` kids, in the same `keys` array.
 */
async function readFromMint(mint: SignerKeysBinding, config: FeedConfig): Promise<MintRead> {
  if (config.feedRpcKey.status === 'misconfigured') return { status: 'unavailable' };
  const timed = await timedRpcCall(
    () =>
      callWithFeedRpcProof(config, { entrypoint: 'SignerKeys', method: 'jwks' }, (...auth) =>
        mint.signerKeys({ feeds: true, oidcAlgs: true }, ...auth)
      ),
    SignerKeysReadSchema,
    KEY_SET_READ_GUARD_MS,
    'uts_feed.signer_keys'
  );
  if (timed.status === 'failed' || timed.status === 'timed_out') {
    return { status: 'unavailable' };
  }
  if (timed.status === 'invalid') {
    return { status: 'misconfigured', reason: 'invalid_answer' };
  }
  const parsed = timed.data;
  if (parsed.status === 'refused') {
    console.error(JSON.stringify({ event: 'uts_feed.signer_keys.refused' }));
    return { status: 'misconfigured', reason: 'refused' };
  }
  if (parsed.status === 'misconfigured') {
    console.error(JSON.stringify({ event: 'uts_feed.signer_keys.shard_refused' }));
    return { status: 'misconfigured', reason: 'shard_refused' };
  }
  const { answer } = parsed;
  const failed = [...answer.signers, ...(answer.feeds ?? [])].filter(
    entry => entry.status !== 'ok'
  );
  if (failed.length > 0) {
    console.error(JSON.stringify({ event: 'uts_feed.signer_keys.signers_failed', failed }));
  }
  return { status: 'answered', answer, receivedAt: Date.now() };
}

type HeldObjects = Pick<FeedIsolate, 'signers' | 'feeds'>;

/**
 * The set to serve from the held keys at `now`: the keys of every signer, then of every feed
 * object, read under 24 hours ago, in object order. A `kid` names its object, and each object's
 * keys come from one validated answer, so no `kid` repeats. An object past the hold drops out: a
 * signer's tokens, or a feed object's heads, then fail verification.
 *
 * A set with no live signer or no live feed object is no set: a verifier must keep its own last
 * good set rather than take one that verifies no token or no head, so the request answers 503 (or
 * 500). `Age` counts from the newest signer read only (design 5.7); feed keys count toward the
 * oldest age, which bounds every key. `incompleteSigners` names every signer whose keys are not a
 * fresh answer, whether its object failed or its hold ended.
 */
function servedSet(
  held: HeldObjects,
  now: number,
  incomplete: ReadonlySet<number>
): ServedSet | null {
  const isLive = (entry: HeldSigner | null): entry is HeldSigner =>
    entry !== null && now - entry.readAt < UTS_SIGNER_KEYS_HOLD_MS;
  const signers = held.signers.filter(isLive);
  const feeds = held.feeds.filter(isLive);
  const missing = {
    signers: held.signers.flatMap((entry, index) => (isLive(entry) ? [] : [index])),
    feeds: held.feeds.flatMap((entry, index) => (isLive(entry) ? [] : [index])),
  };
  if (missing.signers.length > 0 || missing.feeds.length > 0) {
    console.error(JSON.stringify({ event: 'uts_feed.key_set.signers_missing', ...missing }));
  }
  if (signers.length === 0 || feeds.length === 0) return null;
  const incompleteSigners = held.signers.flatMap((entry, index) =>
    isLive(entry) && !incomplete.has(index) ? [] : [index]
  );
  const live = [...signers, ...feeds];
  const jwks = { keys: live.flatMap(entry => entry.keys) } satisfies UtsJwks;
  return {
    body: JSON.stringify(jwks),
    jwks,
    oldestReadAt: Math.min(...live.map(entry => entry.readAt)),
    newestReadAt: Math.max(...signers.map(entry => entry.readAt)),
    incompleteSigners,
  };
}

/**
 * Takes each object's keys from the answer when they were read later than the keys held for it.
 * A read time later than the answer's arrival, from a clock ahead of this one, counts as the
 * arrival, so no keys can outlive their hold.
 */
function merge<Entry extends SignerKeysEntry | FeedKeysEntry>(
  current: ReadonlyArray<HeldSigner | null>,
  entries: readonly Entry[],
  indexOf: (entry: Entry) => number,
  receivedAt: number
): Array<HeldSigner | null> {
  const held = [...current];
  for (const entry of entries) {
    if (entry.status !== 'ok') continue;
    const readAt = Math.min(entry.readAt, receivedAt);
    const index = indexOf(entry);
    const previous = held[index] ?? null;
    if (previous === null || previous.readAt < readAt) held[index] = { keys: entry.keys, readAt };
  }
  return held;
}

/** `held` without the evicted kids; every entry keeps its token keys and its read time. */
function withoutEvicted(
  held: ReadonlyArray<HeldSigner | null>,
  evicted: ReadonlyMap<string, number>
): ReadonlyArray<HeldSigner | null> {
  if (evicted.size === 0) return held;
  return held.map(entry =>
    entry?.keys.some(key => evicted.has(key.kid)) === true
      ? { ...entry, keys: entry.keys.filter(key => !evicted.has(key.kid)) }
      : entry
  );
}

/**
 * Runs one read and records its outcome. Keys newer than those held replace them signer by
 * signer, so a read that finishes late changes nothing a newer read brought. A cold isolate holds
 * no keys of its own; the mint Worker's key-set shard answers a failing signer's last good keys
 * from its storage, also after the shard restarted, so a cold read during a signer outage still
 * builds the whole set while that signer's hold lasts.
 */
async function runRead(
  state: FeedIsolate,
  mint: SignerKeysBinding,
  config: FeedConfig,
  startedAt: number
): Promise<void> {
  const result = await readFromMint(mint, config);
  let outcome: ReadState;
  if (result.status === 'answered') {
    // An overlapping read or a shard that has not confirmed eviction can still list the key.
    const { evictedOidcKids } = state;
    for (const [kid, until] of evictedOidcKids) {
      if (until <= result.receivedAt) evictedOidcKids.delete(kid);
    }
    for (const kid of result.answer.evictedOidcKids ?? []) {
      evictedOidcKids.set(kid, result.receivedAt + UTS_SIGNER_KEYS_HOLD_MS);
    }
    state.signers = withoutEvicted(
      merge(state.signers, result.answer.signers, e => e.signer, result.receivedAt),
      evictedOidcKids
    );
    state.feeds = merge(state.feeds, result.answer.feeds ?? [], e => e.feed, result.receivedAt);
    // Every signer whose keys this answer does not carry from its own read: the answer's own
    // `incompleteSigners`, the signers whose keys it held from an earlier read, and every signer
    // that answered no keys. A mint Worker of an earlier release may name only the held ones, or
    // no failure at all, and a verifier must then answer 503 rather than unknown 401.
    // Versioned by `startedAt` so an older overlapping read finishing late never overwrites a
    // newer read's completeness markers.
    if (startedAt >= state.incompleteStartedAt) {
      state.incomplete = new Set([
        ...(result.answer.incompleteSigners ?? []),
        ...(result.answer.heldSigners ?? []),
        ...result.answer.signers.flatMap(entry => (entry.status === 'ok' ? [] : [entry.signer])),
      ]);
      state.incompleteStartedAt = startedAt;
    }
    const now = Date.now();
    state.served = servedSet(state, now, state.incomplete);
    if (state.served !== null) {
      outcome = { status: 'succeeded', startedAt };
    } else {
      // Classify deploy-error misconfiguration only within the key group that prevented the set
      // from being served: an unrelated misconfigured feed must not turn a transient all-signers
      // outage into a non-retryable 500 when another feed still holds live keys.
      const hasLive = (entries: ReadonlyArray<HeldSigner | null>) =>
        entries.some(entry => entry !== null && now - entry.readAt < UTS_SIGNER_KEYS_HOLD_MS);
      const signerRefused =
        !hasLive(state.signers) &&
        result.answer.signers.some(entry => entry.status === 'misconfigured');
      const feedRefused =
        !hasLive(state.feeds) &&
        (result.answer.feeds?.some(entry => entry.status === 'misconfigured') ?? false);
      const failure: KeySetFailure =
        signerRefused || feedRefused
          ? { status: 'misconfigured', reason: 'signer_refused' }
          : { status: 'unavailable' };
      outcome = { status: 'failed', startedAt, failure };
    }
  } else {
    // A failed whole-keyset read proves nothing fresh about any signer: held keys keep serving,
    // but every signer is incomplete until a later successful read replaces this set, so an
    // unknown kid answers retryable 503 rather than a destructive 401. Skip when an older read
    // finishes after a newer one or when no held set exists (avoids false `signers_missing` logs).
    if (startedAt >= state.incompleteStartedAt) {
      state.incomplete = new Set(Array.from({ length: UTS_SIGNER_COUNT }, (_, signer) => signer));
      state.incompleteStartedAt = startedAt;
      if (state.served !== null) {
        state.served = servedSet(state, Date.now(), state.incomplete);
      }
    }
    outcome = { status: 'failed', startedAt, failure: result };
  }
  if (state.read.status === 'reading' && state.read.startedAt === startedAt) state.read = outcome;
}

/**
 * Waits, without sharing a promise, while a read runs, until `deadline`. A read that replaces a
 * hung one keeps the wait going, so a waiter takes the newer read's result.
 */
async function waitForReads(state: FeedIsolate, deadline: number): Promise<void> {
  while (state.read.status === 'reading' && Date.now() < deadline) {
    await scheduler.wait(WAIT_STEP_MS);
  }
}

/** The set held at `now`, rebuilt without any object whose hold has ended. */
function servedFor(state: FeedIsolate, now: number): ServedSet | null {
  if (state.served === null || now - state.served.oldestReadAt < UTS_SIGNER_KEYS_HOLD_MS) {
    return state.served;
  }
  const live = (held: ReadonlyArray<HeldSigner | null>) =>
    held.map(entry =>
      entry !== null && now - entry.readAt < UTS_SIGNER_KEYS_HOLD_MS ? entry : null
    );
  state.signers = live(state.signers);
  state.feeds = live(state.feeds);
  state.served = servedSet(state, now, state.incomplete);
  return state.served;
}

function isolateFor(environment: UtsEnvironment): FeedIsolate {
  if (isolate === null || isolate.environment !== environment) {
    isolate = {
      environment,
      signers: Array.from({ length: UTS_SIGNER_COUNT }, () => null),
      feeds: Array.from({ length: UTS_FEED_COUNT }, () => null),
      evictedOidcKids: new Map(),
      incomplete: new Set(),
      incompleteStartedAt: -1,
      served: null,
      read: { status: 'idle' },
      waiters: waiterPools(),
    };
  }
  return isolate;
}

/**
 * Takes one waiter slot in `pool`, sweeping slots whose deadline has passed when the pool is at
 * capacity: a cancelled request on workerd may never run its `finally`.
 */
function acquireWaiterSlot(state: FeedIsolate, pool: KeySetPool, now: number): symbol | null {
  const waiters = state.waiters[pool];
  if (waiters.size >= KEY_SET_MAX_WAITERS) {
    for (const [token, expiresAt] of waiters) {
      if (expiresAt <= now) waiters.delete(token);
    }
  }
  if (waiters.size >= KEY_SET_MAX_WAITERS) return null;
  const token = Symbol();
  waiters.set(token, now + KEY_SET_READ_GUARD_MS);
  return token;
}

/**
 * Runs `wait` while holding a waiter slot in `pool`, deleting the slot in `finally`; returns false
 * without waiting when the pool is full.
 */
async function withWaiterSlot(
  state: FeedIsolate,
  pool: KeySetPool,
  now: number,
  wait: () => Promise<void>
): Promise<boolean> {
  const slot = acquireWaiterSlot(state, pool, now);
  if (slot === null) return false;
  try {
    await wait();
  } finally {
    state.waiters[pool].delete(slot);
  }
  return true;
}

function okRead(set: ServedSet, now: number): KeySetRead {
  return {
    status: 'ok',
    body: set.body,
    jwks: set.jwks,
    ageMs: Math.max(0, now - set.newestReadAt),
    oldestAgeMs: Math.max(0, now - set.oldestReadAt),
    oldestReadAt: set.oldestReadAt,
    incompleteSigners: set.incompleteSigners,
  };
}

/**
 * The key set for one request. While its newest keys are within the fresh window the held set
 * answers at once. After it, the first request (at most one per read guard) starts one read
 * (`ctx.waitUntil`) and serves the held set while its newest keys are under
 * `KEY_SET_MAX_SERVED_AGE_MS`; an older or missing set waits for the read. Any failed read leaves
 * the held keys serving, each signer's for up to 24 hours after its last good read.
 */
export async function serveKeySet(
  mint: SignerKeysBinding,
  config: FeedConfig,
  ctx: ExecutionContext,
  pool: KeySetPool = 'public'
): Promise<KeySetRead> {
  if (config.feedRpcKey.status === 'misconfigured') return { status: 'unavailable' };
  const state = isolateFor(config.environment);
  const now = Date.now();
  const copy = servedFor(state, now);
  const age = copy === null ? Number.POSITIVE_INFINITY : now - copy.newestReadAt;
  if (copy !== null && age < KEY_SET_FRESH_MS) return okRead(copy, now);
  if (state.read.status === 'idle' || now - state.read.startedAt >= KEY_SET_READ_GUARD_MS) {
    state.read = { status: 'reading', startedAt: now };
    const pending = runRead(state, mint, config, now);
    ctx.waitUntil(pending);
    if (copy !== null && age < KEY_SET_MAX_SERVED_AGE_MS) return okRead(copy, now);
    if (!(await withWaiterSlot(state, pool, now, () => pending))) {
      return { status: 'unavailable' };
    }
  } else if (state.read.status === 'reading' && age >= KEY_SET_MAX_SERVED_AGE_MS) {
    const deadline = now + KEY_SET_READ_GUARD_MS;
    if (!(await withWaiterSlot(state, pool, now, () => waitForReads(state, deadline)))) {
      return { status: 'unavailable' };
    }
  }
  const at = Date.now();
  const after = servedFor(state, at);
  if (after !== null) return okRead(after, at);
  return state.read.status === 'failed' ? state.read.failure : { status: 'unavailable' };
}

/** Test seam: drops this isolate's copy and read state, as a new isolate starts. */
export function resetIsolate(): void {
  isolate = null;
}
