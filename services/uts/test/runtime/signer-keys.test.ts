import { createExecutionContext, runInDurableObject } from 'cloudflare:test';
import {
  mintFeedRpcProof,
  signerOfPublicJwk,
  UTS_ENDPOINTS,
  UTS_SIGNER_COUNT,
  withRpcResult,
  type SignerKeysRequest,
} from '@kilocode/uts-contracts';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { UtsKeySetDO } from '../../src/dos/UtsKeySetDO';
import {
  getFeedStub,
  getKeySetShardStub,
  getSignerStub,
  KEY_SET_SHARD_COUNT,
} from '../../src/dos/stubs';
import { handleRequest } from '../../src/http';
import {
  invalidateSignerKeysAuthCaches,
  SIGNER_KEYS_COPY_MS,
  signerKeysRead,
  StoredFeedKeysSchema,
} from '../../src/signer-keys';
import {
  feedAnswer,
  keySet,
  readSignerKeys,
  resetAllSigners,
  resetKeySetShards,
  resetSigner,
  restartSigner,
  fixtureRpcAuth,
} from './support';
import { config, env } from './test-env';

const FEED_PROPS = { caller: 'uts-feed-local' };

beforeAll(async () => {
  await resetAllSigners();
});

beforeEach(async () => {
  invalidateSignerKeysAuthCaches();
  await resetKeySetShards();
});

afterEach(() => {
  vi.restoreAllMocks();
  invalidateSignerKeysAuthCaches();
});

async function answerAt(at: number) {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
  try {
    return await feedAnswer();
  } finally {
    clock.mockRestore();
  }
}

describe('SignerKeys entrypoint reads', () => {
  it('answers a feed Worker that sends no request, as the previous release does, with signer keys only', async () => {
    // The previous feed Worker parses the answer as a strict object of `signers` alone, so an
    // answer that names `feeds` would fail there during a deploy or after its rollback.
    const PreviousReleaseRead = z.strictObject({
      status: z.literal('answered'),
      answer: z.strictObject({ signers: z.array(z.unknown()) }),
    });
    const result: unknown = await env.FEED_MINT.signerKeys();
    expect(withRpcResult(result, raw => PreviousReleaseRead.safeParse(raw)).success).toBe(true);
    const asked = await readSignerKeys(env.FEED_MINT, { feeds: true });
    if (asked.status !== 'answered') throw new Error(`answered ${asked.status}`);
    expect(asked.answer.feeds).toHaveLength(2);
  });

  it('leaves the ES384 OIDC keys out unless asked, so a feed Worker of the previous release accepts the answer', async () => {
    const keyTypes = async (request: SignerKeysRequest) => {
      const read = await readSignerKeys(env.FEED_MINT, request);
      if (read.status !== 'answered') throw new Error(`answered ${read.status}`);
      return read.answer.signers.map(entry =>
        entry.status === 'ok' ? entry.keys.map(key => key.kty) : entry.status
      );
    };
    const tokenKeysOnly = Array.from({ length: UTS_SIGNER_COUNT }, () => ['AKP', 'AKP']);
    expect(await keyTypes({ feeds: true })).toEqual(tokenKeysOnly);
    expect(await keyTypes({ feeds: true, oidcAlgs: false })).toEqual(tokenKeysOnly);
    expect(await keyTypes({ feeds: true, oidcAlgs: true })).toEqual(
      tokenKeysOnly.map(types => [...types, 'EC', 'EC'])
    );
  });

  it('answers an isolate of the previous release, which asks a shard without options, with token keys only', async () => {
    const keyTypes = async (options?: { oidcAlgs?: boolean }) => {
      const read = await runInDurableObject(
        getKeySetShardStub(env, config, 0),
        async (instance: UtsKeySetDO) => await instance.signerKeys(options)
      );
      if (read.status !== 'ok') throw new Error(`answered ${read.status}`);
      return new Set(
        read.answer.signers.flatMap(entry =>
          entry.status === 'ok' ? entry.keys.map(key => key.kty) : []
        )
      );
    };
    // The full read comes first, so the later answers come from a copy that holds the OIDC keys.
    expect(await keyTypes({ oidcAlgs: true })).toEqual(new Set(['AKP', 'EC']));
    expect(await keyTypes()).toEqual(new Set(['AKP']));
    expect(await keyTypes({ oidcAlgs: false })).toEqual(new Set(['AKP']));
  });

  it('evicts an OIDC key only for an authorized caller, also from a read that still lists it', async () => {
    const shard = getKeySetShardStub(env, config, 0);
    await runInDurableObject(shard, async (instance: UtsKeySetDO) => {
      const allKids = async () => {
        const read = await instance.signerKeys({ oidcAlgs: true });
        if (read.status !== 'ok') throw new Error(`answered ${read.status}`);
        return read.answer.signers.flatMap(entry =>
          entry.status === 'ok' ? entry.keys.map(key => key.kid) : []
        );
      };
      const before = await allKids();
      const oidcKid = before.find(kid => kid.startsWith('uts-oidc-'));
      const tokenKid = before.find(kid => kid.startsWith('uts-token-'));
      if (oidcKid === undefined || tokenKid === undefined) throw new Error('keys are missing');
      const unauthorized = { status: 'refused', reason: 'unauthorized' };
      expect(await instance.evictOidcKid(oidcKid)).toEqual(unauthorized);
      expect(
        await instance.evictOidcKid(oidcKid, fixtureRpcAuth('keyset', 'evictOidcKid', 1))
      ).toEqual(unauthorized);
      const auth = fixtureRpcAuth('keyset', 'evictOidcKid', 0);
      expect(await instance.evictOidcKid(tokenKid, auth)).toEqual({
        status: 'refused',
        reason: 'invalid_kid',
      });
      expect(await allKids()).toEqual(before);

      expect(await instance.evictOidcKid(oidcKid, auth)).toEqual({ status: 'evicted' });
      const after = before.filter(kid => kid !== oidcKid);
      expect(await allKids()).toEqual(after);
      expect(await instance.signerKeys({ oidcAlgs: true })).toMatchObject({
        answer: { evictedOidcKids: [oidcKid] },
      });
      // An earlier release asks without the option and gets no member it does not know.
      const plain = await instance.signerKeys();
      if (plain.status !== 'ok') throw new Error(`answered ${plain.status}`);
      expect(plain.answer).not.toHaveProperty('evictedOidcKids');
      // The signer still lists the key, as a read that was in flight at the removal does.
      const later = Date.now() + SIGNER_KEYS_COPY_MS + 1_000;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
      try {
        expect(await allKids()).toEqual(after);
      } finally {
        clock.mockRestore();
      }
    });
    // Its held keys carry a read time ahead of the clock, which would outrank later reads.
    await runInDurableObject(shard, (_instance, state) => state.storage.deleteAll());
  });

  it('disposes an RPC result that fails validation', async () => {
    const dispose = vi.fn();
    const binding = { signerKeys: async () => ({ [Symbol.dispose]: dispose }) };
    await expect(readSignerKeys(binding)).rejects.toThrow();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('answers the feed caller with every signer exactly once, each read now', async () => {
    const before = Date.now();
    const answer = await feedAnswer();
    expect(answer.signers.map(entry => entry.signer)).toEqual(
      Array.from({ length: UTS_SIGNER_COUNT }, (_, index) => index)
    );
    for (const entry of answer.signers) {
      if (entry.status !== 'ok') throw new Error(`signer ${entry.signer} answered ${entry.status}`);
      expect(entry.readAt).toBeGreaterThanOrEqual(before);
    }
  });

  it("answers from its shard's copy for 2 seconds, then the shard reads the signer objects again", async () => {
    const t0 = Date.now();
    const first = await answerAt(t0);
    await resetSigner(0);
    expect(await answerAt(t0 + SIGNER_KEYS_COPY_MS - 1)).toEqual(first);
    const next = await answerAt(t0 + SIGNER_KEYS_COPY_MS);
    expect(next.signers[0]).not.toEqual(first.signers[0]);
    expect(next.signers[0]).toMatchObject({ status: 'ok', readAt: t0 + SIGNER_KEYS_COPY_MS });
    expect(next.signers[1]).toMatchObject({ status: 'ok', readAt: t0 + SIGNER_KEYS_COPY_MS });
  });

  it('rewrites only held-keys when a signer rotates, not the unchanged held-feed-keys entry', async () => {
    const shard = getKeySetShardStub(env, config, 0);
    await runInDurableObject(shard, async (instance: UtsKeySetDO, state) => {
      await instance.signerKeys();
      const put = vi.spyOn(state.storage, 'put');
      try {
        await resetSigner(0);
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + SIGNER_KEYS_COPY_MS + 1);
        try {
          await instance.signerKeys();
        } finally {
          clock.mockRestore();
        }
        // Signer 0's kids changed, so per-slot `held-keys:*` entries are rewritten; the feed
        // keys and their read times for this store are unchanged in kind, so `held-feed-keys`
        // is not rewritten.
        expect(put.mock.calls).toHaveLength(1);
        expect(Object.keys(put.mock.calls[0]?.[0] as Record<string, unknown>)).toContain(
          'held-keys:0'
        );
      } finally {
        put.mockRestore();
      }
    });
  });

  it('keeps the feed stored mark at t=0 through a signer-only write at 5m, then stores feeds at 11m with the fresher feed read time', async () => {
    const shard = getKeySetShardStub(env, config, 0);
    const t0 = Date.now();
    const fiveMinutes = 5 * 60 * 1000;
    const elevenMinutes = 11 * 60 * 1000;
    try {
      // Signer 0 rotates at t=5m: `held-keys` is written, `held-feed-keys` is skipped even
      // though the feed read times advanced with unchanged feed kids.
      await runInDurableObject(shard, async (instance: UtsKeySetDO, state) => {
        await instance.signerKeys();
        const put = vi.spyOn(state.storage, 'put');
        try {
          await resetSigner(0);
          const clock = vi.spyOn(Date, 'now').mockReturnValue(t0 + fiveMinutes);
          try {
            await instance.signerKeys();
          } finally {
            clock.mockRestore();
          }
          expect(put.mock.calls).toHaveLength(1);
          expect(Object.keys(put.mock.calls[0]?.[0] as Record<string, unknown>)).toContain(
            'held-keys:0'
          );
        } finally {
          put.mockRestore();
        }
      });
      // Feed 0 then fails to load, so its held keys (read at t=5m) stand in for it.
      const corruptFeed0 = () =>
        runInDurableObject(getFeedStub(env, config, 0), async (_instance, state) => {
          await state.storage.deleteAll();
          await state.storage.put('feed-key-state', 'invalid');
        });
      await corruptFeed0();
      await runInDurableObject(getFeedStub(env, config, 0), (_instance, state) =>
        state.abort('test break feed 0')
      ).catch(() => undefined);
      // At t=11m the feed stored mark is still t=0 (the signer-only write at 5m did not
      // advance it), so `held-feed-keys` is written with feed 0's fresher t=5m read time;
      // the signer mark from 5m is under 10m old with unchanged kids, so signers are skipped.
      await runInDurableObject(shard, async (instance: UtsKeySetDO, state) => {
        const put = vi.spyOn(state.storage, 'put');
        try {
          const clock = vi.spyOn(Date, 'now').mockReturnValue(t0 + elevenMinutes);
          try {
            await instance.signerKeys();
          } finally {
            clock.mockRestore();
          }
          expect(put.mock.calls.map(call => (typeof call[0] === 'string' ? call[0] : ''))).toEqual([
            'held-feed-keys',
          ]);
          const feedPut = put.mock.calls.find(
            call => typeof call[0] === 'string' && call[0] === 'held-feed-keys'
          );
          const storedFeeds = StoredFeedKeysSchema.parse(feedPut?.[1]);
          expect(storedFeeds[0]?.readAt).toBe(t0 + fiveMinutes);
          expect(storedFeeds[1]?.readAt).toBe(t0 + elevenMinutes);
        } finally {
          put.mockRestore();
        }
      });
    } finally {
      // Restore feed 0 with fresh keys for the tests that follow.
      await runInDurableObject(getFeedStub(env, config, 0), (_instance, state) =>
        state.storage.deleteAll()
      ).catch(() => undefined);
      await runInDurableObject(getFeedStub(env, config, 0), (_instance, state) =>
        state.abort('test restore feed 0')
      ).catch(() => undefined);
      await getFeedStub(env, config, 0).publicKeys(fixtureRpcAuth('feed', 'publicKeys'));
    }
  });

  it('reads the signers at most once per shard per 2 seconds, however many explicit shard asks', async () => {
    // 200 asks spread explicitly over the shards (an isolate's own draw now concentrates on
    // the active cohort of 2; see the unit tests for `readThroughIsolateShard`), all at once.
    const started = Date.now();
    const reads = await Promise.all(
      Array.from({ length: 200 }, async (_, isolate) => ({
        shard: isolate % KEY_SET_SHARD_COUNT,
        read: await signerKeysRead(env, config, FEED_PROPS, isolate % KEY_SET_SHARD_COUNT, {
          feeds: true,
        }),
      }))
    );
    const elapsed = Date.now() - started;
    // Every answer of one shard read carries that read's start as each signer's `readAt`, so the
    // distinct read times of a shard count its signer reads.
    const readTimes = new Map<number, Set<number>>();
    for (const { shard, read } of reads) {
      if (read.status !== 'answered') throw new Error(`shard ${shard} answered ${read.status}`);
      const first = read.answer.signers[0];
      if (first?.status !== 'ok') throw new Error(`shard ${shard} has no keys for signer 0`);
      readTimes.set(shard, (readTimes.get(shard) ?? new Set()).add(first.readAt));
    }
    expect(readTimes.size).toBe(KEY_SET_SHARD_COUNT);
    const allowed = Math.floor(elapsed / SIGNER_KEYS_COPY_MS) + 1;
    for (const times of readTimes.values()) expect(times.size).toBeLessThanOrEqual(allowed);
  });

  it('builds a key set of 64 keys: the current and next token and OIDC key of all 16 signers', async () => {
    const { keys } = await keySet();
    expect(keys).toHaveLength(64);
    const perSigner = new Map<number | null, number>();
    for (const key of keys) {
      const signer = signerOfPublicJwk(key);
      perSigner.set(signer, (perSigner.get(signer) ?? 0) + 1);
    }
    expect([...perSigner.values()]).toEqual(Array.from({ length: UTS_SIGNER_COUNT }, () => 4));
    expect(keys.filter(key => key.kty === 'EC')).toHaveLength(32);
  });

  it('refuses another caller and a binding without props, and the internet gets 404 for the old route path', async () => {
    expect(await readSignerKeys(env.OTHER_MINT)).toEqual({ status: 'refused' });
    expect(await readSignerKeys(env.PROPLESS_MINT)).toEqual({ status: 'refused' });
    const internet = await handleRequest(
      new Request(`${config.endpoints.issuer}/internal/signer-keys`),
      env,
      createExecutionContext()
    );
    expect(internet.status).toBe(404);
    expect(await internet.json()).toEqual({ error: 'not_found' });
  });

  it('answers misconfigured when its shard refuses to load under the name it is asked by', async () => {
    // Production names in a development Worker: the shard refuses, as after a wrong deploy.
    const production = {
      ...config,
      environment: 'production' as const,
      endpoints: UTS_ENDPOINTS.production,
    };
    const key = 'uts-feed-rpc-test-key-production-0001';
    const proof = await mintFeedRpcProof(key, {
      entrypoint: 'SignerKeys',
      method: 'jwks',
      environment: 'production',
      caller: 'uts-feed',
    });
    expect(
      await signerKeysRead(
        { ...env, UTS_FEED_RPC_HMAC_KEY: key },
        production,
        { caller: 'uts-feed' },
        0,
        { feeds: true },
        proof
      )
    ).toEqual({
      status: 'misconfigured',
    });
  });

  it("keeps a failing signer's last good keys across a restart of every key-set shard", async () => {
    const before = await feedAnswer();
    const held = before.signers[9];
    if (held?.status !== 'ok') throw new Error('signer 9 has no keys');
    expect(held.keys.filter(key => key.kty === 'EC')).toHaveLength(2);
    // Signer 9's object now holds signer 3's state, so it refuses to load: every read of it fails.
    const borrowed = await runInDurableObject(getSignerStub(env, config, 3), (_instance, object) =>
      object.storage.get('signer-state')
    );
    try {
      await runInDurableObject(getSignerStub(env, config, 9), async (_instance, object) => {
        await object.storage.deleteAlarm();
        await object.storage.put('signer-state', borrowed);
      });
      await restartSigner(9);
      await resetKeySetShards();
      const after = await feedAnswer();
      expect(after.signers[9]).toEqual(held);
      expect(after.signers[3]).toMatchObject({ status: 'ok' });
    } finally {
      await resetSigner(9);
    }
  });

  it('reloads both held key kinds with baseline marks across a restart, and keeps signers when stored feed keys are invalid', async () => {
    // An aborted object breaks the stub that reached it, so every call takes a fresh stub.
    const shard = () => getKeySetShardStub(env, config, 0);
    const t0 = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(t0);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const started = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const restart = () =>
      runInDurableObject(shard(), (_instance, state) => state.abort('test restart')).catch(
        () => undefined
      );
    const waitStarted = (since: number) =>
      vi.waitFor(() =>
        expect(
          started.mock.calls
            .slice(since)
            .some(call => String(call[0]).includes('"event":"uts.key_set_shard.started"'))
        ).toBe(true)
      );
    const writesOf = (calls: ReadonlyArray<readonly unknown[]>) =>
      calls.flatMap(call =>
        typeof call[0] === 'string'
          ? [call[0]]
          : Object.keys((call[0] ?? {}) as Record<string, unknown>)
      );
    try {
      await runInDurableObject(shard(), (_instance, state) => state.storage.deleteAll());
      await restart();
      const firstLogs = started.mock.calls.length;
      await runInDurableObject(shard(), async (instance, state) => {
        const read = await instance.signerKeys({ oidcAlgs: true });
        if (read.status !== 'ok') throw new Error(`answered ${read.status}`);
        await vi.waitFor(async () => {
          expect(await state.storage.get('held-keys:0')).toBeDefined();
          expect(await state.storage.get('held-feed-keys')).toBeDefined();
        });
      });
      await waitStarted(firstLogs);
      // Both persisted kinds reload with a baseline at t0, so the same read rewrites neither.
      await restart();
      const secondLogs = started.mock.calls.length;
      const secondWrites = await runInDurableObject(shard(), async (instance, state) => {
        const put = vi.spyOn(state.storage, 'put');
        try {
          const read = await instance.signerKeys({ oidcAlgs: true });
          if (read.status !== 'ok') throw new Error(`answered ${read.status}`);
          return writesOf(put.mock.calls);
        } finally {
          put.mockRestore();
        }
      });
      await waitStarted(secondLogs);
      expect(secondWrites).toEqual([]);
      // An invalid feed blob starts feeds empty without discarding the valid signer baseline.
      await runInDurableObject(shard(), (_instance, state) =>
        state.storage.put('held-feed-keys', { invalid: true })
      );
      error.mockClear();
      await restart();
      const thirdLogs = started.mock.calls.length;
      const thirdWrites = await runInDurableObject(shard(), async (instance, state) => {
        const put = vi.spyOn(state.storage, 'put');
        try {
          const read = await instance.signerKeys({ oidcAlgs: true });
          if (read.status !== 'ok') throw new Error(`answered ${read.status}`);
          await vi.waitFor(async () => {
            expect(await state.storage.get('held-feed-keys')).not.toEqual({ invalid: true });
          });
          return writesOf(put.mock.calls);
        } finally {
          put.mockRestore();
        }
      });
      await waitStarted(thirdLogs);
      expect(thirdWrites).toContain('held-feed-keys');
      expect(thirdWrites).not.toContain('held-keys:0');
      expect(error.mock.calls.map(call => JSON.parse(String(call[0])).event)).toContain(
        'uts.key_set_shard.stored_feed_keys_invalid'
      );
    } finally {
      clock.mockRestore();
      error.mockRestore();
      started.mockRestore();
      await runInDurableObject(shard(), (_instance, state) => state.storage.deleteAll()).catch(
        () => undefined
      );
    }
  });
});
