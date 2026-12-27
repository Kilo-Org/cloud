import {
  FEED_INLINE_LIST_MAX_BYTES,
  FEED_LISTS_MAX_TOTAL_BYTES,
  FeedListHashesSchema,
  UTS_FEED_LIST_BODY_LIMIT,
  utsRpcAuthBucketEndMs,
  type FeedHeadOptions,
  type FeedPublicKeys,
  type FeedReadsHead,
  type FeedReadsList,
  type FeedReadsLists,
} from '@kilocode/uts-contracts';
import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import { withIdentityStore } from '../db/client';
import { dataCenter } from '../dos/data-center';
import {
  UTS_FEED_DO_CLASS,
  feedRpcIdentity,
  verifyDoRpcAuth,
  type DoRpcAuthResult,
} from '../dos/rpc-auth';
import { shouldReplaceAlarm } from '../dos/alarm';
import { feedOfObjectId, storedFeedCheck } from '../dos/stubs';
import { readConfig, type Env, type UtsConfig } from '../env';
import { type IdentityStoreBinding, identityStoreBinding } from '../grants/binding';
import { generateFeedKey, importSigningKey } from '../keys/ed25519';
import {
  advance,
  bootstrapState,
  FORGOTTEN_KIDS_KEY,
  ForgottenKidsSchema,
  publishedKeys,
  SignerStateSchema,
  storedSignerState,
  type SignerState,
} from '../keys/lifecycle';
import { FEED_MAX_ENTRIES, FeedEntriesSchema, type FeedEntry } from '../revocation/entries';
import { readFeedEntries, type FeedEntriesRead } from '../revocation/store';
import { FeedLedger } from './ledger';

/**
 * KV storage key of the feed key state. Its shape is the signer state's (`SignerStateSchema`),
 * with the feed index in `signer`: feed keys follow the same 30-day rotation with a published next
 * key (design 5.6, 5.7).
 */
const KEY_STATE = 'feed-key-state';

/**
 * The alarm period: backfill, expiry and key rotation run every 5 seconds (design 5.6). The feed
 * Worker serves no head over 20 seconds old, and a backfill that hangs is given up only after 10
 * seconds (5 for the connect), so the period covers a late tick, two runs and that timeout:
 * `0.75 + 5 + 5 + 6 ≈ 16.75 < 20`. A 7-second period reaches 20.75 and the feed answers 503. A
 * publish moves the alarm to the next second (`FeedLedger.backfillWantedAt`), and a restart
 * starts the first backfill during load.
 */
export const FEED_ALARM_INTERVAL_MS = 5 * 1000;

/**
 * The alarm period while the environment binds no identity store: there is nothing to backfill,
 * so the alarm only rotates the feed key, which changes once in 30 days. Loading starts the first
 * backfill and moves an alarm farther out than this interval into the regular interval once the
 * store is bound (`#load`).
 */
export const FEED_UNBOUND_ALARM_INTERVAL_MS = 60 * 60 * 1000;

/** The time to the next alarm run: 5 seconds while the identity store is bound, else an hour. */
export function feedAlarmIntervalMs(binding: IdentityStoreBinding): number {
  return binding.kind === 'unprovisioned' ? FEED_UNBOUND_ALARM_INTERVAL_MS : FEED_ALARM_INTERVAL_MS;
}

/** A backfill gives up after this long, connecting included (design 3, "Revocation feed"). */
export const FEED_BACKFILL_DEADLINE_MS = 10 * 1000;
const FEED_BACKFILL_CONNECT_TIMEOUT_MS = 5 * 1000;

/**
 * Total time a cold head may spend authorizing and waiting for the backfill started on object
 * load. FeedReads gives a head 1.35 s in total (`FEED_HEAD_TOTAL_CALL_DEADLINE_MS`), including a
 * bundle mint that can take 500 ms, so 600 ms leaves room for cold object load and RPC overhead.
 * A slower backfill leaves the head fail-closed as `unavailable`, logged as
 * `uts_feed.head.startup_wait_timed_out`.
 */
export const HEAD_BACKFILL_WAIT_MS = 600;

/**
 * Options `FeedReads` forwards to the object's `head`: the public contract plus the absolute
 * caller deadline, whose remaining budget caps the object's startup wait.
 */
export type FeedObjectHeadOptions = FeedHeadOptions & { deadlineAt?: number };

/** The time to stop waiting for the startup backfill, ahead of the caller's deadline. */
const HEAD_DEADLINE_MARGIN_MS = 50;

/**
 * Total time a publish to a restarted object may spend authorizing and waiting for the backfill
 * started on load, so a revoke that lands right after a deploy restarts both objects is answered
 * by an object that vouches instead of failing as unpublished (a 503 on `/revoke`). The publisher
 * gives each write `FEED_PUBLISH_DEADLINE_MS` (2 s) including a bundle mint that can take 500 ms,
 * so 1 s leaves room for cold object load and RPC overhead. A slower backfill answers
 * `vouching: false`, as before.
 */
export const PUBLISH_BACKFILL_WAIT_MS = 1000;

/** Initial and maximum interval at which a waiter rechecks the ledger's plain backfill state. */
const BACKFILL_WAIT_INITIAL_MS = 5;
const BACKFILL_WAIT_MAX_MS = 250;

/** Waits `ms` in the caller's own event context, never sharing another event's timer. */
function waitFor(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}

export type FeedPublicKeysResult =
  | ({ status: 'ok' } & FeedPublicKeys)
  | { status: 'refused'; reason: 'unauthorized' }
  | { status: 'unavailable' }
  | { status: 'misconfigured'; reason: string };

/**
 * `stored` names whether the object vouches for its list now, that is, whether a head it signs
 * carries the entries; `invalid_entries`: not a list of feed entries, a caller bug that no retry
 * fixes.
 */
export type FeedPublishResult =
  | { status: 'stored'; vouching: boolean }
  | { status: 'refused'; reason: 'invalid_entries' | 'unauthorized' }
  | { status: 'unavailable' }
  | { status: 'misconfigured'; reason: string };

type Loaded = { feed: number; state: SignerState; signingKey: CryptoKey };

/**
 * Loading runs once per start, before any call; a refused object never creates keys. A transient
 * storage error leaves the object unloaded so a later call or alarm retries the load, while a
 * permanent refusal (a wrong object, a foreign stored state or corrupt persisted keys) latches.
 */
type Phase =
  | { status: 'unloaded' }
  | { status: 'refused'; reason: string }
  | ({ status: 'ready' } & Loaded);

type Settled = Exclude<Phase, { status: 'unloaded' }>;

const VERIFIED_TOKEN_CACHE_MAX_ENTRIES = 32;

/** Per-instance bounded LRU of verified tokens, each scoped to its acceptance bucket. */
class VerifiedTokenCache {
  readonly #entries = new Map<string, number>();

  has(key: string, nowMs: number): boolean {
    const expiresAt = this.#entries.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt <= nowMs) {
      this.#entries.delete(key);
      return false;
    }
    this.#entries.delete(key);
    this.#entries.set(key, expiresAt);
    return true;
  }

  set(key: string, expiresAt: number, nowMs: number = Date.now()): void {
    if (expiresAt <= nowMs) return;
    this.#entries.delete(key);
    this.#entries.set(key, expiresAt);
    while (this.#entries.size > VERIFIED_TOKEN_CACHE_MAX_ENTRIES) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  invalidate(): void {
    this.#entries.clear();
  }
}

/**
 * One of the two revocation-feed objects (design 5.6), named `<environment>:feed:<0|1>`, in the
 * `eu` jurisdiction, feed 0 with the western-Europe hint and feed 1 with the eastern-Europe hint.
 *
 * - It holds every live feed entry in memory (`FeedLedger`) and keeps no entry in storage: the
 *   identity store is the record, and after a restart the object reads every live entry before it
 *   signs a head.
 * - Its own Ed25519 feed key, generated inside it and kept in its KV storage, signs its heads;
 *   both objects' public keys reach the UTS key set through the key-set shards.
 * - `publish` takes the entries of one revoking statement from the mint Worker, the only Worker
 *   that binds this namespace, and says whether the object vouches for its list. Every 5 seconds
 *   the alarm reads the revocations of the last 20 minutes from the identity store and adds any
 *   entry it lacks, drops expired entries at most once a minute, and rotates the feed key when due.
 * - `head` signs a head dated by the start of the last good backfill, again for each new list or
 *   backfill, and only while that backfill started under 30 seconds ago (`FeedLedger`).
 *
 * Workers RPC exposes every public method, so the only public members are the RPC methods
 * `publicKeys`, `head`, `list`, `lists` and `publish` and the platform's `alarm`.
 */
export class UtsFeedDO extends DurableObject<Env> {
  /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
  static {
    // Pure reads: they answer from memory and write no storage. `head` claims the list for its
    // date and memoizes its signed head in memory. A repeat keeps the same claim and reuses the
    // held head, so it answers exactly as a second caller would.
    retryable(this.prototype.publicKeys);
    retryable(this.prototype.head);
    retryable(this.prototype.list);
    retryable(this.prototype.lists);
  }
  /* oxlint-enable typescript/unbound-method */

  readonly #config: UtsConfig;
  #phase: Phase = { status: 'unloaded' };
  readonly #ledger = new FeedLedger();
  readonly #verifiedTokens = new VerifiedTokenCache();
  #authCacheGeneration = 0;
  #unboundLogged = false;
  /** Whether a load attempt is in flight and the waiters coalesced into that one attempt. */
  #loading = false;
  #loadWaiters: Array<() => void> = [];
  /**
   * When the backfill started on load began, or null before any load. Plain data, not a shared
   * promise: workerd ties promises and timers to the event that created them, so a waiter polls
   * the ledger state with its own timer instead.
   */
  #startupBackfillStartedAt: number | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#config = readConfig(env);
    // The catch inside #tryLoad stays inside this block because workerd resets an object whose
    // block callback rejects, and a reset object would only load into the same failure. A
    // transient storage failure leaves the object unloaded and answering `unavailable`, so the
    // next call or alarm retries; a permanent refusal latches `misconfigured`.
    void ctx.blockConcurrencyWhile(async () => {
      await this.#ensureLoaded();
    });
  }

  /**
   * The caller-auth gate of every RPC method, before any state mutation (src/dos/rpc-auth.ts): a
   * permanently refused object answers `misconfigured`, an unloaded one retries its load and
   * answers `unavailable` while a transient storage error persists, and a ready one verifies the
   * token against its own pinned feed identity.
   */
  async #checkAuth(
    method: string,
    auth?: string,
    deadlineAt?: number
  ): Promise<DoRpcAuthResult | { mode: 'misconfigured'; reason: string }> {
    const phase = await this.#ensureLoaded();
    if (phase.status === 'unloaded') return { mode: 'unavailable' };
    if (phase.status === 'refused') return { mode: 'misconfigured', reason: phase.reason };
    const startedAt = Date.now();
    const boundedDeadlineAt =
      deadlineAt !== undefined && Number.isFinite(deadlineAt) ? deadlineAt : undefined;
    if (boundedDeadlineAt !== undefined && boundedDeadlineAt <= startedAt) {
      return { mode: 'unavailable' };
    }
    const cacheKey = typeof auth === 'string' ? JSON.stringify([method, auth]) : null;
    if (cacheKey !== null && this.#verifiedTokens.has(cacheKey, startedAt)) {
      return { mode: 'verified' };
    }
    const generation = this.#authCacheGeneration;
    const result = await verifyDoRpcAuth(
      this.env,
      this.#config,
      this.ctx,
      { class: UTS_FEED_DO_CLASS, method, object: feedRpcIdentity(this.#config, phase.feed) },
      auth,
      startedAt,
      boundedDeadlineAt === undefined ? undefined : { deadlineAt: boundedDeadlineAt }
    );
    if (
      result.mode === 'verified' &&
      cacheKey !== null &&
      this.#authCacheGeneration === generation &&
      this.#phase === phase
    ) {
      this.#verifiedTokens.set(cacheKey, utsRpcAuthBucketEndMs(startedAt));
    }
    return result;
  }

  async publicKeys(auth?: string): Promise<FeedPublicKeysResult> {
    const gate = await this.#checkAuth('publicKeys', auth);
    if (gate.mode === 'misconfigured') return { status: 'misconfigured', reason: gate.reason };
    if (gate.mode === 'refused') return { status: 'refused', reason: 'unauthorized' };
    if (gate.mode === 'unavailable') return { status: 'unavailable' };
    const phase = this.#settled();
    if (phase.status === 'refused') return { status: 'misconfigured', reason: phase.reason };
    return { status: 'ok', feed: phase.feed, keys: publishedKeys(phase.state) };
  }

  /**
   * The signed head, with the exact list it covers beside it only when the caller asks
   * (`options.list === true`) and the list fits the inline UTF-8 byte cap
   * (`FEED_INLINE_LIST_MAX_BYTES`): the list is read from the ledger synchronously after the
   * head is signed, under the claim that head just made, so it is the list `listHash` names.
   * Above the cap, or when the caller does not ask, it gets the head alone in the exact shape
   * every release sends, so an oversized list never breaks the wire schema or the head.
   */
  async head(options?: FeedObjectHeadOptions, auth?: string): Promise<FeedReadsHead> {
    const startedAt = Date.now();
    const gate = await this.#checkAuth('head', auth, options?.deadlineAt);
    if (gate.mode === 'misconfigured') return { status: 'misconfigured' };
    if (gate.mode === 'refused') return { status: 'refused' };
    if (gate.mode === 'unavailable') return { status: 'unavailable' };
    const phase = this.#settled();
    if (phase.status === 'refused') return { status: 'misconfigured' };
    const waitDeadlineAt =
      options?.deadlineAt !== undefined && Number.isFinite(options.deadlineAt)
        ? Math.min(startedAt + HEAD_BACKFILL_WAIT_MS, options.deadlineAt - HEAD_DEADLINE_MARGIN_MS)
        : startedAt + HEAD_BACKFILL_WAIT_MS;
    if (!(await this.#waitForStartupBackfill(waitDeadlineAt))) {
      console.error(
        JSON.stringify({
          event: 'uts_feed.head.startup_wait_timed_out',
          elapsedMs: Date.now() - startedAt,
        })
      );
    }
    const answer = await this.#ledger.head(
      { kid: phase.state.current.kid, signingKey: phase.signingKey },
      Date.now()
    );
    if (answer.status === 'refused') return { status: 'unavailable' };
    const { head } = answer;
    const base = {
      status: 'ok' as const,
      head: head.compact,
      listHash: head.listHash,
      issuedAt: head.issuedAt,
    };
    if (options?.list !== true) return base;
    const listed = this.#ledger.list(head.listHash, Date.now());
    return listed !== null && listed.bytes <= FEED_INLINE_LIST_MAX_BYTES
      ? { ...base, list: listed.text }
      : base;
  }

  async list(listHash: unknown, auth?: string, deadlineAt?: number): Promise<FeedReadsList> {
    const gate = await this.#checkAuth('list', auth, deadlineAt);
    if (gate.mode === 'misconfigured') return { status: 'misconfigured' };
    if (gate.mode === 'refused') return { status: 'refused' };
    if (gate.mode === 'unavailable') return { status: 'unavailable' };
    if (this.#settled().status === 'refused') return { status: 'misconfigured' };
    const list = this.#ledger.list(listHash, Date.now());
    return list === null ? { status: 'not_found' } : { status: 'ok', list: list.text };
  }

  /**
   * Several lists by hash in one call, answering one entry per requested hash in order: a
   * sharded refresh reads all its changed shard lists with one object call instead of one per
   * hash. Each list is the same in-memory ledger lookup `list` serves.
   */
  async lists(listHashes: unknown, auth?: string, deadlineAt?: number): Promise<FeedReadsLists> {
    const gate = await this.#checkAuth('lists', auth, deadlineAt);
    if (gate.mode === 'misconfigured') return { status: 'misconfigured' };
    if (gate.mode === 'refused') return { status: 'refused' };
    if (gate.mode === 'unavailable') return { status: 'unavailable' };
    if (this.#settled().status === 'refused') return { status: 'misconfigured' };
    const parsed = FeedListHashesSchema.safeParse(listHashes);
    if (!parsed.success) return { status: 'misconfigured' };
    const now = Date.now();
    const lists: Array<{ status: 'ok'; list: string } | { status: 'not_found' }> = [];
    let totalBytes = 0;
    for (const hash of parsed.data) {
      const list = this.#ledger.list(hash, now);
      if (list === null) {
        lists.push({ status: 'not_found' });
        continue;
      }
      // Bound each list and the whole batch before building the answer; a repeated hash must
      // not make the object return the same large list many times.
      totalBytes += list.bytes;
      if (list.bytes > UTS_FEED_LIST_BODY_LIMIT || totalBytes > FEED_LISTS_MAX_TOTAL_BYTES) {
        return { status: 'too_large' };
      }
      lists.push({ status: 'ok', list: list.text });
    }
    return { status: 'ok', lists };
  }

  /**
   * Adds the entries one revoking statement wrote; `stored` confirms the object holds them. When
   * they change a list whose head date already went out, the next backfill moves forward to the
   * start of the next second (`FeedLedger.backfillWantedAt`), so their head follows within about
   * a second. On a restarted object it first waits for the backfill started on load, within
   * `PUBLISH_BACKFILL_WAIT_MS`, so `vouching` reflects that backfill.
   */
  async publish(entries: unknown, auth?: string): Promise<FeedPublishResult> {
    const startedAt = Date.now();
    const gate = await this.#checkAuth('publish', auth);
    if (gate.mode === 'misconfigured') return { status: 'misconfigured', reason: gate.reason };
    if (gate.mode === 'refused') return { status: 'refused', reason: 'unauthorized' };
    if (gate.mode === 'unavailable') return { status: 'unavailable' };
    const phase = this.#settled();
    if (phase.status === 'refused') return { status: 'misconfigured', reason: phase.reason };
    const parsed = FeedEntriesSchema.safeParse(entries);
    if (!parsed.success) return { status: 'refused', reason: 'invalid_entries' };
    await this.#awaitStartupBackfill(startedAt, PUBLISH_BACKFILL_WAIT_MS);
    const now = Date.now();
    this.#ledger.take(parsed.data, now);
    // A retry may find the entries already merged after the previous alarm write failed.
    const wanted = this.#ledger.backfillWantedAt(now);
    if (wanted !== null) {
      const scheduled = await this.ctx.storage.getAlarm();
      if (shouldReplaceAlarm(scheduled, wanted, now)) await this.ctx.storage.setAlarm(wanted);
    }
    return { status: 'stored', vouching: this.#ledger.vouches(now) };
  }

  override async alarm(): Promise<void> {
    const wasUnloaded = this.#phase.status === 'unloaded';
    const phase = await this.#ensureLoaded();
    if (phase.status === 'unloaded') {
      // A transient load failure must not stop the backfill loop: arm the next alarm and let the
      // runtime retry. A setAlarm failure rejects, so the runtime retries this alarm too.
      const now = Date.now();
      await this.ctx.storage.setAlarm(now + feedAlarmIntervalMs(identityStoreBinding(this.env)));
      return;
    }
    if (phase.status === 'refused') return;
    const now = Date.now();
    // Set first, so a failure below still leaves the next run in place.
    await this.ctx.storage.setAlarm(now + feedAlarmIntervalMs(identityStoreBinding(this.env)));
    await this.#rotateKeys(phase, now);
    // A recovery load already started the first backfill; wait for its plain ledger state with
    // this alarm's own timer instead of awaiting a promise created in the load's event, so the
    // wait stays bounded even if that event was cancelled. The ledger's stall rule keeps the next
    // alarm from issuing a second concurrent query.
    if (wasUnloaded && this.#startupBackfillStartedAt !== null) {
      const startedAt = this.#startupBackfillStartedAt;
      await this.#waitForStartupBackfill(startedAt + FEED_BACKFILL_DEADLINE_MS);
    } else {
      await this.#backfill(now);
    }
    this.#ledger.expire(Date.now());
    const size = this.#ledger.sizeReport(Date.now());
    if (size !== null) {
      console.log(
        JSON.stringify({
          event: 'uts.feed.size',
          feed: phase.feed,
          entries: size.entries,
          list_bytes: size.listBytes,
          shards_changed: size.shardsChanged,
          limit: FEED_MAX_ENTRIES,
        })
      );
    }
  }

  #settled(): Settled {
    if (this.#phase.status === 'unloaded') throw new Error('feed state is not loaded');
    return this.#phase;
  }

  /**
   * Coalesces concurrent callers into one load attempt and gives each waiter its own resolver, so
   * no request awaits an I/O promise created in another request. A transient failure resolves the
   * waiters with the phase still unloaded; the next wave retries instead of amplifying retries now.
   */
  async #ensureLoaded(): Promise<Phase> {
    if (this.#phase.status !== 'unloaded') return this.#phase;
    if (this.#loading) {
      const waiter = Promise.withResolvers<void>();
      this.#loadWaiters.push(waiter.resolve);
      await waiter.promise;
      return this.#phase;
    }
    this.#loading = true;
    try {
      await this.#tryLoad();
    } finally {
      this.#loading = false;
      const waiters = this.#loadWaiters;
      this.#loadWaiters = [];
      for (const resolve of waiters) resolve();
    }
    return this.#phase;
  }

  /**
   * One load attempt. A transient storage error leaves the object unloaded for the next call or
   * alarm; permanent corrupt state and ownership refusals latch inside #load.
   */
  async #tryLoad(): Promise<void> {
    try {
      await this.#load();
    } catch (error) {
      console.error(JSON.stringify({ event: 'uts.feed.load_failed', error: String(error) }));
    }
  }

  /**
   * One backfill, given up after `FEED_BACKFILL_DEADLINE_MS`: the alarm returns then, so the next
   * alarm runs and the ledger's stall rule applies; a read that lands later still merges.
   */
  async #backfill(now: number): Promise<void> {
    const binding = identityStoreBinding(this.env);
    if (binding.kind === 'unprovisioned') {
      if (!this.#unboundLogged) {
        this.#unboundLogged = true;
        console.warn(JSON.stringify({ event: 'uts.feed.identity_store_unbound' }));
      }
      return;
    }
    const read = this.#ledger.startBackfill(now);
    if (read === null) return;
    const run = this.#readEntries(binding.connectionString, read).then(result =>
      this.#ledger.endBackfill(now, result, Date.now())
    );
    this.ctx.waitUntil(run);
    // A clearable timer, not `scheduler.wait`: when the read lands first the timer is
    // cancelled in `finally` instead of lingering uncancelled until it fires. The late
    // result still merges through the `waitUntil(run)` above.
    const { promise: deadline, resolve } = Promise.withResolvers<'timed_out'>();
    const timer = setTimeout(() => resolve('timed_out'), FEED_BACKFILL_DEADLINE_MS);
    try {
      if ((await Promise.race([run, deadline])) === 'timed_out') {
        console.error(JSON.stringify({ event: 'uts.feed.backfill_timed_out', read: read.kind }));
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * While the object does not vouch, waits for the backfill started on load until `budgetMs`
   * after `startedAt`. `timed_out`: the budget ran out and the object still does not vouch.
   */
  async #awaitStartupBackfill(startedAt: number, budgetMs: number): Promise<'done' | 'timed_out'> {
    return (await this.#waitForStartupBackfill(startedAt + budgetMs)) ? 'done' : 'timed_out';
  }

  /**
   * Waits on the ledger's plain backfill state, with the waiter's own timer, until the backfill
   * started on load is no longer reading or the ledger vouches, or `deadlineAt` passes. Returns
   * whether it settled before the deadline. Never awaits a promise or timer created by another
   * event, which workerd may cancel with that event.
   */
  async #waitForStartupBackfill(deadlineAt: number): Promise<boolean> {
    let waitMs = BACKFILL_WAIT_INITIAL_MS;
    for (;;) {
      const now = Date.now();
      const readingSince = this.#ledger.backfillStartedAt();
      if (
        readingSince === null ||
        readingSince !== this.#startupBackfillStartedAt ||
        this.#ledger.vouches(now)
      ) {
        return true;
      }
      const remainingMs = deadlineAt - now;
      if (remainingMs <= 0) return false;
      await waitFor(Math.min(waitMs, remainingMs));
      waitMs = Math.min(waitMs * 2, BACKFILL_WAIT_MAX_MS);
    }
  }

  /** The entries and `rev` of one backfill read, or null when it failed or found more than the cap. */
  async #readEntries(
    connectionString: string,
    read: FeedEntriesRead
  ): Promise<{ entries: FeedEntry[]; rev: number } | null> {
    try {
      const result = await withIdentityStore(
        connectionString,
        this.ctx,
        store => readFeedEntries(store, read),
        { connectionTimeoutMillis: FEED_BACKFILL_CONNECT_TIMEOUT_MS }
      );
      if (result.status === 'read') return { entries: result.entries, rev: result.rev };
      console.error(JSON.stringify({ event: 'uts.feed.too_many_entries', limit: result.limit }));
    } catch (error) {
      // An `IdentityStoreError` names the SQLSTATE or system code only, never a row value.
      console.error(
        JSON.stringify({ event: 'uts.feed.backfill_failed', read: read.kind, error: String(error) })
      );
    }
    return null;
  }

  async #rotateKeys(loaded: Loaded, now: number): Promise<void> {
    const { state, events } = await advance(loaded.state, now, () => generateFeedKey(loaded.feed));
    if (state === loaded.state) return;
    await this.#commit(loaded.feed, state);
    for (const event of events) {
      console.log(JSON.stringify({ event: 'uts.feed.key_event', ...event }));
    }
  }

  async #load(): Promise<void> {
    const now = Date.now();
    const stored: unknown = await this.ctx.storage.get(KEY_STATE);
    let loaded: Loaded;
    if (stored !== undefined) {
      // A stored object needs no name: an alarm or a raw id opens it without one.
      const persisted = SignerStateSchema.safeParse(stored);
      if (!persisted.success) {
        this.#loadFailed(persisted.error);
        return;
      }
      const forgottenStored = await this.ctx.storage.get(FORGOTTEN_KIDS_KEY);
      const forgotten = ForgottenKidsSchema.safeParse(forgottenStored ?? []);
      if (!forgotten.success) {
        this.#loadFailed(forgotten.error);
        return;
      }
      const state: SignerState = { ...persisted.data, forgotten: forgotten.data };
      const owner = storedFeedCheck(this.env, this.#config, this.ctx.id, state.signer);
      if (owner.status === 'refused') {
        this.#refuse(owner);
        return;
      }
      let signingKey: CryptoKey;
      try {
        signingKey = await importSigningKey(state.current.privateJwk);
      } catch (error) {
        this.#loadFailed(error);
        return;
      }
      loaded = { feed: owner.index, state, signingKey };
    } else {
      const id = feedOfObjectId(this.#config, this.ctx.id);
      if (id.status === 'refused') {
        this.#refuse(id);
        return;
      }
      const state = await bootstrapState(id.index, now, () => generateFeedKey(id.index));
      loaded = await this.#persist(id.index, state);
      this.ctx.waitUntil(this.#logBootstrap(id.index, state));
    }
    // An alarm set an hour out while the store was unbound also moves into the regular interval,
    // so the deploy that binds the store does not wait for it. A transient error here leaves the
    // object unloaded, and the next attempt reads the persisted state instead of making new keys.
    const interval = feedAlarmIntervalMs(identityStoreBinding(this.env));
    const alarm = await this.ctx.storage.getAlarm();
    if (shouldReplaceAlarm(alarm, now + interval, now)) {
      await this.ctx.storage.setAlarm(now + interval);
    }
    this.#phase = { status: 'ready', ...loaded };
    // Start the first backfill outside the load gate: a restarted object holds no ledger, and
    // relying on a due alarm to backfill first lets an incoming head answer unavailable while
    // both feed objects restart together on a deploy. The backfill runs in the background so
    // publicKeys and list reads stay available; head waits for its ledger state only within
    // HEAD_BACKFILL_WAIT_MS and publish within PUBLISH_BACKFILL_WAIT_MS.
    const backfillAt = Date.now();
    this.#startupBackfillStartedAt = backfillAt;
    void this.#backfill(backfillAt).catch(error => {
      console.error(
        JSON.stringify({ event: 'uts.feed.backfill_failed', read: 'all', error: String(error) })
      );
    });
  }

  async #logBootstrap(feed: number, state: SignerState): Promise<void> {
    console.log(
      JSON.stringify({
        event: 'uts.feed.bootstrapped',
        feed,
        jurisdiction: this.#config.jurisdiction,
        colo: this.#config.jurisdiction === 'none' ? null : await dataCenter(),
        kids: publishedKeys(state).map(key => key.kid),
      })
    );
  }

  #refuse(refused: { status: 'refused'; reason: string }): void {
    console.error(JSON.stringify({ event: 'uts.feed.refused', reason: refused.reason }));
    this.#authCacheGeneration += 1;
    this.#verifiedTokens.invalidate();
    this.#phase = refused;
  }

  /** Persisted state that cannot parse or whose signing key cannot import is permanently refused. */
  #loadFailed(error: unknown): void {
    console.error(JSON.stringify({ event: 'uts.feed.load_failed', error: String(error) }));
    this.#refuse({ status: 'refused', reason: 'load failed' });
  }

  /**
   * Persists the state and imports its signing key without caching a ready phase, so bootstrap
   * persistence followed by a transient alarm failure still loads the persisted keys on retry.
   */
  async #persist(feed: number, state: SignerState): Promise<Loaded> {
    const previous = this.#phase;
    const signingKey =
      previous.status === 'ready' && previous.state.current.kid === state.current.kid
        ? previous.signingKey
        : await importSigningKey(state.current.privateJwk);
    await this.ctx.storage.transaction(async txn => {
      await txn.put(KEY_STATE, storedSignerState(state));
      if (state.forgotten.length > 0) await txn.put(FORGOTTEN_KIDS_KEY, state.forgotten);
      else await txn.delete(FORGOTTEN_KIDS_KEY);
    });
    this.#authCacheGeneration += 1;
    this.#verifiedTokens.invalidate();
    return { feed, state, signingKey };
  }

  /** Persist first, cache second: memory never holds a key state storage does not. */
  async #commit(feed: number, state: SignerState): Promise<void> {
    const loaded = await this.#persist(feed, state);
    this.#phase = { status: 'ready', ...loaded };
  }
}
