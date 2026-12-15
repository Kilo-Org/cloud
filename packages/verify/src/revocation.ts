import { ACCESS_TOKEN_ALGORITHM } from '@kilocode/sts-contracts';
import { base64url } from 'jose';
import { z } from 'zod';
import {
  WaiterGate,
  abandoned,
  backoffMs,
  liveness,
  retryAfterSeconds,
  sleep,
  sourceRetryAfterMs,
  startOwned,
  type CallScope,
  type Liveness,
} from './flight';
import { UTS_FEED_KID_PREFIX } from './jwks';
import { decodeJws, hasJwsExtension, verifyEd25519, type DecodedJws } from './jws';
import { withTimeoutSignal } from './timeout';

/** A request starts a background feed refresh this long after the last successful fetch. */
export const FEED_REFRESH_AFTER_MS = 10_000;
/** A request waits for a refresh once the held signed head is older than this. */
export const FEED_WAIT_AFTER_MS = 30_000;
/** A fetched head older than this counts as a failed fetch. */
export const FEED_MAX_FETCHED_HEAD_AGE_MS = 30_000;
/**
 * Head-age limit for every credential, short-lived or long-lived (PAT, 1-hour CI token, 1-hour
 * sandbox fallback): design invariant I1 is that a revoked credential stops working within the
 * 60-second wall clock, less the 5-second head skew.
 */
export const FEED_MAX_HEAD_AGE_MS = 55_000;
/**
 * A feed refresh (the head, then the list when its hash changed) that has not answered by then
 * counts as a failure. It must outlast the feed Worker's own fail-over: a feed object gets 1 s
 * before the second one is read, and the feed's HTTPS read deadline is 2 x 1 s + 0.5 s, so a
 * verifier that gave up at 1 s would turn the Worker's normal failover into a 503. 2.5 s covers
 * both objects and a changed-list read under one bounded budget, still far inside the 30 s wait.
 */
export const FEED_FETCH_TIMEOUT_MS = 2_500;
/** After a failed fetch, the next fetch waits this long. */
export const FEED_RETRY_MS = 5_000;
/** While the held copy still serves short tokens, each further failure doubles the wait, up to this. */
export const FEED_MAX_RETRY_MS = 30_000;
/** A head issued further than this in the future counts as a failed fetch: the design 5.6 clock skew. */
export const FEED_MAX_FUTURE_MS = 5_000;

/** JWS `typ` of a signed feed head. */
export const FEED_HEAD_TYPE = 'kilo-feed-head+jwt';
/** Receiver-side cap matching `FEED_INLINE_LIST_MAX_BYTES` in `@kilocode/uts-contracts`. */
export const FEED_INLINE_LIST_MAX_BYTES = 512 * 1024;

/**
 * The fixed number of shards the whole list is also served as, matching `FEED_SHARD_COUNT` in
 * `@kilocode/uts-contracts`: a head that carries `shards` names exactly this many shard list
 * hashes, in shard order, beside the whole list's `list_hash`.
 */
export const FEED_SHARD_COUNT = 16;

/**
 * Maximum concurrent shard list fetches during one revocation refresh. Bounded so a cold or
 * post-bootstrap verifier never bursts all 16 shards into `uts-feed` at once (protecting
 * per-workload fill slots, zone-cache contention, and Workers outbound connection limits).
 */
export const FEED_SHARD_FETCH_CONCURRENCY = 4;
/**
 * Minimum time kept inside the attempt heartbeat for the whole-list fallback on a sharded
 * refresh, so a slow head plus timed-out shard waves (and any unverified/mismatched inline list)
 * still leave room for a single whole-list read.
 */
const FEED_WHOLE_LIST_FALLBACK_RESERVE_MS = 1_500;

/**
 * The payload of a signed feed head (design 5.6): when a feed object signed it, as a JWT
 * NumericDate in seconds, and the base64url SHA-256 of the list bytes it covers. `shards`, when
 * the producer serves them, names the same list per shard; `list_hash` stays required, so a
 * head from a producer that signals no shards (or a rollback build) is read exactly as before.
 */
export const FeedHeadPayloadSchema = z.looseObject({
  iat: z.number().int().nonnegative(),
  list_hash: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  rev: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  shards: z
    .array(z.string().regex(/^[A-Za-z0-9_-]{43}$/))
    .length(FEED_SHARD_COUNT)
    .optional(),
});

/** The list as UTS serves it: UTF-8 JSON. Times are JWT NumericDates in seconds. */
export const RevocationListWireSchema = z.looseObject({
  /** Per subject: tokens issued at or before this time are revoked. */
  revoked_before: z.record(z.string().min(1), z.number().int().nonnegative()),
  /** Revoked grant and session ids, as carried in a token's `sid`. */
  revoked_sids: z.array(z.string().min(1)),
  /** Signing key ids removed in an emergency rotation. */
  revoked_kids: z.array(z.string().min(1)),
  /** Revoked PAT ids; an entry overrides every PAT cache layer. */
  revoked_pat_ids: z.array(z.string().min(1)),
  /** Blocked accounts, by subject. */
  blocked_accounts: z.array(z.string().min(1)),
});
export type RevocationListWire = z.infer<typeof RevocationListWireSchema>;

/**
 * A verified head. `issuedAt` is a JWT NumericDate in seconds; `rev` is the signed monotonic
 * feed revision when present; `shards`, when present, holds the `FEED_SHARD_COUNT` shard list
 * hashes in shard order beside `listHash`.
 */
export type FeedHead = {
  issuedAt: number;
  listHash: string;
  rev?: number;
  shards?: readonly string[];
};

/** The parsed revocation list, held in memory. Times are JWT NumericDates in seconds. */
export type RevocationList = {
  revokedBefore: ReadonlyMap<string, number>;
  revokedSids: ReadonlySet<string>;
  revokedKids: ReadonlySet<string>;
  revokedPatIds: ReadonlySet<string>;
  blockedAccounts: ReadonlySet<string>;
};

/**
 * The UTS revocation feed (phase 3 implements the transport: a service binding on Workers, HTTPS
 * on Vercel and Fly). It returns raw bytes; the library verifies them. Any rejection is a failed
 * fetch.
 */
export type RevocationFeedSource = {
  /**
   * The current head: a compact JWS, `typ` `FEED_HEAD_TYPE`, signed under a feed `kid`.
   * `heldListHash`, when given, is the hash of the list already held verified: a source that
   * already holds the changed list locally may answer `{ head, list }` with that list beside
   * the head, and the library verifies it against the head's hash exactly as a fetched list.
   * A source that cannot answers the head alone, as every earlier source does.
   */
  head(
    signal: AbortSignal,
    heldListHash?: string
  ): Promise<string | { head: string; list?: Uint8Array<ArrayBuffer> }>;
  /** The list bytes whose SHA-256 is `listHash` (cacheable by that hash). */
  list(listHash: string, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>>;
};

/** Looks up a feed key of the UTS key set by `kid`; null when the set holds none under it. */
export type FeedKeyLookup = (kid: string) => CryptoKey | null;

/**
 * A verified head with its verified, parsed list. `shards`, when the head named shards and
 * every one was verified, holds the parsed shard lists in shard order beside the union list,
 * so the next head fetches only the shards whose hash changed.
 */
export type OpenedFeed = {
  head: FeedHead;
  list: RevocationList;
  shards?: readonly RevocationList[];
};

const FeedHeadHeaderSchema = z.looseObject({
  alg: z.literal(ACCESS_TOKEN_ALGORITHM),
  typ: z.literal(FEED_HEAD_TYPE),
  kid: z.string().startsWith(UTS_FEED_KID_PREFIX),
});

/**
 * Verifies a signed head under a feed key (design 5.6); throws when it does not verify. A head a
 * caller already decoded (`DecodedJws`) is verified directly, avoiding a second decode.
 */
export async function verifyFeedHead(
  compact: string | DecodedJws,
  feedKey: FeedKeyLookup
): Promise<FeedHead> {
  const jws = typeof compact === 'string' ? decodeJws(compact) : compact;
  if (jws === null || hasJwsExtension(jws.header)) throw new Error('malformed feed head');
  const header = FeedHeadHeaderSchema.parse(jws.header);
  const key = feedKey(header.kid);
  if (key === null) throw new Error('feed head signed under an unknown feed key');
  if (!(await verifyEd25519(key, jws))) throw new Error('feed head signature does not verify');
  const payload = FeedHeadPayloadSchema.parse(jws.payload);
  return {
    issuedAt: payload.iat,
    listHash: payload.list_hash,
    ...(payload.rev === undefined ? {} : { rev: payload.rev }),
    ...(payload.shards === undefined ? {} : { shards: payload.shards }),
  };
}

/** The union of parsed shard lists: every field merged, a subject's time taking the largest. */
function unionLists(lists: readonly RevocationList[]): RevocationList {
  const revokedBefore = new Map<string, number>();
  const revokedSids = new Set<string>();
  const revokedKids = new Set<string>();
  const revokedPatIds = new Set<string>();
  const blockedAccounts = new Set<string>();
  for (const list of lists) {
    for (const [subject, seconds] of list.revokedBefore) {
      revokedBefore.set(subject, Math.max(revokedBefore.get(subject) ?? 0, seconds));
    }
    for (const sid of list.revokedSids) revokedSids.add(sid);
    for (const kid of list.revokedKids) revokedKids.add(kid);
    for (const patId of list.revokedPatIds) revokedPatIds.add(patId);
    for (const account of list.blockedAccounts) blockedAccounts.add(account);
  }
  return {
    revokedBefore,
    revokedSids,
    revokedKids,
    revokedPatIds,
    blockedAccounts,
  };
}

/** Checks list bytes against the head's hash and parses them; throws on any mismatch. */
export async function parseRevocationList(
  listHash: string,
  bytes: Uint8Array<ArrayBuffer>
): Promise<RevocationList> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (base64url.encode(digest) !== listHash) throw new Error('list does not match the head hash');
  const wire = RevocationListWireSchema.parse(JSON.parse(new TextDecoder().decode(bytes)));
  return {
    revokedBefore: new Map(Object.entries(wire.revoked_before)),
    revokedSids: new Set(wire.revoked_sids),
    revokedKids: new Set(wire.revoked_kids),
    revokedPatIds: new Set(wire.revoked_pat_ids),
    blockedAccounts: new Set(wire.blocked_accounts),
  };
}

export type FeedRead =
  | { status: 'ok'; list: RevocationList; headAt: number }
  | { status: 'unavailable'; retryAfterSeconds: number };

export type RevocationFeed = {
  /**
   * The held list when its signed head is at most `FEED_MAX_HEAD_AGE_MS` old, after the
   * request-driven revalidation of design 7: a background refresh 10 s after the last fetch, a
   * wait once the head is over 30 s old.
   */
  read(scope: CallScope, requireFresh?: boolean): Promise<FeedRead>;
  /** Reads the held verified list without starting or waiting for a refresh. */
  held(): FeedRead;
  /** Whether no copy was ever held. */
  cold(): boolean;
  /** Takes a head and list loaded elsewhere (the UTS bootstrap); false when the head does not count. */
  install(opened: OpenedFeed, at: number): boolean;
};

/** `headAt`: when the head was signed, in ms, never later than when it was fetched. */
type Copy = OpenedFeed & { fetchedAt: number; headAt: number };
type Attempt = Liveness & { id: number; deadlineAt: number };
type Failure = { attemptId: number; retryAt: number; consecutive: number };

/**
 * The isolate's copy of the feed. `feedKey` reads the feed keys of the held UTS key set; the caller
 * makes sure that set is loaded before it reads the feed.
 */
export function createRevocationFeed(
  source: RevocationFeedSource,
  feedKey: (kid: string, now: number) => CryptoKey | null
): RevocationFeed {
  let copy: Copy | null = null;
  let attempt: Attempt | null = null;
  let failure: Failure | null = null;
  const waiters = new WaiterGate();
  let nextAttemptId = 1;
  // Hash-verified shard lists kept across attempts, keyed by their signed hash, so a transient
  // failure on one shard does not force refetching the shards already verified in this attempt
  // or held from the previous copy. Bounded: the oldest entry leaves past the cap.
  const shardCache = new Map<string, RevocationList>();
  const MAX_CACHED_SHARDS = 32;
  function cacheShard(hash: string, parsed: RevocationList): void {
    shardCache.delete(hash);
    shardCache.set(hash, parsed);
    while (shardCache.size > MAX_CACHED_SHARDS) {
      const oldest = shardCache.keys().next().value;
      if (oldest === undefined) break;
      shardCache.delete(oldest);
    }
  }

  async function fetchMissingShards(
    missing: readonly string[],
    parentSignal: AbortSignal
  ): Promise<void> {
    parentSignal.throwIfAborted();
    const stage = new AbortController();
    const abort = Promise.withResolvers<never>();
    // Prevent an unhandled rejection if all workers finish before racing `abort.promise`.
    abort.promise.catch(() => undefined);
    let firstError: unknown = null;
    const cancelStage = (reason: unknown) => {
      if (stage.signal.aborted) return;
      firstError = reason;
      stage.abort(reason);
      abort.reject(reason);
    };
    const onParentAbort = () =>
      cancelStage(parentSignal.reason ?? new Error('shard fetch aborted'));
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
    try {
      const workers = Math.min(FEED_SHARD_FETCH_CONCURRENCY, missing.length);
      let nextIndex = 0;
      const runWorker = async (): Promise<void> => {
        for (;;) {
          if (stage.signal.aborted) return;
          const shardHash = missing[nextIndex++];
          if (shardHash === undefined) return;
          const parsed = await parseRevocationList(
            shardHash,
            await source.list(shardHash, stage.signal)
          );
          cacheShard(shardHash, parsed);
        }
      };
      const work = Promise.all(
        Array.from({ length: workers }, () =>
          runWorker().catch(error => {
            cancelStage(error);
          })
        )
      );
      await Promise.race([work, abort.promise]);
      if (firstError !== null) throw firstError;
      if (stage.signal.aborted) throw stage.signal.reason ?? new Error('shard fetch aborted');
    } finally {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  }

  /**
   * Records `done` as failed: past its timeout, answered with an error or a head that does not
   * count, or dropped because its request was cancelled. The retry wait doubles per consecutive
   * failure while the copy still serves short tokens.
   */
  function fail(done: Attempt, at: number, retryMs = 0): void {
    if (attempt?.id !== done.id) return;
    attempt = null;
    const consecutive = (failure?.consecutive ?? 0) + 1;
    const held = copy;
    const serving = held !== null && at - held.headAt <= FEED_MAX_HEAD_AGE_MS;
    let wait = serving ? backoffMs(FEED_RETRY_MS, FEED_MAX_RETRY_MS, consecutive) : FEED_RETRY_MS;
    // While the held copy still serves, never wait past its expiry: one probe at the ceiling is
    // what lets a verifier recover a fresh head before its tokens fail closed. Once it expired the
    // cold 5-second floor applies, so a feed outage cannot become a tight retry loop. An upstream
    // Retry-After still wins over both.
    if (held !== null) {
      const remaining = held.headAt + FEED_MAX_HEAD_AGE_MS - at;
      wait = remaining > 0 ? Math.min(wait, remaining) : FEED_RETRY_MS;
    }
    failure = { attemptId: done.id, retryAt: at + Math.max(wait, retryMs), consecutive };
  }

  /**
   * Takes `opened` as the copy unless its head does not count: over 30 s old, more than 5 s in the
   * future, older than the held head, signed in the same second as the held head over another
   * list, at a lower `rev` than the held head, or rev-less while the held head carries a `rev`.
   * At equal `rev` over the same list only a head at least as fresh counts, so `headAt` never
   * regresses. `iat` has one-second resolution and two feed objects sign heads, so of two lists signed
   * in one second neither is known to be the newer; the held one stays until a later head comes.
   */
  function adopt(opened: OpenedFeed, at: number): boolean {
    const signedAt = opened.head.issuedAt * 1000;
    if (at - signedAt > FEED_MAX_FETCHED_HEAD_AGE_MS || signedAt - at > FEED_MAX_FUTURE_MS) {
      return false;
    }
    if (copy !== null) {
      const heldRev = copy.head.rev;
      const candidateRev = opened.head.rev;
      if (heldRev !== undefined) {
        // A rev-less candidate never downgrades a rev-bearing head, however fresh its `iat`.
        if (candidateRev === undefined) return false;
        if (candidateRev < heldRev) return false;
        if (candidateRev === heldRev) {
          if (opened.head.listHash === copy.head.listHash) {
            // Both heads carry shards over the same list at the same rev: a divergent shard
            // array is not the same head, however fresh its `iat`.
            if (
              copy.head.shards !== undefined &&
              opened.head.shards !== undefined &&
              (copy.head.shards.length !== opened.head.shards.length ||
                copy.head.shards.some((hash, index) => hash !== opened.head.shards?.[index]))
            ) {
              return false;
            }
            if (opened.head.issuedAt < copy.head.issuedAt) return false;
          } else if (opened.head.issuedAt <= copy.head.issuedAt) {
            return false;
          }
        }
      } else if (
        opened.head.issuedAt < copy.head.issuedAt ||
        (opened.head.issuedAt === copy.head.issuedAt && opened.head.listHash !== copy.head.listHash)
      ) {
        return false;
      }
    }
    copy = { ...opened, fetchedAt: at, headAt: Math.min(signedAt, at) };
    return true;
  }

  function start(scope: CallScope, at: number): Attempt {
    const started: Attempt = {
      ...liveness(scope, at),
      id: nextAttemptId++,
      deadlineAt: at + FEED_FETCH_TIMEOUT_MS,
    };
    attempt = started;
    const heartbeatDeadlineAt = at + FEED_FETCH_TIMEOUT_MS * 2;
    startOwned(scope, started, FEED_FETCH_TIMEOUT_MS * 2, async answered => {
      try {
        const heldBefore = copy;
        const headAnswer = await withTimeoutSignal(FEED_FETCH_TIMEOUT_MS, signal =>
          source.head(signal, heldBefore?.head.listHash)
        );
        const head = await verifyFeedHead(
          typeof headAnswer === 'string' ? headAnswer : headAnswer.head,
          kid => feedKey(kid, Date.now())
        );
        const inlineList = typeof headAnswer === 'string' ? undefined : headAnswer.list;
        // Keep the attempt open up to the heartbeat deadline across post-head stages (shard fetch,
        // inline-list verification, and fallback transition) so readLoop does not prematurely fail
        // an attempt right when a shard stage times out before whole-list fallback begins.
        started.deadlineAt = heartbeatDeadlineAt;
        const held = copy;
        let list: RevocationList | null = null;
        let shards: readonly RevocationList[] | undefined;
        if (head.shards !== undefined) {
          // The head names the list per shard: fetch only the shards whose hash changed against
          // the held copy at the same index, each distinct hash once (empty shards share one),
          // verify every fetched shard against its signed hash, and union all sixteen. Any fetch
          // or hash mismatch falls through to the dual-served whole-list stage below (bounded by
          // the remaining attempt heartbeat); if that also fails, the held copy stays fail-closed.
          const heldHashes = held?.head.shards;
          const heldShards = held?.shards;
          if (held !== null && held.head.listHash === head.listHash) {
            // The held list already hash-verified under this same `listHash`: keep it even when
            // it arrived via the whole-list path (bootstrap, or a pre-shard head) and holds no
            // parsed shards. Only shards matching the head shard-for-shard carry forward, so
            // the next changed head can reuse them; a divergent array is dropped, not fetched.
            list = held.list;
            if (
              heldHashes !== undefined &&
              heldShards !== undefined &&
              heldHashes.every((hash, index) => hash === head.shards?.[index])
            ) {
              shards = heldShards;
            }
          } else {
            // One deadline for the whole shard stage, capped to the attempt heartbeat deadline,
            // with bounded concurrency so a cold or post-bootstrap verifier never bursts all 16
            // shards into the feed Worker at once.
            const remainingForShardsMs =
              heartbeatDeadlineAt - Date.now() - FEED_WHOLE_LIST_FALLBACK_RESERVE_MS;
            if (remainingForShardsMs > 0) {
              const shardStageTimeoutMs = Math.min(FEED_FETCH_TIMEOUT_MS, remainingForShardsMs);
              // Seed the cross-attempt cache from every held shard by hash (not only same-index):
              // hash equality already guarantees identical content.
              if (heldHashes !== undefined && heldShards !== undefined) {
                for (let index = 0; index < heldHashes.length; index += 1) {
                  const hash = heldHashes[index];
                  const parsed = heldShards[index];
                  if (hash !== undefined && parsed !== undefined) cacheShard(hash, parsed);
                }
              }
              const headShards = head.shards;
              const distinct = [...new Set(headShards)];
              try {
                shards = await withTimeoutSignal(shardStageTimeoutMs, async signal => {
                  const missing = distinct.filter(shardHash => !shardCache.has(shardHash));
                  if (missing.length > 0) {
                    await fetchMissingShards(missing, signal);
                  }
                  return headShards.map(shardHash => {
                    const parsed = shardCache.get(shardHash);
                    if (parsed === undefined) throw new Error('signed head names a missing shard');
                    return parsed;
                  });
                });
                list = unionLists(shards);
              } catch {
                // Fall through to the dual-served whole-list stage below (hash-verified against
                // head.listHash); if that also fails, the outer catch keeps the held copy fail-closed.
                shards = undefined;
                list = null;
              }
            }
          }
        } else if (held !== null && held.head.listHash === head.listHash) {
          list = held.list;
        }
        if (
          list === null &&
          inlineList !== undefined &&
          inlineList.byteLength <= FEED_INLINE_LIST_MAX_BYTES
        ) {
          // The list beside the verified head: bounded at 512 KiB and verified with the same
          // SHA-256 check a fetched list gets, so oversized or bad inline bytes fall through
          // to the list fetch below instead of being hashed/parsed or failing the refresh.
          try {
            list = await parseRevocationList(head.listHash, inlineList);
          } catch {
            list = null;
          }
        }
        if (list === null) {
          // Both feed Worker endpoints independently fail over past a 1 s primary read; give the
          // list stage up to 2.5 s once head succeeds, capped to the attempt heartbeat deadline so
          // a whole-list fallback after a slow shard stage never outlives the heartbeat.
          const remainingMs = heartbeatDeadlineAt - Date.now();
          if (remainingMs <= 0) throw new Error('revocation refresh heartbeat exhausted');
          const stageTimeoutMs = Math.min(FEED_FETCH_TIMEOUT_MS, remainingMs);
          started.deadlineAt = Date.now() + stageTimeoutMs;
          list = await parseRevocationList(
            head.listHash,
            await withTimeoutSignal(stageTimeoutMs, signal => source.list(head.listHash, signal))
          );
        }
        if (!adopt({ head, list, ...(shards === undefined ? {} : { shards }) }, Date.now())) {
          fail(started, Date.now());
        } else {
          if (attempt?.id === started.id) attempt = null;
          if (failure !== null && failure.attemptId <= started.id) failure = null;
        }
      } catch (error) {
        fail(started, Date.now(), sourceRetryAfterMs(error));
      }
      answered();
    });
    return started;
  }

  function unavailable(now: number): FeedRead {
    return {
      status: 'unavailable',
      retryAfterSeconds: retryAfterSeconds(failure?.retryAt ?? now, now),
    };
  }

  function held(now = Date.now()): FeedRead {
    if (copy === null || now - copy.headAt > FEED_MAX_HEAD_AGE_MS) return unavailable(now);
    return { status: 'ok', list: copy.list, headAt: copy.headAt };
  }

  async function read(scope: CallScope, requireFresh = false): Promise<FeedRead> {
    try {
      return await readLoop(scope, requireFresh);
    } finally {
      waiters.release(scope);
    }
  }

  async function readLoop(scope: CallScope, requireFresh = false): Promise<FeedRead> {
    const initialCopy = copy;
    let waited = false;
    for (;;) {
      const now = Date.now();
      if (attempt !== null && (now >= attempt.deadlineAt || abandoned(attempt, scope, now))) {
        // Past its timeout, or its request was cancelled and it will never answer: a failed
        // fetch, so the retry wait applies before the next one.
        fail(attempt, Math.min(now, attempt.deadlineAt));
        continue;
      }
      const canStart = attempt === null && (failure === null || now >= failure.retryAt);
      const headAge = copy === null ? Number.POSITIVE_INFINITY : now - copy.headAt;
      const needsRefresh = requireFresh && copy === initialCopy;

      if (needsRefresh || headAge > FEED_WAIT_AFTER_MS) {
        if (attempt !== null) {
          if (attempt.owner !== scope.id && !waiters.acquire(scope, attempt.deadlineAt, now)) {
            return unavailable(now);
          }
          waited = true;
          await sleep(scope, attempt.deadlineAt);
          continue;
        }
        if (canStart && !waited) {
          waited = true;
          start(scope, now);
          continue;
        }
      } else if (copy !== null && now - copy.fetchedAt >= FEED_REFRESH_AFTER_MS && canStart) {
        start(scope, now);
      }

      return needsRefresh ? unavailable(now) : held(now);
    }
  }

  return {
    read,
    held,
    cold: () => copy === null,
    install(opened, at) {
      if (!adopt(opened, at)) return false;
      failure = null;
      return true;
    },
  };
}
