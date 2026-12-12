import {
  feedOfFeedKid,
  signerOfTokenKid,
  UTS_FEED_COUNT,
  UTS_SIGNER_COUNT,
  UTS_SIGNER_KEYS_HOLD_MS,
  SignerKeysRequestSchema,
  UtsPublicJwkSchema,
  plainRpcResult,
  type FeedKeysEntry,
  type SignerKeysAnswer,
  type SignerKeysBinding,
  type SignerKeysEntry,
  type SignerKeysRead,
  type UtsPublicJwk,
} from '@kilocode/uts-contracts';
import { stubRetryForDeadline, withCallScope } from '@kilocode/worker-utils';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { z } from 'zod';
import {
  cachedAccessTokenKeys,
  type AccessTokenKeyCopy,
  type AccessTokenKeys,
  type KeyCopyOptions,
} from './account/bearer';
import { callerOf } from './callers';
import type { PublicKeysResult } from './dos/UtsSignerDO';
import { getFeedStub, getKeySetShardStub, getSignerStub, KEY_SET_SHARD_COUNT } from './dos/stubs';
import { FEED_DEPLOYMENTS, readConfig, type Env, type UtsConfig } from './env';
import type { FeedPublicKeysResult } from './feed/UtsFeedDO';

/**
 * A key-set shard answers from its copy of the last combined answer for this long after that read
 * started. Each of the 8 shards therefore reads the 16 signer objects and the 2 feed objects at
 * most once per 5 seconds, whatever the number of feed isolates (design 3).
 */
export const SIGNER_KEYS_COPY_MS = 5 * 1000;

/**
 * Every signer and feed object call of one read, retries included, ends by this deadline, so a
 * read settles within it even when an object hangs. It is shorter than the shard call deadline,
 * so the feed Worker still receives the answer built from the held keys.
 */
export const SIGNER_READ_DEADLINE_MS = 5 * 1000;

/**
 * Every call from the `SignerKeys` entrypoint to its shard, retries included, ends by this
 * deadline. A shard answers within the 5-second signer read deadline, and this is shorter than
 * the feed Worker's 10-second read guard, so a failed shard call reaches the feed Worker as a
 * failed call, not as its own timeout.
 */
export const KEY_SET_SHARD_DEADLINE_MS = 8 * 1000;

const WAIT_STEP_MS = 5;

/**
 * A restarted shard with no copy serves its persisted held keys without waiting only when the
 * newest held read is at least this old. A fresher held set has just been read, so the caller
 * that starts the next read awaits it and a rotation or removal reflects on that very call.
 */
const COLD_HELD_SWR_MIN_AGE_MS = 15_000;

/**
 * A shard stores its held keys when any signer's kids change, and otherwise at most once per this
 * long. A restarted shard counts each signer's 24-hour hold from the stored read time, which is at
 * most this much earlier than that signer's last good read, so a restart can shorten a hold but
 * never lengthen it.
 */
export const HELD_KEYS_STORE_MS = 10 * 60 * 1000;

export type HeldSignerKeys = { keys: UtsPublicJwk[]; readAt: number };

const StoredHeldKeysEntrySchema = z.strictObject({
  keys: z.array(UtsPublicJwkSchema).min(1),
  readAt: z.number().int().positive(),
});

/**
 * The held signer keys as a shard stores them under `held-keys`: one entry per signer, in signer
 * order, each `kid` a token `kid` of its signer. Public keys only. This is exactly the blob every
 * release since the key set was stored reads, so rolling the mint Worker back keeps its held
 * signer keys.
 */
export const StoredSignerKeysSchema = z
  .array(StoredHeldKeysEntrySchema.nullable())
  .length(UTS_SIGNER_COUNT)
  .refine(
    held =>
      held.every(
        (entry, signer) =>
          entry === null || entry.keys.every(key => signerOfTokenKid(key.kid) === signer)
      ),
    'every kid must be a token kid of its signer'
  );

/** The held feed keys, stored under their own `held-feed-keys` entry in the same format. */
export const StoredFeedKeysSchema = z
  .array(StoredHeldKeysEntrySchema.nullable())
  .length(UTS_FEED_COUNT)
  .refine(
    held =>
      held.every(
        (entry, feed) => entry === null || entry.keys.every(key => feedOfFeedKid(key.kid) === feed)
      ),
    'every kid must be a feed kid of its feed object'
  );

/** The signer keys a shard stored, or null when the blob is not a signer array. */
export function readStoredSignerKeys(stored: unknown): ReadonlyArray<HeldSignerKeys | null> | null {
  const parsed = StoredSignerKeysSchema.safeParse(stored);
  return parsed.success ? parsed.data : null;
}

/** The feed keys a shard stored, or null when the blob is not a feed array. */
export function readStoredFeedKeys(stored: unknown): ReadonlyArray<HeldSignerKeys | null> | null {
  const parsed = StoredFeedKeysSchema.safeParse(stored);
  return parsed.success ? parsed.data : null;
}

/** Each key object's last good keys, which stand in for its failed calls for 24 hours. */
export type HeldKeys = {
  signers: ReadonlyArray<HeldSignerKeys | null>;
  feeds: ReadonlyArray<HeldSignerKeys | null>;
};

/** The settled calls of one read: the 16 signer objects and the 2 feed objects, in order. */
export type SignerAnswers = {
  signers: ReadonlyArray<PromiseSettledResult<PublicKeysResult>>;
  feeds: ReadonlyArray<PromiseSettledResult<FeedPublicKeysResult>>;
};

/** Reads the key objects; `startedAt` is the read's start, which its deadline counts from. */
export type ReadSigners = (startedAt: number) => Promise<SignerAnswers>;

/**
 * One key-set shard's state, plain data only: a request never awaits a promise another request
 * started (design 7); it polls `read` instead.
 */
export type SignerKeysCache = {
  held: HeldKeys;
  /**
   * The held keys as last stored, and when; null until this shard instance stores them. A
   * `baseline` mark records the persisted keys a restarted shard loaded, with the earliest
   * persisted read time as `at`, so identical unchanged records are not rewritten.
   */
  stored: { held: HeldKeys; at: number; baseline?: boolean } | null;
  copy: { answer: SignerKeysAnswer; readAt: number } | null;
  read: { status: 'idle' } | { status: 'reading'; startedAt: number };
};

const noneHeld = (count: number) => Array.from({ length: count }, () => null);

export function newSignerKeysCache(): SignerKeysCache {
  return {
    held: { signers: noneHeld(UTS_SIGNER_COUNT), feeds: noneHeld(UTS_FEED_COUNT) },
    stored: null,
    copy: null,
    read: { status: 'idle' },
  };
}

const kidsOf = (entry: HeldSignerKeys | null | undefined) =>
  entry?.keys.map(key => key.kid).join(' ') ?? '';

/**
 * The held keys a shard must store at `now`, or null when its stored copy still stands: no keys
 * are held, or a copy under 10 minutes old lists the same kids for every object.
 */
export function heldKeysToStore(cache: SignerKeysCache, now: number): HeldKeys | null {
  const { held, stored } = cache;
  const entries = [...held.signers, ...held.feeds];
  if (entries.every(entry => entry === null)) return null;
  if (stored?.baseline === true) {
    const earlier = [...stored.held.signers, ...stored.held.feeds];
    const identical = entries.every(
      (entry, index) =>
        kidsOf(entry) === kidsOf(earlier[index]) &&
        (entry?.readAt ?? null) === (earlier[index]?.readAt ?? null)
    );
    return identical ? null : held;
  }
  if (stored !== null && now - stored.at < HELD_KEYS_STORE_MS) {
    const earlier = [...stored.held.signers, ...stored.held.feeds];
    if (entries.every((entry, index) => kidsOf(entry) === kidsOf(earlier[index]))) return null;
  }
  return held;
}

/** One key object's entry before it is named as a signer or a feed object. */
type ObjectEntry =
  | { status: 'ok'; keys: UtsPublicJwk[]; readAt: number }
  | { status: 'misconfigured' | 'unavailable' };

type ObjectAnswer = PromiseSettledResult<
  { status: 'ok'; keys: UtsPublicJwk[] } | { status: 'misconfigured'; reason: string }
>;

/** The entry of an object without an answer: its held keys while under 24 hours old. */
function heldEntry(
  held: HeldSignerKeys | null,
  now: number,
  failure: 'misconfigured' | 'unavailable'
): { entry: ObjectEntry; fromHeld: boolean } {
  return held !== null && now - held.readAt < UTS_SIGNER_KEYS_HOLD_MS
    ? { entry: { status: 'ok', keys: held.keys, readAt: held.readAt }, fromHeld: true }
    : { entry: { status: failure }, fromHeld: false };
}

/**
 * Combines one kind's answers of the read that started at `readAt`, in object order, with the
 * keys held from earlier reads. An object that answered gives its keys at `readAt`, and they
 * become its held keys unless newer ones are held already. An object whose call failed after its
 * retries, or that refused to load, gives its held keys while they are under 24 hours old, and its
 * failure otherwise. Each failure is logged; a refused object stays refused until a deploy fixes
 * it, so it is `misconfigured`, not `unavailable`.
 */
function combineObjects(
  kind: 'signer' | 'feed',
  answers: readonly ObjectAnswer[],
  held: ReadonlyArray<HeldSignerKeys | null>,
  readAt: number,
  now: number
): { entries: ObjectEntry[]; held: Array<HeldSignerKeys | null>; heldFallback: number[] } {
  const nextHeld: Array<HeldSignerKeys | null> = [];
  const entries: ObjectEntry[] = [];
  const heldFallback: number[] = [];
  for (const [index, answer] of answers.entries()) {
    const previous = held[index] ?? null;
    let failure: { status: 'misconfigured' | 'unavailable'; event: string; error: string };
    if (answer.status === 'rejected') {
      failure = {
        status: 'unavailable',
        event: `uts.signer_keys.${kind}_failed`,
        error: String(answer.reason),
      };
    } else if (answer.value.status === 'misconfigured') {
      failure = {
        status: 'misconfigured',
        event: `uts.signer_keys.${kind}_misconfigured`,
        error: answer.value.reason,
      };
    } else {
      const best =
        previous !== null && previous.readAt > readAt
          ? previous
          : { keys: answer.value.keys, readAt };
      nextHeld.push(best);
      entries.push({ status: 'ok', keys: best.keys, readAt: best.readAt });
      continue;
    }
    const { entry, fromHeld } = heldEntry(previous, now, failure.status);
    console.error(
      JSON.stringify({
        event: failure.event,
        [kind]: index,
        error: failure.error,
        heldReadAt: entry.status === 'ok' ? entry.readAt : null,
      })
    );
    nextHeld.push(previous);
    entries.push(entry);
    if (fromHeld) heldFallback.push(index);
  }
  return { entries, held: nextHeld, heldFallback };
}

const asSignerEntries = (entries: readonly ObjectEntry[]): SignerKeysEntry[] =>
  entries.map((entry, signer) => ({ signer, ...entry }));
const asFeedEntries = (entries: readonly ObjectEntry[]): FeedKeysEntry[] =>
  entries.map((entry, feed) => ({ feed, ...entry }));

/** Combines the answers of the read that started at `readAt` with the held keys of each object. */
export function combineSignerKeys(
  answers: SignerAnswers,
  held: HeldKeys,
  readAt: number,
  now: number
): { answer: SignerKeysAnswer; held: HeldKeys } {
  const signers = combineObjects('signer', answers.signers, held.signers, readAt, now);
  const feeds = combineObjects('feed', answers.feeds, held.feeds, readAt, now);
  const heldSigners = new Set(signers.heldFallback);
  const incompleteSigners = signers.entries.flatMap((entry, signer) =>
    entry.status !== 'ok' || heldSigners.has(signer) ? [signer] : []
  );
  return {
    answer: {
      signers: asSignerEntries(signers.entries),
      ...(signers.heldFallback.length === 0 ? {} : { heldSigners: signers.heldFallback }),
      ...(incompleteSigners.length === 0 ? {} : { incompleteSigners }),
      feeds: asFeedEntries(feeds.entries),
    },
    held: { signers: signers.held, feeds: feeds.held },
  };
}

/** The answer built from the held keys alone, each within its 24-hour hold. */
function answerFromHeld(cache: SignerKeysCache, now: number): SignerKeysAnswer {
  const fromHeld = (held: ReadonlyArray<HeldSignerKeys | null>) =>
    held.map(entry => heldEntry(entry, now, 'unavailable').entry);
  const heldSigners = cache.held.signers.flatMap((entry, signer) =>
    entry !== null && now - entry.readAt < UTS_SIGNER_KEYS_HOLD_MS ? [signer] : []
  );
  return {
    signers: asSignerEntries(fromHeld(cache.held.signers)),
    ...(heldSigners.length === 0 ? {} : { heldSigners }),
    // No signer answered this read, so no signer's keys are this read's answer.
    incompleteSigners: Array.from({ length: UTS_SIGNER_COUNT }, (_, signer) => signer),
    feeds: asFeedEntries(fromHeld(cache.held.feeds)),
  };
}

/**
 * Waits, without sharing its promise, for the read that started at `startedAt`. That read ends by
 * its deadline; a request that still finds no answer from it gets the held keys alone.
 */
async function waitForRead(cache: SignerKeysCache, startedAt: number): Promise<SignerKeysAnswer> {
  const deadline = startedAt + SIGNER_READ_DEADLINE_MS;
  while (cache.read.status === 'reading' && Date.now() < deadline) {
    await scheduler.wait(WAIT_STEP_MS);
  }
  if (cache.copy !== null && cache.copy.readAt >= startedAt) return cache.copy.answer;
  return answerFromHeld(cache, Date.now());
}

/** Folds one read's answers into the held keys and the copy, unless a newer read already did. */
function finishRead(
  cache: SignerKeysCache,
  startedAt: number,
  answers: SignerAnswers
): SignerKeysAnswer {
  const combined = combineSignerKeys(answers, cache.held, startedAt, Date.now());
  cache.held = combined.held;
  if (cache.copy === null || cache.copy.readAt < startedAt) {
    cache.copy = { answer: combined.answer, readAt: startedAt };
  }
  if (cache.read.status === 'reading' && cache.read.startedAt === startedAt) {
    cache.read = { status: 'idle' };
  }
  return combined.answer;
}

/**
 * The answer for one request to a shard. A copy under 5 seconds old answers at once. Otherwise
 * the request waits for the read in flight, or starts the next read itself; a read that finishes
 * late never replaces a newer copy or newer held keys. A read starts only when the copy is 5
 * seconds old and no read is in flight, so `readSigners` runs at most once per 5 seconds.
 *
 * With a `waitUntil` callback (the shard's own), a waiter during a read in flight serves the
 * stale copy or held keys at once instead of polling, and a restarted shard whose persisted
 * held keys are complete but at least 15 seconds old serves them while its first read runs in
 * the background. The caller that starts a read otherwise awaits it, so a rotation or a removed
 * kid reflects on that very call, as release tests pin.
 */
export async function signerKeysAnswer(
  cache: SignerKeysCache,
  readSigners: ReadSigners,
  waitUntil?: (pending: Promise<unknown>) => void
): Promise<SignerKeysAnswer> {
  const now = Date.now();
  if (cache.copy !== null && now - cache.copy.readAt < SIGNER_KEYS_COPY_MS) {
    return cache.copy.answer;
  }
  if (cache.read.status === 'reading' && now - cache.read.startedAt < SIGNER_READ_DEADLINE_MS) {
    if (waitUntil !== undefined) {
      if (cache.copy !== null) return cache.copy.answer;
      if (
        cache.held.signers.some(
          entry => entry !== null && now - entry.readAt < UTS_SIGNER_KEYS_HOLD_MS
        )
      ) {
        return answerFromHeld(cache, now);
      }
    }
    return await waitForRead(cache, cache.read.startedAt);
  }
  if (cache.copy === null && waitUntil !== undefined) {
    const heldEntries = [...cache.held.signers, ...cache.held.feeds];
    const complete =
      heldEntries.length > 0 &&
      heldEntries.every(entry => entry !== null && now - entry.readAt < UTS_SIGNER_KEYS_HOLD_MS);
    const newest = heldEntries.reduce(
      (latest, entry) => Math.max(latest, entry?.readAt ?? Number.NEGATIVE_INFINITY),
      Number.NEGATIVE_INFINITY
    );
    if (complete && now - newest >= COLD_HELD_SWR_MIN_AGE_MS) {
      const stale = answerFromHeld(cache, now);
      cache.read = { status: 'reading', startedAt: now };
      const pending = (async () => {
        try {
          return finishRead(cache, now, await readSigners(now));
        } catch {
          if (cache.read.status === 'reading' && cache.read.startedAt === now) {
            cache.read = { status: 'idle' };
          }
          return stale;
        }
      })();
      waitUntil(pending);
      return stale;
    }
  }
  cache.read = { status: 'reading', startedAt: now };
  return finishRead(cache, now, await readSigners(now));
}

/**
 * Every signer's and both feed objects' published keys, read in parallel, each call under the
 * read's deadline with the runtime's own retries bounded by it.
 */
export async function readSignerObjects(
  env: Env,
  config: UtsConfig,
  startedAt: number
): Promise<SignerAnswers> {
  const deadlineAt = startedAt + SIGNER_READ_DEADLINE_MS;
  const retry = stubRetryForDeadline(deadlineAt);
  const [signers, feeds] = await Promise.all([
    Promise.allSettled(
      Array.from({ length: UTS_SIGNER_COUNT }, (_, signer) =>
        withCallScope({ deadlineAt }, () =>
          plainRpcResult(getSignerStub(env, config, signer, { retry }).publicKeys())
        )
      )
    ),
    Promise.allSettled(
      Array.from({ length: UTS_FEED_COUNT }, (_, feed) =>
        withCallScope({ deadlineAt }, () =>
          plainRpcResult(getFeedStub(env, config, feed, { retry }).publicKeys())
        )
      )
    ),
  ]);
  return { signers, feeds };
}

/**
 * The key-set shard this isolate asks, chosen at random once per isolate, so feed isolates
 * spread evenly over the 8 shards. 2^32 is a multiple of 8, so each shard gets the same share.
 * It is drawn at the first call, because a Worker cannot draw random values at startup.
 */
let isolateShard: number | null = null;

function randomUint32(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0] ?? 0;
}

/**
 * One read through this isolate's shard. A read still makes exactly one shard call. When that
 * call fails, the isolate moves to a shard drawn at random from the 7 others for its later reads,
 * so a failing shard does not keep failing the same isolates and its isolates spread over the
 * rest. 2^32 is not a multiple of 7, so the draw favours some shards by less than one part in 600
 * million. Only the first failure on a shard moves the isolate: a concurrent read that failed on
 * the same shard, or one that finishes after the isolate moved, changes nothing.
 */
export async function readThroughIsolateShard(
  read: (shard: number) => Promise<SignerKeysRead>
): Promise<SignerKeysRead> {
  isolateShard ??= randomUint32() % KEY_SET_SHARD_COUNT;
  const shard = isolateShard;
  try {
    return await read(shard);
  } catch (error) {
    if (isolateShard === shard) {
      isolateShard =
        (shard + 1 + (randomUint32() % (KEY_SET_SHARD_COUNT - 1))) % KEY_SET_SHARD_COUNT;
    }
    throw error;
  }
}

/**
 * One signer-keys read for the binding whose props are `props`, answered by key-set shard
 * `shard`. It answers only the feed Worker of the mint Worker's own environment (`callerOf`). Any
 * other caller, or a binding without props, gets `refused` without a shard call. The feed objects'
 * keys go only to a caller whose request asks for them (`SignerKeysRequest`); a request that is
 * missing or not valid gets the signer keys alone, the answer every feed Worker release accepts.
 */
export async function signerKeysRead(
  env: Env,
  config: UtsConfig,
  props: unknown,
  shard: number,
  request: unknown
): Promise<SignerKeysRead> {
  const caller = callerOf(props);
  if (caller !== FEED_DEPLOYMENTS[config.environment]) {
    console.warn(JSON.stringify({ event: 'uts.signer_keys.refused', caller }));
    return { status: 'refused' };
  }
  const read = await readKeySetShard(env, config, shard);
  if (read.status !== 'answered' || SignerKeysRequestSchema.safeParse(request).data?.feeds) {
    return read;
  }
  return {
    status: 'answered',
    answer: {
      signers: read.answer.signers,
      ...(read.answer.heldSigners === undefined ? {} : { heldSigners: read.answer.heldSigners }),
      ...(read.answer.incompleteSigners === undefined
        ? {}
        : { incompleteSigners: read.answer.incompleteSigners }),
    },
  };
}

/**
 * The signer keys key-set shard `shard` holds, for the `SignerKeys` entrypoint and for the mint
 * Worker's own access-token check (src/account/bearer.ts). A shard that refused to load gives
 * `misconfigured`. A shard call that fails until its deadline throws, and the caller counts the
 * read as failed. The answer is plain data, so it stays readable after the RPC result is disposed.
 */
export async function readKeySetShard(
  env: Env,
  config: UtsConfig,
  shard: number
): Promise<SignerKeysRead> {
  const deadlineAt = Date.now() + KEY_SET_SHARD_DEADLINE_MS;
  const retry = stubRetryForDeadline(deadlineAt);
  const result = await withCallScope({ deadlineAt }, () =>
    plainRpcResult(getKeySetShardStub(env, config, shard, { retry }).signerKeys())
  );
  if (result.status === 'misconfigured') {
    console.error(
      JSON.stringify({ event: 'uts.signer_keys.shard_misconfigured', shard, error: result.reason })
    );
    return { status: 'misconfigured' };
  }
  return { status: 'answered', answer: result.answer };
}

const isolateCopies = new WeakMap<UtsConfig, Map<string, AccessTokenKeyCopy>>();

/** Isolate-cached access-token key lookup backed by this isolate's key-set shard. */
export function shardAccessTokenKeys(
  env: Env,
  config: UtsConfig,
  options?: KeyCopyOptions
): AccessTokenKeys {
  let copies = isolateCopies.get(config);
  if (copies === undefined) {
    copies = new Map();
    isolateCopies.set(config, copies);
  }
  const policy =
    options === undefined
      ? 'default'
      : `${options.freshMs}:${options.recheckMs}:${options.failureHoldMs}`;
  let held = copies.get(policy);
  if (held === undefined) {
    held = { copy: null };
    copies.set(policy, held);
  }
  return cachedAccessTokenKeys(
    held,
    () => readThroughIsolateShard(shard => readKeySetShard(env, config, shard)),
    options
  );
}

/**
 * The named entrypoint the feed Worker binds with its deployed name as `props.caller`
 * (`UTS_SIGNER_KEYS_ENTRYPOINT`). A service binding delivers `props` to a named entrypoint, as
 * for the STS broker. Placement does not apply to a named entrypoint, so it runs where the feed
 * Worker runs, and asks its isolate's key-set shard in the EU (`readThroughIsolateShard`); the
 * default entrypoint's fetch handler, which placement covers, serves no signer keys. `test/repo`
 * keeps every other config from binding the mint Worker.
 */
export class SignerKeys extends WorkerEntrypoint<Env> implements SignerKeysBinding {
  async signerKeys(request?: unknown): Promise<SignerKeysRead> {
    return await readThroughIsolateShard(shard =>
      signerKeysRead(this.env, readConfig(this.env), this.ctx.props, shard, request)
    );
  }
}
