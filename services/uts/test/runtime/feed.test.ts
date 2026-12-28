import { createHmac } from 'node:crypto';
import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import {
  FEED_INLINE_LIST_MAX_BYTES,
  FEED_SHARD_COUNT,
  FeedReadsHeadSchema,
  UTS_FEED_LIST_BODY_LIMIT,
  FeedReadsListSchema,
  FeedReadsListsSchema,
  feedOfFeedKid,
} from '@kilocode/uts-contracts';
import type { BundleBinding } from '@kilocode/secrets-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as dbClient from '../../src/db/client';
import type * as rpcAuth from '../../src/dos/rpc-auth';
import { feedOfObjectName, getFeedStub } from '../../src/dos/stubs';
import type * as revocationStore from '../../src/revocation/store';

const feedBackfill = vi.hoisted(() => ({
  mode: 'real' as 'real' | 'succeed' | 'slow',
  delayMs: 0,
  entered: 0,
  completed: 0,
}));

const feedAuth = vi.hoisted(() => ({
  delayMs: 0,
  verifyCalls: 0,
  deadlines: [] as Array<{ method: string; deadlineAt: number | undefined }>,
}));

vi.mock('../../src/dos/rpc-auth', async importOriginal => {
  const actual = await importOriginal<typeof rpcAuth>();
  return {
    ...actual,
    verifyDoRpcAuth: (async (...args: Parameters<typeof actual.verifyDoRpcAuth>) => {
      feedAuth.verifyCalls += 1;
      feedAuth.deadlines.push({ method: args[3].method, deadlineAt: args[6] });
      if (feedAuth.delayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, feedAuth.delayMs));
      }
      return await actual.verifyDoRpcAuth(...args);
    }) as typeof actual.verifyDoRpcAuth,
  };
});

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof dbClient>();
  return {
    ...actual,
    withIdentityStore: (async (...args: Parameters<typeof actual.withIdentityStore>) =>
      feedBackfill.mode === 'real'
        ? await actual.withIdentityStore(...args)
        : await args[2]({} as never)) as typeof actual.withIdentityStore,
  };
});

vi.mock('../../src/revocation/store', async importOriginal => {
  const actual = await importOriginal<typeof revocationStore>();
  return {
    ...actual,
    readFeedEntries: (async (...args: Parameters<typeof actual.readFeedEntries>) => {
      if (feedBackfill.mode === 'succeed') {
        feedBackfill.entered += 1;
        return { status: 'read' as const, entries: [], rev: 0 };
      }
      if (feedBackfill.mode === 'slow') {
        feedBackfill.entered += 1;
        await new Promise(resolve => setTimeout(resolve, feedBackfill.delayMs));
        feedBackfill.completed += 1;
        return { status: 'read' as const, entries: [], rev: 0 };
      }
      return await actual.readFeedEntries(...args);
    }) as typeof actual.readFeedEntries,
  };
});
import {
  UTS_FEED_DO_CLASS,
  feedRpcIdentity,
  invalidateDoRpcAuthCache,
} from '../../src/dos/rpc-auth';
import { FeedLedger } from '../../src/feed/ledger';
import {
  FEED_HEAD_OBJECT_CALL_DEADLINE_MS,
  FEED_HEAD_TOTAL_CALL_DEADLINE_MS,
  feedCall,
  invalidateFeedReadsAuthCaches,
} from '../../src/feed/reads';
import {
  FEED_ALARM_INTERVAL_MS,
  FEED_BACKFILL_DEADLINE_MS,
  FEED_UNBOUND_ALARM_INTERVAL_MS,
  HEAD_BACKFILL_WAIT_MS,
  PUBLISH_BACKFILL_WAIT_MS,
  feedAlarmIntervalMs,
  type UtsFeedDO,
} from '../../src/feed/UtsFeedDO';
import { serializeList } from '../../src/revocation/entries';
import { serializeShards } from '../revocation-support';
import { feedPublisher } from '../../src/revocation/publish';
import { DO_RPC_FIXTURE_KEY, feedAnswer, resetKeySetShards, fixtureRpcAuth } from './support';
import { grantEntry } from './oauth-support';
import { config, env } from './test-env';

/**
 * The feed objects in the Workers test pool. The pool's identity-store binding reaches no
 * database, so every backfill fails here: the objects hold entries but sign no head, which is the
 * fail-closed state; test/db runs the backfill statements and scripts/feed-e2e.ts the signed heads
 * against Postgres.
 */

const feedStub = (feed: number) => getFeedStub(env, config, feed);

afterEach(() => {
  feedBackfill.mode = 'real';
  feedBackfill.delayMs = 0;
  feedBackfill.entered = 0;
  feedBackfill.completed = 0;
  feedAuth.delayMs = 0;
  feedAuth.verifyCalls = 0;
  feedAuth.deadlines.length = 0;
  vi.restoreAllMocks();
  invalidateFeedReadsAuthCaches();
  invalidateDoRpcAuthCache();
});

describe('feed objects', () => {
  it('reuses a verified DO token within its acceptance bucket', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const previous = feedStub(0);
    const auth = fixtureRpcAuth('feed', 'publicKeys');
    // Warm this instance's verified-token cache before restarting it so a call still reaching
    // the old instance hits its cache, while the reloaded instance's empty cache verifies.
    expect((await previous.publicKeys(auth)).status).toBe('ok');
    await runInDurableObject(previous, (_instance, state) => state.abort('test cache reset')).catch(
      () => undefined
    );
    const stub = feedStub(0);
    // The restart lands asynchronously: poll sequentially until a call reaches the reloaded
    // instance and verifies its token once. A call racing the abort can reject, so retry it.
    const baseline = feedAuth.verifyCalls;
    let verifiedAfterRestart = false;
    for (let attempt = 0; attempt < 100 && !verifiedAfterRestart; attempt += 1) {
      try {
        const result = await stub.publicKeys(auth);
        verifiedAfterRestart = result.status === 'ok' && feedAuth.verifyCalls > baseline;
      } catch {
        // A call racing the restart can fail; retry on the next poll.
      }
      if (!verifiedAfterRestart) await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(verifiedAfterRestart).toBe(true);
    const before = feedAuth.verifyCalls;
    expect((await stub.publicKeys(auth)).status).toBe('ok');
    expect(feedAuth.verifyCalls).toBe(before);
    expect((await stub.publicKeys(auth)).status).toBe('ok');
    expect(feedAuth.verifyCalls).toBe(before);
  });

  it('forwards caller deadlines into RPC auth verification for head, list, and lists', async () => {
    const deadlineToken = (method: string) => {
      const bucket = Math.floor(Date.now() / 30_000) - 1;
      const tag = createHmac('sha384', DO_RPC_FIXTURE_KEY)
        .update(`v2\n${UTS_FEED_DO_CLASS}\n${method}\n${feedRpcIdentity(config, 0)}\n${bucket}`)
        .digest('base64url');
      return `v2.${tag}`;
    };
    let deadlineAt = 0;
    await runInDurableObject(feedStub(0), async (instance: UtsFeedDO) => {
      deadlineAt = Date.now() + 950;
      await instance.head({ deadlineAt }, deadlineToken('head'));
      await instance.list('A'.repeat(43), deadlineToken('list'), deadlineAt);
      await instance.lists(['A'.repeat(43)], deadlineToken('lists'), deadlineAt);
    });
    expect(feedAuth.deadlines).toEqual([
      { method: 'head', deadlineAt },
      { method: 'list', deadlineAt },
      { method: 'lists', deadlineAt },
    ]);
  });

  it('publish two keys each under their own feed kid, kept across a restart', async () => {
    for (const feed of [0, 1]) {
      const first = await feedStub(feed).publicKeys(fixtureRpcAuth('feed', 'publicKeys', feed));
      if (first.status !== 'ok') throw new Error(`feed ${feed} answered ${first.status}`);
      expect(first.feed).toBe(feed);
      expect(first.keys).toHaveLength(2);
      expect(first.keys.every(key => feedOfFeedKid(key.kid) === feed)).toBe(true);
      await runInDurableObject(feedStub(feed), (_instance, state) =>
        state.abort('test restart')
      ).catch(() => undefined);
      const again = await feedStub(feed).publicKeys(fixtureRpcAuth('feed', 'publicKeys', feed));
      expect(again).toEqual(first);
    }
  });

  it('keep the 5-second alarm that runs the backfill', async () => {
    await feedStub(0).publicKeys(fixtureRpcAuth('feed', 'publicKeys'));
    const alarm = await runInDurableObject(feedStub(0), (_instance, state) =>
      state.storage.getAlarm()
    );
    expect(alarm).not.toBeNull();
    expect(alarm ?? 0).toBeLessThanOrEqual(Date.now() + FEED_ALARM_INTERVAL_MS);
  });

  it('tick hourly while the identity store is unbound, and every 5 seconds once it is bound', async () => {
    expect(feedAlarmIntervalMs({ kind: 'unprovisioned' })).toBe(FEED_UNBOUND_ALARM_INTERVAL_MS);
    expect(feedAlarmIntervalMs({ kind: 'ready', connectionString: 'postgres://unused' })).toBe(
      FEED_ALARM_INTERVAL_MS
    );
    // An object that ticked hourly while unbound backfills at once after the deploy that binds the
    // store, rather than an hour later.
    await feedStub(0).publicKeys(fixtureRpcAuth('feed', 'publicKeys'));
    await runInDurableObject(feedStub(0), (_instance, state) =>
      state.storage.setAlarm(Date.now() + FEED_UNBOUND_ALARM_INTERVAL_MS)
    );
    await runInDurableObject(feedStub(0), (_instance, state) => state.abort('test restart')).catch(
      () => undefined
    );
    // The restart lands asynchronously, so a call can still reach the old instance; poll until the
    // reloaded one has moved the alarm.
    await vi.waitFor(
      async () => {
        await feedStub(0).publicKeys(fixtureRpcAuth('feed', 'publicKeys'));
        const alarm = await runInDurableObject(feedStub(0), (_instance, state) =>
          state.storage.getAlarm()
        );
        expect(alarm ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
          Date.now() + FEED_ALARM_INTERVAL_MS
        );
      },
      { timeout: 5000, interval: 100 }
    );
  });

  it('take a valid batch, refuse anything else, and sign no head without a good backfill', async () => {
    const stub = feedStub(1);
    expect(await stub.publish([grantEntry()], fixtureRpcAuth('feed', 'publish', 1))).toEqual({
      status: 'stored',
      vouching: false,
    });
    expect(
      await stub.publish([{ kind: 'grant', id: 'x' }], fixtureRpcAuth('feed', 'publish', 1))
    ).toEqual({
      status: 'refused',
      reason: 'invalid_entries',
    });
    expect(await stub.publish('not a batch', fixtureRpcAuth('feed', 'publish', 1))).toMatchObject({
      status: 'refused',
    });
    await runInDurableObject(stub, async (instance: UtsFeedDO) => {
      await instance.alarm();
    });
    expect(await stub.head(undefined, fixtureRpcAuth('feed', 'head', 1))).toEqual({
      status: 'unavailable',
    });
    expect(await stub.list('A'.repeat(43), fixtureRpcAuth('feed', 'list', 1))).toEqual({
      status: 'not_found',
    });
    expect(await stub.list('not a hash', fixtureRpcAuth('feed', 'list', 1))).toEqual({
      status: 'not_found',
    });
  });

  it('serve each of the 16 shards by its hash beside the whole list', async () => {
    const stub = feedStub(0);
    const batch = [grantEntry('shard-g-1'), grantEntry('shard-g-2')];
    const shards = serializeShards(batch, FEED_SHARD_COUNT);
    const whole = serializeList(batch);
    expect(await stub.publish(batch, fixtureRpcAuth('feed', 'publish'))).toEqual({
      status: 'stored',
      vouching: false,
    });
    expect(await stub.list(whole.hash, fixtureRpcAuth('feed', 'list'))).toEqual({
      status: 'ok',
      list: whole.text,
    });
    for (const shard of shards) {
      expect(await stub.list(shard.hash, fixtureRpcAuth('feed', 'list'))).toEqual({
        status: 'ok',
        list: shard.text,
      });
    }
    // One batched call returns every requested list in request order, with per-hash not_found.
    const hashes = shards.map(shard => shard.hash);
    expect(await stub.lists(hashes, fixtureRpcAuth('feed', 'lists'))).toEqual({
      status: 'ok',
      lists: shards.map(shard => ({ status: 'ok', list: shard.text })),
    });
    expect(await stub.lists([whole.hash, 'B'.repeat(43)], fixtureRpcAuth('feed', 'lists'))).toEqual(
      {
        status: 'ok',
        lists: [{ status: 'ok', list: whole.text }, { status: 'not_found' }],
      }
    );
    expect(await stub.lists('not a batch', fixtureRpcAuth('feed', 'lists'))).toEqual({
      status: 'misconfigured',
    });
    expect(await stub.lists([whole.hash], fixtureRpcAuth('feed', 'list'))).toEqual({
      status: 'refused',
    });
  });

  it('bounds batched list answers by per-list and aggregate byte limits', async () => {
    await runInDurableObject(feedStub(0), async (instance: UtsFeedDO) => {
      const hash = 'A'.repeat(43);
      const big = 'x'.repeat(11 * 1024 * 1024);
      const listed = vi.spyOn(FeedLedger.prototype, 'list').mockReturnValue({
        text: big,
        hash,
        bytes: big.length,
      });
      try {
        // Two 11 MiB lists total 22 MiB: within the batch budget and the per-list bound.
        expect(await instance.lists([hash, hash], fixtureRpcAuth('feed', 'lists'))).toMatchObject({
          status: 'ok',
        });
        // Three repeats exceed the aggregate budget.
        expect(await instance.lists([hash, hash, hash], fixtureRpcAuth('feed', 'lists'))).toEqual({
          status: 'too_large',
        });
        // A single list over the per-list bound is refused as well.
        listed.mockReturnValue({
          text: 'y'.repeat(UTS_FEED_LIST_BODY_LIMIT + 1),
          hash,
          bytes: UTS_FEED_LIST_BODY_LIMIT + 1,
        });
        expect(await instance.lists([hash], fixtureRpcAuth('feed', 'lists'))).toEqual({
          status: 'too_large',
        });
      } finally {
        listed.mockRestore();
      }
    });
  });

  it('arms the backfill deadline with a clearable timer and clears it when the read lands', async () => {
    await runInDurableObject(feedStub(0), async (instance: UtsFeedDO) => {
      const armed = vi.spyOn(globalThis, 'setTimeout');
      const cleared = vi.spyOn(globalThis, 'clearTimeout');
      try {
        await instance.alarm();
        // The pool's identity store is unreachable, so the read fails and lands well before
        // the deadline: the 10-second timer was still armed and is cancelled, not left to fire.
        expect(armed.mock.calls.some(call => call[1] === FEED_BACKFILL_DEADLINE_MS)).toBe(true);
        expect(cleared).toHaveBeenCalled();
      } finally {
        armed.mockRestore();
        cleared.mockRestore();
      }
    });
  });

  it('repairs an expedited backfill alarm when a published batch is replayed', async () => {
    await runInDurableObject(feedStub(1), async (instance, state) => {
      const regularAlarm = Date.now() + 60_000;
      await state.storage.setAlarm(regularAlarm);
      const wanted = regularAlarm - 50_000;
      // Model a prior head claim; the real ledger still decides whether this batch is a duplicate.
      const backfill = vi.spyOn(FeedLedger.prototype, 'backfillWantedAt').mockReturnValue(wanted);
      const fail = vi
        .spyOn(state.storage, 'setAlarm')
        .mockRejectedValueOnce(new Error('alarm write failed'));
      try {
        const batch = [grantEntry()];
        await expect(instance.publish(batch, fixtureRpcAuth('feed', 'publish', 1))).rejects.toThrow(
          'alarm write failed'
        );
        expect(await state.storage.getAlarm()).toBe(regularAlarm);
        expect(await instance.publish(batch, fixtureRpcAuth('feed', 'publish', 1))).toEqual({
          status: 'stored',
          vouching: false,
        });
        expect(await state.storage.getAlarm()).toBe(wanted);
      } finally {
        fail.mockRestore();
        backfill.mockRestore();
        await state.storage.setAlarm(Date.now() + FEED_ALARM_INTERVAL_MS);
      }
    });
  });

  it('overwrites a stale past alarm when publish schedules an expedited backfill', async () => {
    await runInDurableObject(feedStub(1), async (instance, state) => {
      const wanted = Date.now() + 10_000;
      const stalePast = Date.now() - 10 * 60 * 1000;
      const backfill = vi.spyOn(FeedLedger.prototype, 'backfillWantedAt').mockReturnValue(wanted);
      const getAlarmSpy = vi.spyOn(state.storage, 'getAlarm').mockResolvedValueOnce(stalePast);
      const setAlarmSpy = vi.spyOn(state.storage, 'setAlarm').mockResolvedValue(undefined);
      try {
        expect(
          await instance.publish([grantEntry()], fixtureRpcAuth('feed', 'publish', 1))
        ).toEqual({
          status: 'stored',
          vouching: false,
        });
        expect(setAlarmSpy).toHaveBeenCalledWith(wanted);
      } finally {
        setAlarmSpy.mockRestore();
        getAlarmSpy.mockRestore();
        backfill.mockRestore();
        await state.storage.setAlarm(Date.now() + FEED_ALARM_INTERVAL_MS);
      }
    });
  });

  it('refuse to load under another name and answer every call misconfigured', async () => {
    const namespace = env.UTS_FEED_DO;
    const stray = namespace.getByName('development:feed:7');
    expect(feedOfObjectName('development', 'development:feed:7')).toBeNull();
    expect(await stray.publicKeys()).toMatchObject({ status: 'misconfigured' });
    expect(await stray.head()).toEqual({ status: 'misconfigured' });
    expect(await stray.publish([grantEntry()])).toMatchObject({ status: 'misconfigured' });
    const production = namespace.getByName('production:feed:0');
    expect(await production.publicKeys()).toMatchObject({ status: 'misconfigured' });
  });

  it('load their stored keys when opened by a raw id, which carries no name, as an alarm does', async () => {
    const first = await feedStub(0).publicKeys(fixtureRpcAuth('feed', 'publicKeys'));
    const id = env.UTS_FEED_DO.idFromString(feedStub(0).id.toString());
    await runInDurableObject(feedStub(0), (_instance, state) => state.abort('test restart')).catch(
      () => undefined
    );
    expect(await env.UTS_FEED_DO.get(id).publicKeys(fixtureRpcAuth('feed', 'publicKeys'))).toEqual(
      first
    );
  });

  it("refuse stored keys in any object but that feed's object of this environment", async () => {
    const state: unknown = await runInDurableObject(feedStub(1), (_instance, object) =>
      object.storage.get('feed-key-state')
    );
    const stub = () => env.UTS_FEED_DO.getByName('production:feed:1');
    await runInDurableObject(stub(), async (_instance, object) => {
      await object.storage.deleteAlarm();
      await object.storage.deleteAll();
      await object.storage.put('feed-key-state', state);
    });
    await runInDurableObject(stub(), (_instance, object) => object.abort('test restart')).catch(
      () => undefined
    );
    expect(await stub().publicKeys()).toEqual({
      status: 'misconfigured',
      reason: "stored state names feed 1, but this is not that feed's development object",
    });
  });

  it('head({ list: true }) omits an over-cap list and still answers the head alone', async () => {
    const oversized = 'x'.repeat(FEED_INLINE_LIST_MAX_BYTES + 1);
    await feedStub(0).publicKeys(fixtureRpcAuth('feed', 'publicKeys'));
    await runInDurableObject(feedStub(0), async (instance: UtsFeedDO) => {
      const signed = vi.spyOn(FeedLedger.prototype, 'head').mockResolvedValue({
        status: 'signed',
        head: {
          compact: 'headcompact',
          listHash: 'A'.repeat(43),
          issuedAt: 123,
          rev: 0,
          shards: Array.from({ length: FEED_SHARD_COUNT }, () => 'A'.repeat(43)),
        },
      });
      const listed = vi.spyOn(FeedLedger.prototype, 'list').mockReturnValue({
        text: oversized,
        hash: 'A'.repeat(43),
        bytes: FEED_INLINE_LIST_MAX_BYTES + 1,
      });
      try {
        const answer = await instance.head({ list: true }, fixtureRpcAuth('feed', 'head'));
        expect(answer).toEqual({
          status: 'ok',
          head: 'headcompact',
          listHash: 'A'.repeat(43),
          issuedAt: 123,
        });
        expect(FeedReadsHeadSchema.parse(answer)).toEqual(answer);
        // A multi-byte list under the character cap but over the UTF-8 byte cap is omitted too.
        listed.mockReturnValue({
          text: 'é'.repeat(300_000),
          hash: 'A'.repeat(43),
          bytes: 600_000,
        });
        expect(await instance.head({ list: true }, fixtureRpcAuth('feed', 'head'))).toEqual({
          status: 'ok',
          head: 'headcompact',
          listHash: 'A'.repeat(43),
          issuedAt: 123,
        });
        // A list at the UTF-8 byte cap still rides beside the head in the same call.
        listed.mockReturnValue({
          text: 'x'.repeat(FEED_INLINE_LIST_MAX_BYTES),
          hash: 'A'.repeat(43),
          bytes: FEED_INLINE_LIST_MAX_BYTES,
        });
        const atCap = await instance.head({ list: true }, fixtureRpcAuth('feed', 'head'));
        if (atCap.status !== 'ok') throw new Error(`head answered ${atCap.status}`);
        expect(atCap.list?.length).toBe(FEED_INLINE_LIST_MAX_BYTES);
      } finally {
        signed.mockRestore();
        listed.mockRestore();
      }
    });
  });

  it('reach the UTS key set through the key-set shards', async () => {
    await resetKeySetShards();
    const answer = await feedAnswer();
    expect(answer.feeds?.map(entry => entry.feed)).toEqual([0, 1]);
    for (const entry of answer.feeds ?? []) {
      if (entry.status !== 'ok') throw new Error(`feed ${entry.feed} answered ${entry.status}`);
      expect(entry.keys.every(key => feedOfFeedKid(key.kid) === entry.feed)).toBe(true);
    }
  });
});

describe('feed publisher', () => {
  it('answers unpublished and logs the unvouched alert when the objects hold the entries but sign nothing', async () => {
    // The pool's identity store is unreachable, so no feed object backfills or vouches.
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ctx = createExecutionContext();
    const publish = feedPublisher(env, config, ctx);
    expect(await publish([grantEntry(), grantEntry()])).toBe('unpublished');
    expect(await publish([])).toBe('published');
    await waitOnExecutionContext(ctx);
    const logged = errors.mock.calls.map(call => String(call[0])).join('\n');
    expect(logged).toContain('"event":"uts.feed.publish_unvouched"');
    expect(await feedStub(0).publish([grantEntry()], fixtureRpcAuth('feed', 'publish'))).toEqual({
      status: 'stored',
      vouching: false,
    });
  });

  it('answers unpublished, logging kinds and counts only, when neither object takes the batch', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ctx = createExecutionContext();
    const publish = feedPublisher(env, config, ctx);
    const oversized = { ...grantEntry('id-in-no-log'), id: 'x'.repeat(256) };
    expect(await publish([oversized])).toBe('unpublished');
    await waitOnExecutionContext(ctx);
    const logged = errors.mock.calls.map(call => String(call[0])).join('\n');
    expect(logged).toContain('"event":"uts.feed.publish_failed"');
    expect(logged).toContain('"kinds":["grant"],"entries":1');
    expect(logged).not.toContain('x'.repeat(256));
  });
});

describe('FeedReads entrypoint', () => {
  it('answers a head asked for with its list in the old shape alone while it cannot sign', async () => {
    // No good backfill in the pool, so no head is signed: asking for the list changes nothing
    // and no `list` field rides an unavailable answer, in the exact old shape.
    expect(await feedStub(0).head({ list: true }, fixtureRpcAuth('feed', 'head'))).toEqual({
      status: 'unavailable',
    });
    expect(await env.FEED_READS.head(0, { list: true })).toEqual({ status: 'unavailable' });
    expect(await env.FEED_READS.head(0)).toEqual({ status: 'unavailable' });
  });

  it('answers the feed Worker with each object, and refuses a feed index outside the two', async () => {
    expect(FeedReadsHeadSchema.parse(await env.FEED_READS.head(0))).toEqual({
      status: 'unavailable',
    });
    expect(FeedReadsHeadSchema.parse(await env.FEED_READS.head(5))).toEqual({
      status: 'misconfigured',
    });
    expect(FeedReadsListSchema.parse(await env.FEED_READS.list(1, 'A'.repeat(43)))).toEqual({
      status: 'not_found',
    });
    expect(FeedReadsListsSchema.parse(await env.FEED_READS.lists(1, ['A'.repeat(43)]))).toEqual({
      status: 'ok',
      lists: [{ status: 'not_found' }],
    });
    expect(FeedReadsListsSchema.parse(await env.FEED_READS.lists(5, ['A'.repeat(43)]))).toEqual({
      status: 'misconfigured',
    });
  });

  it('refuses every other caller without a call to a feed object', async () => {
    expect(await env.OTHER_READS.head(0)).toEqual({ status: 'refused' });
    expect(await env.OTHER_READS.list(0, 'A'.repeat(43))).toEqual({ status: 'refused' });
    expect(await env.OTHER_READS.lists(0, ['A'.repeat(43)])).toEqual({ status: 'refused' });
  });
});

describe('FeedReads call budget', () => {
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  /** A head the feed Worker accepts: its `iat` is this second, so the head counts as current. */
  const head = (issuedAt = Math.floor(Date.now() / 1000)) => ({
    status: 'ok',
    head: 'head',
    listHash: 'A'.repeat(43),
    issuedAt,
  });
  const slowBundle = (delayMs: number): BundleBinding => ({
    getBundle: async () => {
      await sleep(delayMs);
      return {
        status: 'ok',
        workload: 'uts',
        environment: 'development',
        etag: `"${crypto.randomUUID().replaceAll('-', '')}"`,
        stale: false,
        fetchedAt: new Date().toISOString(),
        secrets: { UTS_DO_RPC_HMAC_KEY: { value: DO_RPC_FIXTURE_KEY, version: 1 } },
        missing: [],
      };
    },
  });
  const headCall = (
    ctx: ExecutionContext,
    bundleMs: number,
    call: (stub: DurableObjectStub<UtsFeedDO>, auth: string) => Promise<unknown>,
    namespace = env.UTS_FEED_DO
  ) =>
    feedCall(
      { ...env, STS: slowBundle(bundleMs), UTS_FEED_DO: namespace },
      config,
      ctx,
      { caller: 'uts-feed-local' },
      0,
      FeedReadsHeadSchema,
      'uts.feed_reads.head',
      'head',
      call
    );

  it('fails closed within the bundle budget when the production mint cannot authenticate', async () => {
    const ctx = createExecutionContext();
    const startedAt = Date.now();
    const call = vi.fn(async () => head());
    const answer = await headCall(ctx, 1_000, call);
    const elapsed = Date.now() - startedAt;
    await waitOnExecutionContext(ctx);
    expect(answer).toEqual({ status: 'unavailable' });
    expect(call).not.toHaveBeenCalled();
    expect(elapsed).toBeLessThan(850);
  });

  it('serves a fast object read after a 400 ms bundle mint', async () => {
    const ctx = createExecutionContext();
    const startedAt = Date.now();
    const answer = await headCall(ctx, 400, async (_stub, auth) => {
      expect(auth).toMatch(/^v2\.[A-Za-z0-9_-]{64}$/);
      await sleep(100);
      return head();
    });
    expect(answer).toMatchObject({ status: 'ok', head: 'head' });
    expect(Date.now() - startedAt).toBeLessThan(1000);
    await waitOnExecutionContext(ctx);
  });

  it('returns a retried head after a 460 ms bundle mint', async () => {
    const ctx = createExecutionContext();
    const attempt = vi.fn(async () => head());
    attempt.mockRejectedValueOnce(new Error('transient transport error'));
    const namespace = new Proxy(env.UTS_FEED_DO, {
      get(target, property) {
        if (property !== 'getByName') return Reflect.get(target, property);
        return (name: string, options?: DurableObjectNamespaceGetDurableObjectOptions) =>
          new Proxy(target.getByName(name), {
            get(stub, method) {
              if (method !== 'head') return Reflect.get(stub, method);
              return async () => {
                try {
                  return await attempt();
                } catch (error) {
                  if (options?.retry?.timeoutMs === undefined) throw error;
                  return await attempt();
                }
              };
            },
          });
      },
    });
    const answer = await headCall(ctx, 460, (stub, auth) => stub.head(undefined, auth), namespace);
    expect(answer).toMatchObject({ status: 'ok', head: 'head' });
    expect(attempt).toHaveBeenCalledTimes(2);
    await waitOnExecutionContext(ctx);
  });

  it('caps a cold-mint head call inside the total head window under 1.4 s', async () => {
    const ctx = createExecutionContext();
    let capturedRetryTimeoutMs: number | undefined;
    const namespace = new Proxy(env.UTS_FEED_DO, {
      get(target, property) {
        if (property !== 'getByName') return Reflect.get(target, property);
        return (name: string, options?: DurableObjectNamespaceGetDurableObjectOptions) => {
          capturedRetryTimeoutMs = options?.retry?.timeoutMs;
          return target.getByName(name, options);
        };
      },
    });
    const startedAt = Date.now();
    const answer = await headCall(ctx, 400, () => new Promise<never>(() => undefined), namespace);
    const elapsed = Date.now() - startedAt;
    await waitOnExecutionContext(ctx);
    expect(answer).toEqual({ status: 'unavailable' });
    expect(capturedRetryTimeoutMs).toBeDefined();
    expect(capturedRetryTimeoutMs).toBeLessThanOrEqual(FEED_HEAD_TOTAL_CALL_DEADLINE_MS - 350);
    expect(capturedRetryTimeoutMs).toBeLessThan(FEED_HEAD_OBJECT_CALL_DEADLINE_MS);
    expect(elapsed).toBeGreaterThanOrEqual(FEED_HEAD_TOTAL_CALL_DEADLINE_MS - 50);
    expect(elapsed).toBeLessThan(FEED_HEAD_TOTAL_CALL_DEADLINE_MS + 350);
  });
});

describe('feed object startup', () => {
  async function restartFeed(options: {
    mode: 'succeed' | 'slow';
    delayMs?: number;
  }): Promise<void> {
    const stub = feedStub(0);
    expect((await stub.publicKeys(fixtureRpcAuth('feed', 'publicKeys'))).status).toBe('ok');
    // Set the mocks before the abort so the reloaded instance's startup backfill enters them.
    // The abort lands asynchronously: a call right after it can still reach the old instance,
    // whose initial backfill already settled against the real store. Poll a neutral read until
    // the startup backfill enters the mock, proving the call reaches the reloaded instance.
    feedBackfill.mode = options.mode;
    feedBackfill.delayMs = options.delayMs ?? 0;
    feedBackfill.entered = 0;
    feedBackfill.completed = 0;
    await runInDurableObject(stub, (_instance, state) => state.abort('test restart')).catch(
      () => undefined
    );
    await vi.waitFor(
      async () => {
        expect(
          (await feedStub(0).list('A'.repeat(43), fixtureRpcAuth('feed', 'list'))).status
        ).toBe('not_found');
        expect(feedBackfill.entered).toBeGreaterThan(0);
      },
      { timeout: 5000, interval: 50 }
    );
  }

  it('completes the first backfill during load so a restarted object answers a head without an alarm', async () => {
    await restartFeed({ mode: 'succeed' });
    expect(await feedStub(0).head(undefined, fixtureRpcAuth('feed', 'head'))).toMatchObject({
      status: 'ok',
    });
  });

  it('serves a cold head through FeedReads while its first backfill completes inside the wait', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await restartFeed({ mode: 'slow', delayMs: 250 });
    const startedAt = Date.now();
    expect(await env.FEED_READS.head(0)).toMatchObject({ status: 'ok' });
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(200);
    expect(elapsed).toBeLessThan(HEAD_BACKFILL_WAIT_MS + 150);
    const logged = errors.mock.calls.map(call => String(call[0])).join('\n');
    expect(logged).not.toContain('uts_feed.head.startup_wait_timed_out');
  });

  it('vouches for a publish that reaches a restarted object while its first backfill completes', async () => {
    await restartFeed({ mode: 'slow', delayMs: 250 });
    const startedAt = Date.now();
    expect(await feedStub(0).publish([grantEntry()], fixtureRpcAuth('feed', 'publish'))).toEqual({
      status: 'stored',
      vouching: true,
    });
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(200);
    expect(elapsed).toBeLessThan(PUBLISH_BACKFILL_WAIT_MS + 150);
  });

  it('answers an unvouched publish once the first backfill outlasts the publish budget', async () => {
    await restartFeed({ mode: 'slow', delayMs: PUBLISH_BACKFILL_WAIT_MS + 400 });
    const startedAt = Date.now();
    expect(await feedStub(0).publish([grantEntry()], fixtureRpcAuth('feed', 'publish'))).toEqual({
      status: 'stored',
      vouching: false,
    });
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(PUBLISH_BACKFILL_WAIT_MS - 100);
    expect(elapsed).toBeLessThan(PUBLISH_BACKFILL_WAIT_MS + 250);
    await new Promise(resolve => setTimeout(resolve, feedBackfill.delayMs - elapsed + 100));
  });

  it('answers publicKeys while the first backfill is still pending', async () => {
    await restartFeed({ mode: 'slow', delayMs: 700 });
    const startedAt = Date.now();
    expect((await feedStub(0).publicKeys(fixtureRpcAuth('feed', 'publicKeys'))).status).toBe('ok');
    expect(Date.now() - startedAt).toBeLessThan(400);
    await new Promise(resolve => setTimeout(resolve, feedBackfill.delayMs + 50));
  });

  it('charges slow authorization to the startup wait through FeedReads', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await restartFeed({ mode: 'slow', delayMs: HEAD_BACKFILL_WAIT_MS + 400 });
    feedAuth.delayMs = 400;
    const startedAt = Date.now();
    expect(await env.FEED_READS.head(0)).toEqual({ status: 'unavailable' });
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(HEAD_BACKFILL_WAIT_MS - 100);
    expect(elapsed).toBeLessThan(HEAD_BACKFILL_WAIT_MS + 250);
    const logged = errors.mock.calls.map(call => String(call[0])).join('\n');
    expect(logged).toContain('"event":"uts_feed.head.startup_wait_timed_out"');
    await new Promise(resolve => setTimeout(resolve, feedBackfill.delayMs - elapsed + 100));
  });

  it('stops the head startup wait at a caller deadline before the backfill budget', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await restartFeed({ mode: 'slow', delayMs: HEAD_BACKFILL_WAIT_MS + 400 });
    const startedAt = Date.now();
    const answer = await feedStub(0).head(
      { deadlineAt: startedAt + 150 },
      fixtureRpcAuth('feed', 'head')
    );
    const elapsed = Date.now() - startedAt;
    expect(answer).toEqual({ status: 'unavailable' });
    expect(elapsed).toBeGreaterThanOrEqual(50);
    expect(elapsed).toBeLessThan(HEAD_BACKFILL_WAIT_MS - 100);
    const logged = errors.mock.calls.map(call => String(call[0])).join('\n');
    expect(logged).toContain('"event":"uts_feed.head.startup_wait_timed_out"');
    await vi.waitFor(() => expect(feedBackfill.completed).toBeGreaterThan(0), { timeout: 5000 });
  });

  it('returns unavailable through FeedReads when the first backfill exceeds the head budget', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await restartFeed({ mode: 'slow', delayMs: HEAD_BACKFILL_WAIT_MS + 400 });
    const startedAt = Date.now();
    expect(await env.FEED_READS.head(0)).toEqual({ status: 'unavailable' });
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(HEAD_BACKFILL_WAIT_MS - 100);
    expect(elapsed).toBeLessThan(HEAD_BACKFILL_WAIT_MS + 250);
    const logged = errors.mock.calls.map(call => String(call[0])).join('\n');
    expect(logged).toContain('"event":"uts_feed.head.startup_wait_timed_out"');
    await new Promise(resolve => setTimeout(resolve, feedBackfill.delayMs - elapsed + 100));
  });
});
