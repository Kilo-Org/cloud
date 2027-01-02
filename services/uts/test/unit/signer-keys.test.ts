import {
  feedKid,
  oidcKid,
  tokenKid,
  UTS_FEED_COUNT,
  UTS_SIGNER_COUNT,
  UTS_SIGNER_KEYS_HOLD_MS,
  type UtsPublicJwk,
} from '@kilocode/uts-contracts';
import { env as runtimeEnv } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type * as RpcAuthModule from '../../src/dos/rpc-auth';
import type * as StubsModule from '../../src/dos/stubs';
import { KEY_SET_SHARD_COUNT } from '../../src/dos/stubs';
import type { PublicKeysResult, UtsSignerDO } from '../../src/dos/UtsSignerDO';
import type { Env, UtsConfig } from '../../src/env';
import type { FeedPublicKeysResult } from '../../src/feed/UtsFeedDO';
import {
  combineSignerKeys,
  HELD_KEYS_STORE_MS,
  heldKindEntriesToStore,
  invalidateSignerKeysAuthCaches,
  KEY_SET_ACTIVE_SHARD_COUNT,
  newSignerKeysCache,
  readSignerObjects,
  readThroughIsolateShard,
  readStoredFeedKeys,
  readStoredSignerKeys,
  SIGNER_KEYS_COPY_MS,
  SIGNER_READ_DEADLINE_MS,
  signerKeysAnswer,
  StoredFeedKeysSchema,
  storedSignerEntries,
  StoredSignerKeysSchema,
  withStoredOidcKeys,
  type HeldKeys,
  type ReadSigners,
  type SignerAnswers,
  type SignerKeysCache,
} from '../../src/signer-keys';

type RpcTarget = { class: string; method: string; object: string };
type MintResult =
  | { status: 'token'; token: string }
  | { status: 'unavailable' }
  | { status: 'misconfigured' };
type MintOptions = { nowMs?: number; bundleTimeoutMs?: number };

const rpcHarness = vi.hoisted(() => ({
  mints: [] as Array<{ target: RpcTarget; options: MintOptions | undefined }>,
  mintImpl: null as
    | null
    | ((target: RpcTarget, options: MintOptions | undefined) => Promise<MintResult>),
  signerStubs: [] as Array<{ signer: number; options: unknown }>,
  feedStubs: [] as Array<{ feed: number; options: unknown }>,
  signerCalls: [] as Array<{ signer: number; auth: string; options: unknown }>,
  feedCalls: [] as Array<{ feed: number; auth: string }>,
  publicKeysImpl: null as null | ((kind: 'signer' | 'feed', index: number) => Promise<unknown>),
  verifyMock: null as null | (() => { mode: 'verified' | 'refused' | 'unavailable' }),
  verifyCalls: [] as Array<{ method: string; deadlineAt: number | undefined }>,
}));

vi.mock('../../src/dos/rpc-auth', async importOriginal => {
  const actual = await importOriginal<typeof RpcAuthModule>();
  return {
    ...actual,
    mintDoRpcAuth: (async (
      _env: Parameters<typeof actual.mintDoRpcAuth>[0],
      _config: Parameters<typeof actual.mintDoRpcAuth>[1],
      _ctx: Parameters<typeof actual.mintDoRpcAuth>[2],
      target: Parameters<typeof actual.mintDoRpcAuth>[3],
      options?: Parameters<typeof actual.mintDoRpcAuth>[4]
    ) => {
      rpcHarness.mints.push({ target, options });
      if (rpcHarness.mintImpl !== null) return await rpcHarness.mintImpl(target, options);
      return { status: 'token' as const, token: `v2.${'A'.repeat(64)}` };
    }) as typeof actual.mintDoRpcAuth,
    verifyDoRpcAuth: (async (...args: Parameters<typeof actual.verifyDoRpcAuth>) => {
      rpcHarness.verifyCalls.push({ method: args[3].method, deadlineAt: args[6] });
      return rpcHarness.verifyMock?.() ?? { mode: 'verified' as const };
    }) as typeof actual.verifyDoRpcAuth,
  };
});

vi.mock('../../src/dos/stubs', async importOriginal => {
  const actual = await importOriginal<typeof StubsModule>();
  const stubFor = (kind: 'signer' | 'feed', index: number) => ({
    publicKeys: async (auth: string, options?: unknown) => {
      if (kind === 'signer') {
        rpcHarness.signerCalls.push({ signer: index, auth, options });
      } else {
        rpcHarness.feedCalls.push({ feed: index, auth });
      }
      if (rpcHarness.publicKeysImpl !== null) {
        return await rpcHarness.publicKeysImpl(kind, index);
      }
      return kind === 'signer'
        ? { status: 'ok', signer: index, keys: [] }
        : { status: 'ok', feed: index, keys: [] };
    },
  });
  return {
    ...actual,
    getSignerStub: (
      _env: Parameters<typeof actual.getSignerStub>[0],
      _config: Parameters<typeof actual.getSignerStub>[1],
      signer: number,
      options?: Parameters<typeof actual.getSignerStub>[3]
    ) => {
      rpcHarness.signerStubs.push({ signer, options });
      return stubFor('signer', signer);
    },
    getFeedStub: (
      _env: Parameters<typeof actual.getFeedStub>[0],
      _config: Parameters<typeof actual.getFeedStub>[1],
      feed: number,
      options?: Parameters<typeof actual.getFeedStub>[3]
    ) => {
      rpcHarness.feedStubs.push({ feed, options });
      return stubFor('feed', feed);
    },
  };
});

const T0 = 1_800_000_000_000;

function keysOf(signer: number, generation = 0): UtsPublicJwk[] {
  const x = `${String(generation).padStart(3, '0')}${'B'.repeat(40)}`;
  return [{ kty: 'OKP', crv: 'Ed25519', x, kid: tokenKid(signer, x), alg: 'EdDSA', use: 'sig' }];
}

function answer(signer: number, generation = 0): PromiseSettledResult<PublicKeysResult> {
  return {
    status: 'fulfilled',
    value: { status: 'ok', signer, keys: keysOf(signer, generation) },
  };
}

const all = (generation = 0) =>
  Array.from({ length: UTS_SIGNER_COUNT }, (_, signer) => answer(signer, generation));
const failed: PromiseSettledResult<PublicKeysResult> = {
  status: 'rejected',
  reason: new Error('Durable Object reset because its code was updated'),
};
const refused: PromiseSettledResult<PublicKeysResult> = {
  status: 'fulfilled',
  value: { status: 'misconfigured', reason: 'signer object was not created by its signer name' },
};

function feedKeysOf(feed: number, generation = 0): UtsPublicJwk[] {
  const x = `${String(generation).padStart(3, '0')}${'F'.repeat(40)}`;
  return [{ kty: 'OKP', crv: 'Ed25519', x, kid: feedKid(feed, x), alg: 'EdDSA', use: 'sig' }];
}

const allFeeds = (generation = 0): Array<PromiseSettledResult<FeedPublicKeysResult>> =>
  Array.from({ length: UTS_FEED_COUNT }, (_, feed) => ({
    status: 'fulfilled',
    value: { status: 'ok', feed, keys: feedKeysOf(feed, generation) },
  }));

const noneHeld = (): HeldKeys => ({
  signers: Array.from({ length: UTS_SIGNER_COUNT }, () => null),
  feeds: Array.from({ length: UTS_FEED_COUNT }, () => null),
});

/** `combineSignerKeys` over these signer answers, with every feed object answering. */
const combine = (
  signers: SignerAnswers['signers'],
  held: HeldKeys,
  readAt: number,
  now: number,
  feeds: SignerAnswers['feeds'] = allFeeds()
) => combineSignerKeys({ signers, feeds }, held, readAt, now);

/** A key-object reader that answers `signers`, every feed object beside them, and counts reads. */
function reader(
  signers: () => Promise<SignerAnswers['signers']>
): ReadSigners & { reads: number[] } {
  const reads: number[] = [];
  return Object.assign(
    async (startedAt: number) => {
      reads.push(startedAt);
      return { signers: await signers(), feeds: allFeeds() };
    },
    { reads }
  );
}

async function answerAt(at: number, readSigners: ReadSigners) {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
  try {
    return await signerKeysAnswer(cache, readSigners);
  } finally {
    clock.mockRestore();
  }
}

let errors: MockInstance<typeof console.error>;
let cache: SignerKeysCache;

beforeEach(() => {
  cache = newSignerKeysCache();
  errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  rpcHarness.mints.length = 0;
  rpcHarness.mintImpl = null;
  rpcHarness.signerStubs.length = 0;
  rpcHarness.feedStubs.length = 0;
  rpcHarness.signerCalls.length = 0;
  rpcHarness.feedCalls.length = 0;
  rpcHarness.publicKeysImpl = null;
  rpcHarness.verifyMock = null;
  rpcHarness.verifyCalls.length = 0;
  invalidateSignerKeysAuthCaches();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('combineSignerKeys', () => {
  it('gives every signer that answered its keys at the read time, and holds them', () => {
    const { answer: combined, held } = combine(all(), noneHeld(), T0, T0);
    expect(combined.signers.map(entry => entry.signer)).toEqual(
      Array.from({ length: UTS_SIGNER_COUNT }, (_, signer) => signer)
    );
    expect(combined.signers[3]).toEqual({ signer: 3, status: 'ok', keys: keysOf(3), readAt: T0 });
    expect(held.signers[3]).toEqual({ keys: keysOf(3), readAt: T0 });
    expect(combined.feeds).toEqual(
      [0, 1].map(feed => ({ feed, status: 'ok', keys: feedKeysOf(feed), readAt: T0 }))
    );
    expect(held.feeds[1]).toEqual({ keys: feedKeysOf(1), readAt: T0 });
    // A read that answered every object names no held signer.
    expect(combined.heldSigners).toBeUndefined();
  });

  it("stands in a failed or refused signer's held keys, with the time they were read", () => {
    const { held } = combine(all(), noneHeld(), T0, T0);
    const answers = all(1);
    answers[4] = failed;
    answers[9] = refused;
    const later = T0 + 60_000;
    const { answer: combined, held: after } = combine(answers, held, later, later);
    expect(combined.signers[4]).toEqual({ signer: 4, status: 'ok', keys: keysOf(4), readAt: T0 });
    expect(combined.signers[9]).toEqual({ signer: 9, status: 'ok', keys: keysOf(9), readAt: T0 });
    expect(combined.signers[0]).toEqual({
      signer: 0,
      status: 'ok',
      keys: keysOf(0, 1),
      readAt: later,
    });
    expect(after.signers[4]).toEqual({ keys: keysOf(4), readAt: T0 });
    expect(combined.heldSigners).toEqual([4, 9]);
    // The same signers are the incomplete ones: a kid either lacks is a retry, not an unknown key.
    expect(combined.incompleteSigners).toEqual([4, 9]);
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining('"event":"uts.signer_keys.signer_failed","signer":4')
    );
  });

  it('answers the failure of a signer with no keys under 24 hours old', () => {
    const { held } = combine(all(), noneHeld(), T0, T0);
    const answers = all();
    answers[4] = failed;
    answers[9] = refused;
    const late = T0 + UTS_SIGNER_KEYS_HOLD_MS;
    const { answer: combined } = combine(answers, held, late, late);
    expect(combined.signers[4]).toEqual({ signer: 4, status: 'unavailable' });
    expect(combined.signers[9]).toEqual({ signer: 9, status: 'misconfigured' });
    expect(combined.incompleteSigners).toEqual([4, 9]);
    const { answer: cold } = combine(answers, noneHeld(), T0, T0);
    expect(cold.signers[4]).toEqual({ signer: 4, status: 'unavailable' });
  });

  it('keeps newer held keys over the answer of a read that started earlier', () => {
    const { held } = combine(all(1), noneHeld(), T0 + 10, T0 + 10);
    const { answer: combined, held: after } = combine(all(0), held, T0, T0 + 20);
    expect(combined.signers[2]).toEqual({
      signer: 2,
      status: 'ok',
      keys: keysOf(2, 1),
      readAt: T0 + 10,
    });
    expect(after.signers[2]).toEqual({ keys: keysOf(2, 1), readAt: T0 + 10 });
  });

  it("stands in a failed or refused feed object's held keys, and its failure once none are held", () => {
    const { held } = combine(all(), noneHeld(), T0, T0);
    const feeds = allFeeds(1);
    feeds[0] = { status: 'rejected', reason: new Error('Durable Object overloaded') };
    feeds[1] = {
      status: 'fulfilled',
      value: { status: 'misconfigured', reason: 'feed object was not created by its feed name' },
    };
    const later = T0 + 60_000;
    const { answer: combined, held: after } = combine(all(1), held, later, later, feeds);
    expect(combined.feeds).toEqual([
      { feed: 0, status: 'ok', keys: feedKeysOf(0), readAt: T0 },
      { feed: 1, status: 'ok', keys: feedKeysOf(1), readAt: T0 },
    ]);
    expect(after.feeds[0]).toEqual({ keys: feedKeysOf(0), readAt: T0 });
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining('"event":"uts.signer_keys.feed_failed","feed":0')
    );
    const late = T0 + UTS_SIGNER_KEYS_HOLD_MS;
    const { answer: expired } = combine(all(), held, late, late, feeds);
    expect(expired.feeds).toEqual([
      { feed: 0, status: 'unavailable' },
      { feed: 1, status: 'misconfigured' },
    ]);
  });
});

describe('signerKeysAnswer', () => {
  it('answers from its copy for 2 seconds, then reads the signers again', async () => {
    const read = reader(async () => all());
    await answerAt(T0, read);
    await answerAt(T0 + SIGNER_KEYS_COPY_MS - 1, read);
    expect(read.reads).toEqual([T0]);
    await answerAt(T0 + SIGNER_KEYS_COPY_MS, read);
    expect(read.reads).toEqual([T0, T0 + SIGNER_KEYS_COPY_MS]);
  });

  it('makes one read for concurrent requests to a shard', async () => {
    const { promise: release, resolve } = Promise.withResolvers<void>();
    const read = reader(async () => {
      await release;
      return all();
    });
    vi.spyOn(Date, 'now').mockReturnValue(T0);
    const pending = Array.from({ length: 8 }, () => signerKeysAnswer(cache, read));
    resolve();
    const answers = await Promise.all(pending);
    expect(new Set(answers).size).toBe(1);
    expect(read.reads).toEqual([T0]);
  });

  it("stands in a failed signer's held keys on the next read", async () => {
    let answers = all();
    const read = reader(async () => answers);
    await answerAt(T0, read);
    answers = all(1);
    answers[6] = failed;
    const next = await answerAt(T0 + SIGNER_KEYS_COPY_MS, read);
    expect(next.signers[6]).toEqual({ signer: 6, status: 'ok', keys: keysOf(6), readAt: T0 });
    expect(next.signers[7]).toMatchObject({ keys: keysOf(7, 1), readAt: T0 + SIGNER_KEYS_COPY_MS });
  });

  it('answers a waiting request from the held keys when the read it waits for misses its deadline', async () => {
    let hang = false;
    const read = reader(async () =>
      hang ? await new Promise<SignerAnswers['signers']>(() => undefined) : all()
    );
    await answerAt(T0, read);
    hang = true;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(T0 + SIGNER_KEYS_COPY_MS);
    void signerKeysAnswer(cache, read);
    clock.mockReturnValue(T0 + SIGNER_KEYS_COPY_MS + 1);
    const waiting = signerKeysAnswer(cache, read);
    clock.mockReturnValue(T0 + SIGNER_KEYS_COPY_MS + SIGNER_READ_DEADLINE_MS);
    const answered = await waiting;
    expect(answered.signers.every(entry => entry.status === 'ok' && entry.readAt === T0)).toBe(
      true
    );
    expect(answered.heldSigners).toEqual(
      Array.from({ length: UTS_SIGNER_COUNT }, (_, signer) => signer)
    );
    expect(answered.incompleteSigners).toEqual(
      Array.from({ length: UTS_SIGNER_COUNT }, (_, signer) => signer)
    );
    expect(read.reads).toEqual([T0, T0 + SIGNER_KEYS_COPY_MS]);
  });

  it('backs off waiting for a reading shard exponentially up to a 250ms cap and clamps to the deadline', async () => {
    const read = reader(async () => await new Promise<SignerAnswers['signers']>(() => undefined));
    let now = T0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const waits: number[] = [];
    vi.spyOn(scheduler, 'wait').mockImplementation(async ms => {
      waits.push(ms);
      now += ms;
    });
    void signerKeysAnswer(cache, read);
    const answered = await signerKeysAnswer(cache, read);
    expect(answered.incompleteSigners).toHaveLength(UTS_SIGNER_COUNT);
    expect(waits.length).toBeLessThanOrEqual(25);
    expect(waits.slice(0, 7)).toEqual([5, 10, 20, 40, 80, 160, 250]);
    expect(waits.every(ms => ms > 0 && ms <= 250)).toBe(true);
    expect(waits.reduce((total, ms) => total + ms, 0)).toBe(SIGNER_READ_DEADLINE_MS);
  });

  it('keeps the newer copy and keys when an older read finishes late', async () => {
    const { promise: oldAnswer, resolve: releaseOld } = Promise.withResolvers<void>();
    let call = 0;
    const read = reader(async () => {
      call += 1;
      if (call === 1) {
        await oldAnswer;
        return all(0);
      }
      return all(1);
    });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(T0);
    const late = signerKeysAnswer(cache, read);
    clock.mockReturnValue(T0 + SIGNER_READ_DEADLINE_MS);
    const newer = await signerKeysAnswer(cache, read);
    expect(newer.signers[0]).toMatchObject({ keys: keysOf(0, 1) });
    releaseOld();
    expect((await late).signers[0]).toMatchObject({ keys: keysOf(0, 1) });
    clock.mockReturnValue(T0 + SIGNER_READ_DEADLINE_MS + 1);
    const copy = await signerKeysAnswer(cache, read);
    expect(copy.signers[0]).toMatchObject({ keys: keysOf(0, 1) });
    expect(read.reads).toEqual([T0, T0 + SIGNER_READ_DEADLINE_MS]);
  });

  it('reads the signers at most once per shard per copy window, however many isolates ask', async () => {
    const shards = Array.from({ length: KEY_SET_SHARD_COUNT }, () => ({
      cache: newSignerKeysCache(),
      read: reader(async () => all()),
    }));
    let now = T0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    // 1,000 feed isolates, each asking once per 10 seconds on the shard its isolate drew: 100
    // concurrent asks every 100 ms for 10 seconds.
    for (let step = 0; step < 100; step += 1) {
      now = T0 + step * 100;
      await Promise.all(
        Array.from({ length: 100 }, async (_, ask) => {
          const shard = shards[(step * 100 + ask) % KEY_SET_SHARD_COUNT];
          if (shard === undefined) throw new Error('no shard');
          return await signerKeysAnswer(shard.cache, shard.read);
        })
      );
    }
    expect(SIGNER_KEYS_COPY_MS).toBe(5_000);
    for (const { read } of shards) {
      expect(read.reads).toEqual([0, 5000].map(offset => T0 + offset));
    }
  });
});

describe('heldKindEntriesToStore', () => {
  it('stores nothing while no keys are held, then the first held keys', async () => {
    expect(heldKindEntriesToStore(null, cache.held.signers, T0)).toBe(false);
    expect(heldKindEntriesToStore(null, cache.held.feeds, T0)).toBe(false);
    await answerAt(
      T0,
      reader(async () => all())
    );
    expect(heldKindEntriesToStore(null, cache.held.signers, T0)).toBe(true);
    expect(heldKindEntriesToStore(null, cache.held.feeds, T0)).toBe(true);
  });

  it('stores again when a signer changes its kids, or once the stored copy is 10 minutes old', async () => {
    let answers = all();
    const read = reader(async () => answers);
    await answerAt(T0, read);
    cache.stored = {
      signers: { entries: cache.held.signers, at: T0 },
      feeds: { entries: cache.held.feeds, at: T0 },
    };
    await answerAt(T0 + SIGNER_KEYS_COPY_MS, read);
    expect(
      heldKindEntriesToStore(cache.stored.signers, cache.held.signers, T0 + SIGNER_KEYS_COPY_MS)
    ).toBe(false);
    expect(
      heldKindEntriesToStore(cache.stored.signers, cache.held.signers, T0 + HELD_KEYS_STORE_MS)
    ).toBe(true);
    answers = all();
    answers[5] = answer(5, 1);
    await answerAt(T0 + 2 * SIGNER_KEYS_COPY_MS, read);
    expect(
      heldKindEntriesToStore(cache.stored.signers, cache.held.signers, T0 + 2 * SIGNER_KEYS_COPY_MS)
    ).toBe(true);
  });

  it('stores the feed keys beside the signer keys, and writes the signer array alone to held-keys', async () => {
    await answerAt(
      T0,
      reader(async () => all())
    );
    const { signers, feeds } = cache.held;
    // The `held-keys` entry is the base release's signer array, so a rollback of the mint Worker
    // parses it with the schema the release before feed keys used.
    expect(heldKindEntriesToStore(null, signers, T0)).toBe(true);
    expect(StoredSignerKeysSchema.parse(signers)).toEqual(signers);
    expect(Array.isArray(StoredSignerKeysSchema.parse(signers))).toBe(true);
    expect(JSON.stringify(signers)).not.toContain('feeds');
    const swapped = [...signers];
    [swapped[1], swapped[2]] = [swapped[2] ?? null, swapped[1] ?? null];
    expect(StoredSignerKeysSchema.safeParse(swapped).success).toBe(false);
    expect(StoredSignerKeysSchema.safeParse(signers.slice(1)).success).toBe(false);
    expect(StoredSignerKeysSchema.safeParse(feeds).success).toBe(false);
    // The feed keys live in their own entry, with the same rule for its feed kids.
    expect(StoredFeedKeysSchema.parse(feeds)).toEqual(feeds);
    const swappedFeeds = [...feeds];
    [swappedFeeds[0], swappedFeeds[1]] = [swappedFeeds[1] ?? null, swappedFeeds[0] ?? null];
    expect(StoredFeedKeysSchema.safeParse(swappedFeeds).success).toBe(false);
    expect(StoredFeedKeysSchema.safeParse(signers).success).toBe(false);
    // Each entry reads back on its own; an entry of the other kind names no keys.
    expect(readStoredSignerKeys(signers)).toEqual(signers);
    expect(readStoredFeedKeys(feeds)).toEqual(feeds);
    expect(readStoredFeedKeys(signers)).toBeNull();
    expect(readStoredSignerKeys(feeds)).toBeNull();
    expect(readStoredSignerKeys({ signers, feeds })).toBeNull();
  });
});

describe('heldKindEntriesToStore per kind', () => {
  const heldAll = (readAt = T0, generation = 0) => ({
    signers: Array.from({ length: UTS_SIGNER_COUNT }, (_, signer) => ({
      keys: keysOf(signer, generation),
      readAt,
    })),
    feeds: Array.from({ length: UTS_FEED_COUNT }, (_, feed) => ({
      keys: feedKeysOf(feed, generation),
      readAt,
    })),
  });

  it('stores a kind with no stored mark, never an all-null kind, and neither kind when a fresh copy lists the same kids', () => {
    expect(heldKindEntriesToStore(null, heldAll().signers, T0)).toBe(true);
    expect(heldKindEntriesToStore(null, heldAll().feeds, T0)).toBe(true);
    expect(
      heldKindEntriesToStore(
        null,
        Array.from({ length: UTS_SIGNER_COUNT }, () => null),
        T0
      )
    ).toBe(false);
    const fresh = heldAll();
    const storedSigners = { entries: fresh.signers, at: T0 };
    const storedFeeds = { entries: fresh.feeds, at: T0 };
    // A newer read time for the same kids is not yet a store for either kind.
    expect(heldKindEntriesToStore(storedSigners, heldAll(T0 + 5_000).signers, T0 + 5_000)).toBe(
      false
    );
    expect(heldKindEntriesToStore(storedFeeds, heldAll(T0 + 5_000).feeds, T0 + 5_000)).toBe(false);
  });

  it('stores only the kind whose kids changed, never the unchanged kind beside it', () => {
    const base = heldAll();
    const storedSigners = { entries: base.signers, at: T0 };
    const storedFeeds = { entries: base.feeds, at: T0 };
    const signerChanged = heldAll(T0 + 5_000);
    signerChanged.signers[0] = { keys: keysOf(0, 1), readAt: T0 + 5_000 };
    expect(heldKindEntriesToStore(storedSigners, signerChanged.signers, T0 + 5_000)).toBe(true);
    expect(heldKindEntriesToStore(storedFeeds, signerChanged.feeds, T0 + 5_000)).toBe(false);
    const feedChanged = heldAll(T0 + 5_000);
    feedChanged.feeds[1] = { keys: feedKeysOf(1, 1), readAt: T0 + 5_000 };
    expect(heldKindEntriesToStore(storedSigners, feedChanged.signers, T0 + 5_000)).toBe(false);
    expect(heldKindEntriesToStore(storedFeeds, feedChanged.feeds, T0 + 5_000)).toBe(true);
  });

  it('stores a kind whose read time changed under a baseline or aged mark, and an identical copy never', () => {
    const base = heldAll();
    const baselineFeeds = { entries: base.feeds, at: T0, baseline: true };
    expect(heldKindEntriesToStore(baselineFeeds, heldAll().feeds, T0)).toBe(false);
    expect(heldKindEntriesToStore(baselineFeeds, heldAll(T0 + 5_000).feeds, T0 + 5_000)).toBe(true);
    const agedSigners = { entries: base.signers, at: T0 };
    expect(heldKindEntriesToStore(agedSigners, heldAll().signers, T0 + HELD_KEYS_STORE_MS)).toBe(
      false
    );
    expect(
      heldKindEntriesToStore(
        agedSigners,
        heldAll(T0 + HELD_KEYS_STORE_MS).signers,
        T0 + HELD_KEYS_STORE_MS
      )
    ).toBe(true);
    // An aged mark stores only an advanced read time, never an older one.
    expect(
      heldKindEntriesToStore(agedSigners, heldAll(T0 - 5_000).signers, T0 + HELD_KEYS_STORE_MS)
    ).toBe(false);
  });

  it('keeps the feed mark at t=0 through a signer-only write at 5 minutes, so the fresher feed read stores at 11 minutes', () => {
    const stored = {
      signers: { entries: heldAll().signers, at: T0 },
      feeds: { entries: heldAll().feeds, at: T0 },
    };
    const at5m = heldAll(T0 + 5 * 60_000);
    at5m.signers[0] = { keys: keysOf(0, 1), readAt: T0 + 5 * 60_000 };
    // Signers rotate at 5 minutes: signers store, feeds (same kids, newer readAt) do not.
    expect(heldKindEntriesToStore(stored.signers, at5m.signers, T0 + 5 * 60_000)).toBe(true);
    expect(heldKindEntriesToStore(stored.feeds, at5m.feeds, T0 + 5 * 60_000)).toBe(false);
    // Only the signers mark advances; the feeds mark stays at t=0.
    stored.signers = { entries: at5m.signers, at: T0 + 5 * 60_000 };
    expect(stored.feeds.at).toBe(T0);
    // Feed 0 then fails, so its held entry keeps the fresher 5-minute read time; at 11 minutes
    // the aged feed mark stores it (feed 1 read at 11 minutes beside it).
    const at11m = heldAll(T0 + 11 * 60_000);
    at11m.feeds[0] = { keys: feedKeysOf(0), readAt: T0 + 5 * 60_000 };
    expect(heldKindEntriesToStore(stored.feeds, at11m.feeds, T0 + 11 * 60_000)).toBe(true);
    expect(at11m.feeds[0]?.readAt).toBe(T0 + 5 * 60_000);
  });
});

describe('readThroughIsolateShard', () => {
  const refusedRead = { status: 'refused' } as const;

  /** The shard this isolate asks now, through one read that answers. */
  async function currentShard(): Promise<number> {
    let asked: number | null = null;
    await readThroughIsolateShard(async shard => {
      asked = shard;
      return refusedRead;
    });
    if (asked === null) throw new Error('no shard asked');
    return asked;
  }

  const failOnce = () =>
    expect(
      readThroughIsolateShard(async () => {
        throw new Error('Durable Object overloaded');
      })
    ).rejects.toThrow('overloaded');

  it('draws its initial shard from the active cohort, keeps it while it answers, fails over to the cohort peer first, and spills only when the peer also fails', async () => {
    const first = await currentShard();
    // The first draw in this isolate comes from the active cohort (shards 0 and 1), not all 8.
    expect(KEY_SET_ACTIVE_SHARD_COUNT).toBe(2);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThan(KEY_SET_ACTIVE_SHARD_COUNT);
    expect(await currentShard()).toBe(first);
    await failOnce();
    // First failure in the cohort moves to the peer cohort shard, deterministically.
    expect(await currentShard()).toBe(first ^ 1);
    await failOnce();
    // The peer also failed, so the isolate spills to a parked shard, never back to `first`.
    const spilled = await currentShard();
    expect(spilled).toBeGreaterThanOrEqual(KEY_SET_ACTIVE_SHARD_COUNT);
    expect(spilled).toBeLessThan(KEY_SET_SHARD_COUNT);
    await failOnce();
    // A failure outside the cohort moves to a different one of all 8 shards, as before.
    const outside = await currentShard();
    expect(outside).not.toBe(spilled);
    expect(outside).toBeGreaterThanOrEqual(0);
    expect(outside).toBeLessThan(KEY_SET_SHARD_COUNT);
  });

  it('moves once when concurrent reads fail on the same shard', async () => {
    const failed = await currentShard();
    const draws = vi.spyOn(crypto, 'getRandomValues');
    const { promise: release, resolve } = Promise.withResolvers<void>();
    const asked: number[] = [];
    const reads = Array.from({ length: 4 }, () =>
      readThroughIsolateShard(async shard => {
        asked.push(shard);
        await release;
        throw new Error('Durable Object reset');
      })
    );
    resolve();
    const settled = await Promise.allSettled(reads);
    expect(settled.every(outcome => outcome.status === 'rejected')).toBe(true);
    expect(asked).toEqual([failed, failed, failed, failed]);
    // One move only: a cohort failure moves deterministically to the peer (no draw), a
    // failure outside the cohort draws once from the other 7.
    expect(draws.mock.calls.length).toBeLessThanOrEqual(1);
    const moved = await currentShard();
    expect(moved).not.toBe(failed);
    if (failed < KEY_SET_ACTIVE_SHARD_COUNT) expect(moved).toBe(failed ^ 1);
  });
});

describe('held ES384 OIDC keys', () => {
  const oidcKeyOf = (signer: number): UtsPublicJwk => ({
    kty: 'EC',
    crv: 'P-384',
    x: 'X'.repeat(64),
    y: 'Y'.repeat(64),
    kid: oidcKid(signer, 'T'.repeat(43)),
    alg: 'ES384',
    use: 'sig',
  });
  const held = Array.from({ length: UTS_SIGNER_COUNT }, (_, signer) =>
    signer === 5 ? null : { keys: [...keysOf(signer), oidcKeyOf(signer)], readAt: T0 }
  );

  it('are stored beside held-keys entries every earlier release still reads, and load back', () => {
    const stored = held.map(storedSignerEntries);
    const token = stored.map(entry => entry.token);
    expect(StoredSignerKeysSchema.safeParse(held).success).toBe(false);
    expect(StoredSignerKeysSchema.parse(token)).toEqual(token);
    expect(
      withStoredOidcKeys(
        token,
        stored.map(entry => entry.oidc)
      )
    ).toEqual(held);
  });

  it('are left out when they are absent, malformed, of another read or of another signer', () => {
    const entry = { keys: keysOf(0), readAt: T0 };
    for (const oidc of [
      undefined,
      null,
      { keys: 'x', readAt: T0 },
      { keys: [oidcKeyOf(0)], readAt: T0 - 1 },
      { keys: [oidcKeyOf(1)], readAt: T0 },
    ]) {
      expect(withStoredOidcKeys([entry], [oidc])).toEqual([entry]);
    }
  });
});

describe('ML-DSA-87 (AKP) rollback-floor support', () => {
  it('parses, imports, signs, and verifies ML-DSA-87 private/public JWKs and id_token_hint', async () => {
    const { calculateJwkThumbprint, exportJWK, generateKeyPair, SignJWT, compactVerify } =
      await import('jose');
    const { tokenKid, UtsPublicJwkSchema, UTS_ID_TOKEN_JWT_TYPE } =
      await import('@kilocode/uts-contracts');
    const { PrivateJwkSchema, importSigningKey } = await import('../../src/keys/ed25519');
    const { verifyIdTokenHint } = await import('../../src/oauth/id-token-hint');

    const pair = await generateKeyPair('ML-DSA-87', { extractable: true });
    const exported = await exportJWK(pair.privateKey);
    const privateJwk = PrivateJwkSchema.parse(exported);
    expect(privateJwk.kty).toBe('AKP');

    const signingKey = await importSigningKey(privateJwk);
    const thumbprint = await calculateJwkThumbprint({
      kty: 'AKP',
      alg: 'ML-DSA-87',
      pub: privateJwk.kty === 'AKP' ? privateJwk.pub : '',
    });
    const kid = tokenKid(0, thumbprint);
    const publicJwk = UtsPublicJwkSchema.parse({
      kty: 'AKP',
      alg: 'ML-DSA-87',
      pub: privateJwk.kty === 'AKP' ? privateJwk.pub : '',
      kid,
      use: 'sig',
    });

    const issuer = 'https://uts.kiloapps.io';
    const jwt = await new SignJWT({ iss: issuer, aud: 'kilo-web', sub: 'user-1' })
      .setProtectedHeader({ alg: 'ML-DSA-87', typ: UTS_ID_TOKEN_JWT_TYPE, kid })
      .sign(signingKey);
    const verified = await compactVerify(jwt, pair.publicKey, { algorithms: ['ML-DSA-87'] });
    expect(JSON.parse(new TextDecoder().decode(verified.payload))).toMatchObject({
      iss: issuer,
      aud: 'kilo-web',
    });

    const fakeConfig = { endpoints: { issuer } } as Parameters<typeof verifyIdTokenHint>[1];
    const ok = await verifyIdTokenHint(jwt, fakeConfig, async () => ({
      status: 'found',
      key: publicJwk,
    }));
    expect(ok).toEqual({ status: 'valid', clientId: 'kilo-web', subject: 'user-1' });

    // Mismatched header alg vs stored key alg is rejected
    const badAlg = await verifyIdTokenHint(jwt, fakeConfig, async () => ({
      status: 'found',
      key: { ...publicJwk, kty: 'OKP', crv: 'Ed25519', x: 'AAAA', alg: 'EdDSA' } as never,
    }));
    expect(badAlg).toEqual({ status: 'invalid' });
  });
});

const rpcConfig = { environment: 'development', jurisdiction: 'none' } as unknown as UtsConfig;
const rpcEnv = (secret: string): Env => ({ UTS_DO_RPC_HMAC_KEY: secret }) as unknown as Env;

function signerStub(): DurableObjectStub<UtsSignerDO> {
  const namespace = (
    runtimeEnv as unknown as { UTS_SIGNER_DO: DurableObjectNamespace<UtsSignerDO> }
  ).UTS_SIGNER_DO;
  return namespace.getByName('development:signer:00');
}

describe('readSignerObjects auth reuse and deadlines', () => {
  it('reuses bucketed tokens across refreshes, fingerprints the secret source once per read, and forwards deadlineAt', async () => {
    const env = rpcEnv('do-rpc-signer-cache-fixture-key-0001');
    const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
    const digest = vi.spyOn(crypto.subtle, 'digest');
    const first = await readSignerObjects(env, rpcConfig, T0);
    expect(first.signers.every(result => result.status === 'fulfilled')).toBe(true);
    expect(first.feeds.every(result => result.status === 'fulfilled')).toBe(true);
    expect(rpcHarness.mints).toHaveLength(UTS_SIGNER_COUNT + UTS_FEED_COUNT);
    expect(rpcHarness.mints.every(entry => entry.options?.nowMs === T0)).toBe(true);
    expect(digest).toHaveBeenCalledTimes(1);
    expect(rpcHarness.signerCalls).toHaveLength(UTS_SIGNER_COUNT);
    expect(
      rpcHarness.signerCalls.every(
        call =>
          JSON.stringify(call.options) ===
          JSON.stringify({ oidcAlgs: true, deadlineAt: T0 + SIGNER_READ_DEADLINE_MS })
      )
    ).toBe(true);
    expect(rpcHarness.feedCalls).toHaveLength(UTS_FEED_COUNT);

    now.mockReturnValue(T0 + 5_000);
    await readSignerObjects(env, rpcConfig, T0 + 5_000);
    expect(rpcHarness.mints).toHaveLength(UTS_SIGNER_COUNT + UTS_FEED_COUNT);
    expect(digest).toHaveBeenCalledTimes(2);
    expect(rpcHarness.signerCalls).toHaveLength(UTS_SIGNER_COUNT * 2);
    expect(rpcHarness.feedCalls).toHaveLength(UTS_FEED_COUNT * 2);

    now.mockReturnValue(T0 + 30_000);
    await readSignerObjects(env, rpcConfig, T0 + 30_000);
    expect(rpcHarness.mints).toHaveLength((UTS_SIGNER_COUNT + UTS_FEED_COUNT) * 2);
  });

  it('does not reuse tokens after the secret source changes', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
    await readSignerObjects(rpcEnv('do-rpc-signer-cache-fixture-key-0001'), rpcConfig, T0);
    expect(rpcHarness.mints).toHaveLength(UTS_SIGNER_COUNT + UTS_FEED_COUNT);
    now.mockReturnValue(T0 + 1);
    await readSignerObjects(rpcEnv('do-rpc-signer-cache-fixture-key-0002'), rpcConfig, T0 + 1);
    expect(rpcHarness.mints).toHaveLength((UTS_SIGNER_COUNT + UTS_FEED_COUNT) * 2);
  });

  it('never caches unavailable or misconfigured mints', async () => {
    const env = rpcEnv('do-rpc-signer-cache-fixture-key-0001');
    const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
    rpcHarness.mintImpl = async () => ({ status: 'unavailable' });
    const failed = await readSignerObjects(env, rpcConfig, T0);
    expect(failed.signers.every(result => result.status === 'rejected')).toBe(true);
    expect(failed.feeds.every(result => result.status === 'rejected')).toBe(true);
    expect(rpcHarness.mints).toHaveLength(UTS_SIGNER_COUNT + UTS_FEED_COUNT);
    expect(rpcHarness.signerCalls).toHaveLength(0);

    now.mockReturnValue(T0 + 1);
    rpcHarness.mintImpl = async () => ({ status: 'misconfigured' });
    await readSignerObjects(env, rpcConfig, T0 + 1);
    expect(rpcHarness.mints).toHaveLength((UTS_SIGNER_COUNT + UTS_FEED_COUNT) * 2);

    now.mockReturnValue(T0 + 2);
    rpcHarness.mintImpl = null;
    const recovered = await readSignerObjects(env, rpcConfig, T0 + 2);
    expect(recovered.signers.every(result => result.status === 'fulfilled')).toBe(true);
    expect(rpcHarness.mints).toHaveLength((UTS_SIGNER_COUNT + UTS_FEED_COUNT) * 3);
  });

  it('drops in-flight token writes after explicit invalidation', async () => {
    const env = rpcEnv('do-rpc-signer-cache-fixture-key-0001');
    const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
    const pending = Promise.withResolvers<MintResult>();
    rpcHarness.mintImpl = async () => await pending.promise;
    const first = readSignerObjects(env, rpcConfig, T0);
    for (
      let turn = 0;
      turn < 50 && rpcHarness.mints.length < UTS_SIGNER_COUNT + UTS_FEED_COUNT;
      turn += 1
    ) {
      await Promise.resolve();
    }
    expect(rpcHarness.mints).toHaveLength(UTS_SIGNER_COUNT + UTS_FEED_COUNT);
    invalidateSignerKeysAuthCaches();
    pending.resolve({ status: 'token', token: `v2.${'B'.repeat(64)}` });
    await first;
    expect(rpcHarness.mints).toHaveLength(UTS_SIGNER_COUNT + UTS_FEED_COUNT);

    now.mockReturnValue(T0 + 1);
    rpcHarness.mintImpl = null;
    await readSignerObjects(env, rpcConfig, T0 + 1);
    expect(rpcHarness.mints).toHaveLength((UTS_SIGNER_COUNT + UTS_FEED_COUNT) * 2);
  });

  it('caps the bundle timeout to the read budget and fails closed when no mint budget remains', async () => {
    const env = rpcEnv('do-rpc-signer-cache-fixture-key-0001');
    const now = vi.spyOn(Date, 'now').mockReturnValue(T0 + 1_000);
    await readSignerObjects(env, rpcConfig, T0);
    expect(rpcHarness.mints[0]?.options).toEqual({
      nowMs: T0,
      bundleTimeoutMs: Math.min(500, SIGNER_READ_DEADLINE_MS - 1_000 - 500),
    });

    invalidateSignerKeysAuthCaches();
    rpcHarness.mints.length = 0;
    now.mockReturnValue(T0 + 4_200);
    await readSignerObjects(rpcEnv('do-rpc-signer-cache-fixture-key-0002'), rpcConfig, T0);
    expect(rpcHarness.mints[0]?.options).toEqual({
      nowMs: T0,
      bundleTimeoutMs: SIGNER_READ_DEADLINE_MS - 4_200 - 500,
    });

    invalidateSignerKeysAuthCaches();
    rpcHarness.mints.length = 0;
    rpcHarness.signerCalls.length = 0;
    rpcHarness.feedCalls.length = 0;
    now.mockReturnValue(T0 + SIGNER_READ_DEADLINE_MS - 400);
    const noBudget = await readSignerObjects(
      rpcEnv('do-rpc-signer-cache-fixture-key-0003'),
      rpcConfig,
      T0
    );
    expect(rpcHarness.mints).toHaveLength(0);
    expect(rpcHarness.signerCalls).toHaveLength(0);
    expect(rpcHarness.feedCalls).toHaveLength(0);
    expect(noBudget.signers.every(result => result.status === 'rejected')).toBe(true);
    expect(noBudget.feeds.every(result => result.status === 'rejected')).toBe(true);
  });

  function stubBudget(options: unknown): unknown {
    const values = Object.values((options ?? {}) as Record<string, unknown>);
    return values.length === 1 ? values[0] : undefined;
  }

  it('computes the stub timeout budget after auth minting completes', async () => {
    const env = rpcEnv('do-rpc-signer-cache-fixture-key-0001');
    let now = T0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    rpcHarness.mintImpl = async () => {
      now = T0 + 4_200;
      return { status: 'token', token: `v2.${'C'.repeat(64)}` };
    };
    await readSignerObjects(env, rpcConfig, T0);
    expect(rpcHarness.signerStubs).toHaveLength(UTS_SIGNER_COUNT);
    expect(rpcHarness.feedStubs).toHaveLength(UTS_FEED_COUNT);
    expect(
      rpcHarness.signerStubs.every(
        entry => JSON.stringify(stubBudget(entry.options)) === JSON.stringify({ timeoutMs: 800 })
      )
    ).toBe(true);
    expect(
      rpcHarness.feedStubs.every(
        entry => JSON.stringify(stubBudget(entry.options)) === JSON.stringify({ timeoutMs: 800 })
      )
    ).toBe(true);

    invalidateSignerKeysAuthCaches();
    rpcHarness.mints.length = 0;
    rpcHarness.signerCalls.length = 0;
    rpcHarness.feedCalls.length = 0;
    now = T0;
    clock.mockImplementation(() => now);
    rpcHarness.mintImpl = async () => {
      now = T0 + SIGNER_READ_DEADLINE_MS;
      return { status: 'token', token: `v2.${'D'.repeat(64)}` };
    };
    const elapsed = await readSignerObjects(
      rpcEnv('do-rpc-signer-cache-fixture-key-0002'),
      rpcConfig,
      T0
    );
    expect(rpcHarness.signerCalls).toHaveLength(0);
    expect(rpcHarness.feedCalls).toHaveLength(0);
    expect(elapsed.signers.every(result => result.status === 'rejected')).toBe(true);
    expect(elapsed.feeds.every(result => result.status === 'rejected')).toBe(true);
  });

  it('forwards publicKeys deadlineAt through UtsSignerDO authorization', async () => {
    rpcHarness.verifyMock = () => ({ mode: 'unavailable' });
    const signer = signerStub();
    const deadlineAt = T0 + 1_234;
    expect(await signer.publicKeys('auth', { oidcAlgs: true, deadlineAt })).toEqual({
      status: 'unavailable',
    });
    expect(rpcHarness.verifyCalls[rpcHarness.verifyCalls.length - 1]).toEqual({
      method: 'publicKeys',
      deadlineAt,
    });
    expect(await signer.publicKeys('auth')).toEqual({ status: 'unavailable' });
    expect(rpcHarness.verifyCalls[rpcHarness.verifyCalls.length - 1]).toEqual({
      method: 'publicKeys',
      deadlineAt: undefined,
    });
    rpcHarness.verifyMock = () => ({ mode: 'refused' });
    expect(await signer.publicKeys('auth', { deadlineAt })).toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
  });

  it('forwards deadlineAt through signing RPC authorization and keeps fail-closed refusals', async () => {
    rpcHarness.verifyMock = () => ({ mode: 'unavailable' });
    const signer = signerStub();
    const deadlineAt = T0 + 4_000;
    const options = { deadlineAt };

    expect(await signer.signMany([], 'auth', deadlineAt)).toEqual({ status: 'unavailable' });
    expect(rpcHarness.verifyCalls[rpcHarness.verifyCalls.length - 1]).toEqual({
      method: 'signMany',
      deadlineAt,
    });

    expect(await signer.signManyWithIdToken([], {}, 'auth', options)).toEqual({
      status: 'unavailable',
    });
    expect(rpcHarness.verifyCalls[rpcHarness.verifyCalls.length - 1]).toEqual({
      method: 'signManyWithIdToken',
      deadlineAt,
    });

    expect(await signer.signIdToken({}, 'auth', options)).toEqual({ status: 'unavailable' });
    expect(rpcHarness.verifyCalls[rpcHarness.verifyCalls.length - 1]).toEqual({
      method: 'signIdToken',
      deadlineAt,
    });

    expect(await signer.signLogoutToken({}, 'auth', options)).toEqual({ status: 'unavailable' });
    expect(rpcHarness.verifyCalls[rpcHarness.verifyCalls.length - 1]).toEqual({
      method: 'signLogoutToken',
      deadlineAt,
    });

    const callsBeforeExpired = rpcHarness.verifyCalls.length;
    expect(await signer.signMany([], 'auth', Date.now() - 1)).toEqual({ status: 'unavailable' });
    expect(rpcHarness.verifyCalls).toHaveLength(callsBeforeExpired);

    rpcHarness.verifyMock = () => ({ mode: 'refused' });
    expect(await signer.signMany([], undefined, deadlineAt)).toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
  });
});
