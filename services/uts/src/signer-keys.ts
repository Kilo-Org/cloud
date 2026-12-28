import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  Es384PublicJwkSchema,
  feedOfFeedKid,
  signerOfPublicJwk,
  signerOfTokenKid,
  UTS_FEED_COUNT,
  UTS_KEY_SET_COPY_MS,
  UTS_KEY_SET_SHARD_DEADLINE_MS,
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
import {
  UTS_FEED_DO_CLASS,
  UTS_KEY_SET_DO_CLASS,
  UTS_SIGNER_DO_CLASS,
  doRpcAuthParam,
  feedRpcIdentity,
  keySetRpcIdentity,
  mintDoRpcAuth,
  signerRpcIdentity,
} from './dos/rpc-auth';
import type { PublicKeysResult } from './dos/UtsSignerDO';
import { getFeedStub, getKeySetShardStub, getSignerStub, KEY_SET_SHARD_COUNT } from './dos/stubs';
import { readConfig, type Env, type UtsConfig } from './env';
import { admitFeedRpcCaller } from './feed-rpc-auth';
import type { FeedPublicKeysResult } from './feed/UtsFeedDO';

/**
 * A key-set shard answers from its copy of the last combined answer for this long after that read
 * started. Each of the 8 shards therefore reads the 16 signer objects and the 2 feed objects at
 * most once per 5 seconds, whatever the number of feed isolates (design 3).
 */
export const SIGNER_KEYS_COPY_MS = UTS_KEY_SET_COPY_MS;

/**
 * How many of the 8 key-set shards a fresh isolate draws its initial shard from. Isolates
 * concentrate on this active cohort (shards 0 and 1) instead of spreading over all 8, so the
 * 16 signer objects and the 2 feed objects normally see at most 2 reads per 5 seconds. All 8
 * shards stay in service: a failed call first moves the isolate to its cohort peer
 * (`readThroughIsolateShard`), and only a peer failure spills to shards 2-7, so a rollback to a
 * release that spreads over all 8, or a cohort failure, keeps every shard reachable. The hourly
 * scheduled cron (`src/scheduled.ts`) refreshes one parked shard (2-7) per hour, so all 6 parked
 * shards stay within a 6-hour persistence window, under the 24-hour fallback limit, and no
 * shard's stored held keys go stale unread.
 */
export const KEY_SET_ACTIVE_SHARD_COUNT = 2;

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
export const KEY_SET_SHARD_DEADLINE_MS = UTS_KEY_SET_SHARD_DEADLINE_MS;

/**
 * Every shard call of an OIDC key eviction, retries included, ends by this deadline, so the
 * emergency removal route answers its retryable 503 inside the admin console's 8-second timeout.
 */
const EVICT_OIDC_KID_DEADLINE_MS = 3 * 1000;

const WAIT_INITIAL_MS = 5;
const WAIT_MAX_MS = 250;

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

/**
 * One signer's held `ES384` OIDC keys, stored beside its `held-keys` entry and not in it: every
 * earlier release refuses a `held-keys` entry that lists one.
 */
const StoredOidcKeysSchema = z.strictObject({
  keys: z.array(Es384PublicJwkSchema).min(1),
  readAt: z.number().int().positive(),
});

/** Splits one signer's held keys into its `held-keys` entry and its OIDC-key entry. */
export function storedSignerEntries(entry: HeldSignerKeys | null): {
  token: HeldSignerKeys | null;
  oidc: HeldSignerKeys | null;
} {
  if (entry === null) return { token: null, oidc: null };
  const { keys, readAt } = entry;
  const oidcKeys = keys.filter(key => key.kty === 'EC');
  return {
    token: { keys: keys.filter(key => key.kty !== 'EC'), readAt },
    oidc: oidcKeys.length === 0 ? null : { keys: oidcKeys, readAt },
  };
}

/**
 * `signers` with the stored OIDC keys of each signer added back. OIDC keys of another read than the
 * token keys beside them, or that do not parse, are left out: the next good read brings them.
 */
export function withStoredOidcKeys(
  signers: ReadonlyArray<HeldSignerKeys | null>,
  storedOidc: readonly unknown[]
): ReadonlyArray<HeldSignerKeys | null> {
  return signers.map((entry, signer) => {
    if (entry === null) return null;
    const oidc = StoredOidcKeysSchema.safeParse(storedOidc[signer]);
    if (
      !oidc.success ||
      oidc.data.readAt !== entry.readAt ||
      oidc.data.keys.some(key => signerOfPublicJwk(key) !== signer)
    ) {
      return entry;
    }
    return { keys: [...entry.keys, ...oidc.data.keys], readAt: entry.readAt };
  });
}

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
 * One kind's held entries as last stored, and when; a `baseline` mark is the persisted copy a
 * restarted shard loaded.
 */
export type StoredKind = {
  entries: ReadonlyArray<HeldSignerKeys | null>;
  at: number;
  baseline?: boolean;
};

/**
 * One key-set shard's state, plain data only: a request never awaits a promise another request
 * started (design 7); it polls `read` instead.
 */
export type SignerKeysCache = {
  held: HeldKeys;
  /**
   * Each kind's stored mark, tracked independently: writing one kind never advances the other
   * kind's mark, so a signer-only write cannot defer a fresher feed `readAt` past the periodic
   * store. A `baseline` mark records the persisted keys a restarted shard loaded, with the
   * earliest persisted read time as `at`, so identical unchanged records are not rewritten.
   */
  stored: { signers: StoredKind | null; feeds: StoredKind | null };
  copy: { answer: SignerKeysAnswer; readAt: number } | null;
  read: { status: 'idle' } | { status: 'reading'; startedAt: number };
};

const noneHeld = (count: number) => Array.from({ length: count }, () => null);

export function newSignerKeysCache(): SignerKeysCache {
  return {
    held: { signers: noneHeld(UTS_SIGNER_COUNT), feeds: noneHeld(UTS_FEED_COUNT) },
    stored: { signers: null, feeds: null },
    copy: null,
    read: { status: 'idle' },
  };
}

/** `answers` without the signer keys whose eviction hold in `kids` is still active at `now`. */
function withoutKids(
  answers: SignerAnswers,
  kids: ReadonlyMap<string, number> | undefined,
  now: number
): SignerAnswers {
  if (kids === undefined || kids.size === 0) return answers;
  return {
    signers: answers.signers.map(answer =>
      answer.status === 'fulfilled' && answer.value.status === 'ok'
        ? {
            ...answer,
            value: {
              ...answer.value,
              keys: answer.value.keys.filter(key => {
                const until = kids.get(key.kid);
                return until === undefined || until <= now;
              }),
            },
          }
        : answer
    ),
    feeds: answers.feeds,
  };
}

/** Drops one signer `kid` from a shard's held keys and copy; read times stay. */
export function evictKid(cache: SignerKeysCache, kid: string): void {
  const keep = (keys: UtsPublicJwk[]) => keys.filter(key => key.kid !== kid);
  cache.held = {
    ...cache.held,
    signers: cache.held.signers.map(entry =>
      entry === null ? null : { ...entry, keys: keep(entry.keys) }
    ),
  };
  if (cache.copy === null) return;
  const { answer, readAt } = cache.copy;
  cache.copy = {
    readAt,
    answer: {
      ...answer,
      signers: answer.signers.map(entry =>
        entry.status === 'ok' ? { ...entry, keys: keep(entry.keys) } : entry
      ),
    },
  };
}

const kidsOf = (entry: HeldSignerKeys | null | undefined) =>
  entry?.keys.map(key => key.kid).join(' ') ?? '';

/**
 * Whether one kind's held entries must be stored at `now`, apart from the other kind: a shard
 * stores signer keys and feed keys under separate storage entries, and a read that changed
 * only one kind must not rewrite the other kind's entry. An all-null array never writes, so
 * persisted keys are never overwritten with no keys. With no stored mark, always; for a
 * baseline mark (the keys a restarted shard loaded), when any entry's kids or `readAt`
 * differ; otherwise when the kids differ, or the mark is at least `HELD_KEYS_STORE_MS` old
 * and an entry's `readAt` advanced. An entry-identical copy is never rewritten for age alone.
 */
export function heldKindEntriesToStore(
  stored: StoredKind | null,
  entries: ReadonlyArray<HeldSignerKeys | null>,
  now: number
): boolean {
  if (entries.every(entry => entry === null)) return false;
  if (stored === null) return true;
  const earlier = stored.entries;
  const sameKids = entries.every((entry, index) => kidsOf(entry) === kidsOf(earlier[index]));
  if (stored.baseline === true) {
    return entries.some(
      (entry, index) =>
        kidsOf(entry) !== kidsOf(earlier[index]) ||
        (entry?.readAt ?? null) !== (earlier[index]?.readAt ?? null)
    );
  }
  if (!sameKids) return true;
  if (now - stored.at < HELD_KEYS_STORE_MS) return false;
  return entries.some(
    (entry, index) =>
      entry !== null && (earlier[index] === null || entry.readAt > earlier[index].readAt)
  );
}

/** One key object's entry before it is named as a signer or a feed object. */
type ObjectEntry =
  | { status: 'ok'; keys: UtsPublicJwk[]; readAt: number }
  | { status: 'misconfigured' | 'unavailable' };

type ObjectAnswer = PromiseSettledResult<
  | { status: 'ok'; keys: UtsPublicJwk[] }
  | { status: 'misconfigured'; reason: string }
  | { status: 'refused'; reason: 'unauthorized' }
  | { status: 'unavailable' }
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
    } else if (answer.value.status === 'misconfigured' || answer.value.status === 'refused') {
      failure = {
        status: 'misconfigured',
        event: `uts.signer_keys.${kind}_misconfigured`,
        error: answer.value.reason,
      };
    } else if (answer.value.status === 'unavailable') {
      failure = {
        status: 'unavailable',
        event: `uts.signer_keys.${kind}_failed`,
        error: 'unavailable',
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
  let waitMs = WAIT_INITIAL_MS;
  while (cache.read.status === 'reading') {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    await scheduler.wait(Math.min(waitMs, remainingMs));
    waitMs = Math.min(waitMs * 2, WAIT_MAX_MS);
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
 * the request waits for the read in flight, or starts the next read itself and awaits it; a read
 * that finishes late never replaces a newer copy or newer held keys. A read starts only when the
 * copy is 5 seconds old and no read is in flight, so `readSigners` runs at most once per 5
 * seconds. Held keys are used only when that awaited/waited-for read fails or misses its deadline
 * (`waitForRead`/`combineSignerKeys`), never served stale while a healthy read is in flight, so a
 * rotation or a removed kid reflects within the copy plus read bound (17 seconds).
 */
export async function signerKeysAnswer(
  cache: SignerKeysCache,
  readSigners: ReadSigners,
  evicted?: ReadonlyMap<string, number>
): Promise<SignerKeysAnswer> {
  const now = Date.now();
  if (cache.copy !== null && now - cache.copy.readAt < SIGNER_KEYS_COPY_MS) {
    return cache.copy.answer;
  }
  if (cache.read.status === 'reading' && now - cache.read.startedAt < SIGNER_READ_DEADLINE_MS) {
    return await waitForRead(cache, cache.read.startedAt);
  }
  cache.read = { status: 'reading', startedAt: now };
  return finishRead(cache, now, withoutKids(await readSigners(now), evicted, Date.now()));
}

/**
 * Every signer's and both feed objects' published keys, read in parallel, each call under the
 * read's deadline with the runtime's own retries bounded by it.
 */
export async function readSignerObjects(
  env: Env,
  config: UtsConfig,
  startedAt: number,
  ctx?: SecretsExecutionContext
): Promise<SignerAnswers> {
  const deadlineAt = startedAt + SIGNER_READ_DEADLINE_MS;
  const retry = stubRetryForDeadline(deadlineAt);
  const [signers, feeds] = await Promise.all([
    Promise.allSettled(
      Array.from({ length: UTS_SIGNER_COUNT }, async (_, signer) => {
        const auth = doRpcAuthParam(
          await mintDoRpcAuth(env, config, ctx, {
            class: UTS_SIGNER_DO_CLASS,
            method: 'publicKeys',
            object: signerRpcIdentity(config, signer),
          })
        );
        if (auth === 'unavailable') throw new Error('do rpc mint unavailable');
        return await withCallScope({ deadlineAt }, () =>
          plainRpcResult(
            getSignerStub(env, config, signer, { retry }).publicKeys(auth, { oidcAlgs: true })
          )
        );
      })
    ),
    Promise.allSettled(
      Array.from({ length: UTS_FEED_COUNT }, async (_, feed) => {
        const auth = doRpcAuthParam(
          await mintDoRpcAuth(env, config, ctx, {
            class: UTS_FEED_DO_CLASS,
            method: 'publicKeys',
            object: feedRpcIdentity(config, feed),
          })
        );
        if (auth === 'unavailable') throw new Error('do rpc mint unavailable');
        return await withCallScope({ deadlineAt }, () =>
          plainRpcResult(getFeedStub(env, config, feed, { retry }).publicKeys(auth))
        );
      })
    ),
  ]);
  return { signers, feeds };
}

/**
 * The key-set shard this isolate asks, chosen at random once per isolate from the active cohort
 * (`KEY_SET_ACTIVE_SHARD_COUNT` shards), so feed isolates concentrate on shards 0 and 1 and the
 * signer objects see at most 2 reads per 5 seconds. 2^32 is a multiple of 2, so each cohort
 * shard gets the same share. It is drawn at the first call, because a Worker cannot draw
 * random values at startup.
 */
let isolateShard: number | null = null;

function randomUint32(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0] ?? 0;
}

/**
 * The cohort shard whose failure moved this isolate to its peer, until the peer also fails and
 * the isolate spills outside the cohort.
 */
let isolateCohortFailure: number | null = null;

/**
 * One read through this isolate's shard. A read still makes exactly one shard call. When that
 * call fails, the isolate first moves to the other active cohort shard (`shard ^ 1`); only when
 * the peer also fails does it spill to a shard drawn at random from shards 2-7. A failure
 * outside the cohort instead moves the isolate to a shard drawn at random from the 7 others, as
 * before, so a mixed-version rollout or rollback (an older release spreads its isolates over
 * all 8 shards) stays safe. 2^32 is not a multiple of 7 (or 6), so the draw favours some shards
 * by less than one part in 600 million. Only the first failure on a shard moves the isolate: a
 * concurrent read that failed on the same shard, or one that finishes after the isolate moved,
 * changes nothing.
 */
export async function readThroughIsolateShard(
  read: (shard: number) => Promise<SignerKeysRead>
): Promise<SignerKeysRead> {
  isolateShard ??= randomUint32() % KEY_SET_ACTIVE_SHARD_COUNT;
  const shard = isolateShard;
  try {
    return await read(shard);
  } catch (error) {
    if (isolateShard === shard) {
      if (shard < KEY_SET_ACTIVE_SHARD_COUNT && isolateCohortFailure === null) {
        isolateCohortFailure = shard;
        isolateShard = shard ^ 1;
      } else if (shard < KEY_SET_ACTIVE_SHARD_COUNT && isolateCohortFailure === (shard ^ 1)) {
        isolateCohortFailure = null;
        isolateShard =
          KEY_SET_ACTIVE_SHARD_COUNT +
          (randomUint32() % (KEY_SET_SHARD_COUNT - KEY_SET_ACTIVE_SHARD_COUNT));
      } else {
        isolateCohortFailure = null;
        isolateShard =
          (shard + 1 + (randomUint32() % (KEY_SET_SHARD_COUNT - 1))) % KEY_SET_SHARD_COUNT;
      }
    }
    throw error;
  }
}

/**
 * One signer-keys read for the binding whose props are `props`, answered by key-set shard
 * `shard`. It answers only the feed Worker of the mint Worker's own environment. Any
 * other caller, or a binding without props, gets `refused` without a shard call. The feed objects'
 * keys and the signers' `ES384` OIDC keys each go only to a caller whose request asks for them
 * (`SignerKeysRequest`); a request that is missing or not valid gets the token keys alone, the
 * answer every feed Worker release accepts.
 */
export async function signerKeysRead(
  env: Env,
  config: UtsConfig,
  props: unknown,
  shard: number,
  request: unknown,
  auth?: unknown
): Promise<SignerKeysRead> {
  const admission = await admitFeedRpcCaller(
    env,
    config,
    props,
    { entrypoint: 'SignerKeys', method: 'jwks' },
    auth
  );
  if (admission.status === 'refused') return { status: 'refused' };
  const asked = SignerKeysRequestSchema.safeParse(request).data;
  const wantsFeeds = asked?.feeds === true;
  if (admission.status === 'unavailable') {
    return {
      status: 'answered',
      answer: {
        signers: Array.from({ length: UTS_SIGNER_COUNT }, (_, index) => ({
          signer: index,
          status: 'unavailable' as const,
        })),
        ...(wantsFeeds
          ? {
              feeds: Array.from({ length: UTS_FEED_COUNT }, (_, index) => ({
                feed: index,
                status: 'unavailable' as const,
              })),
            }
          : {}),
      },
    };
  }
  const read = await readKeySetShard(env, config, shard);
  if (read.status !== 'answered') return read;
  const { feeds, signers, evictedOidcKids, ...rest } = read.answer;
  const wantsOidcKeys = asked?.oidcAlgs === true;
  return {
    status: 'answered',
    answer: {
      ...rest,
      signers: wantsOidcKeys ? signers : signers.map(withoutOidcKeys),
      ...(wantsOidcKeys && evictedOidcKids !== undefined ? { evictedOidcKids } : {}),
      ...(wantsFeeds && feeds !== undefined ? { feeds } : {}),
    },
  };
}

/** `entry` without its `ES384` OIDC keys, which a reader of an earlier release cannot parse. */
export function withoutOidcKeys(entry: SignerKeysEntry): SignerKeysEntry {
  return entry.status === 'ok'
    ? { ...entry, keys: entry.keys.filter(key => key.kty !== 'EC') }
    : entry;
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
    plainRpcResult(getKeySetShardStub(env, config, shard, { retry }).signerKeys({ oidcAlgs: true }))
  );
  if (result.status === 'misconfigured') {
    console.error(
      JSON.stringify({ event: 'uts.signer_keys.shard_misconfigured', shard, error: result.reason })
    );
    return { status: 'misconfigured' };
  }
  return { status: 'answered', answer: result.answer };
}

/**
 * Drops one removed `ES384` OIDC `kid` from all 8 key-set shards. Any shard can hold it, and
 * storage outlives the shard's instance, so a shard that did not confirm throws and the caller
 * retries.
 */
export async function evictOidcKidFromShards(
  env: Env,
  config: UtsConfig,
  ctx: SecretsExecutionContext | undefined,
  kid: string
): Promise<void> {
  const deadlineAt = Date.now() + EVICT_OIDC_KID_DEADLINE_MS;
  const retry = stubRetryForDeadline(deadlineAt);
  const results = await Promise.allSettled(
    Array.from({ length: KEY_SET_SHARD_COUNT }, async (_, shard) => {
      const auth = doRpcAuthParam(
        await mintDoRpcAuth(env, config, ctx, {
          class: UTS_KEY_SET_DO_CLASS,
          method: 'evictOidcKid',
          object: keySetRpcIdentity(config, shard),
        })
      );
      if (auth === 'unavailable') throw new Error('do rpc mint unavailable');
      const result = await withCallScope({ deadlineAt }, () =>
        plainRpcResult(getKeySetShardStub(env, config, shard, { retry }).evictOidcKid(kid, auth))
      );
      if (result.status !== 'evicted') throw new Error(`answered ${result.status}`);
    })
  );
  const failed = results.flatMap((result, shard) =>
    result.status === 'rejected' ? [`shard ${shard}: ${String(result.reason)}`] : []
  );
  if (failed.length > 0) throw new Error(failed.join('; '));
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
  async signerKeys(request?: unknown, auth?: unknown): Promise<SignerKeysRead> {
    return await readThroughIsolateShard(shard =>
      signerKeysRead(this.env, readConfig(this.env), this.ctx.props, shard, request, auth)
    );
  }
}
