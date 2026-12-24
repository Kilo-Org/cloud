import { createExecutionContext, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { JWKS_PATH } from '@kilocode/sts-contracts';
import { bytesToBase64url } from '@kilocode/worker-utils/base64url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  TOKEN_JWKS_CACHE_MS,
  TOKEN_KEY_SET_REFRESH_AHEAD_MS,
  TOKEN_KEY_SET_RETRY_MS,
  TOKEN_SIGNER_SHARDS,
} from '../../src/constants';
import { getTokenKeySetStub, getTokenSignerStub } from '../../src/dos/stubs';
import { DOCUMENT_PREFIX, TokenKeySetDO, documentName } from '../../src/dos/TokenKeySetDO';
import { TokenSignerDO } from '../../src/dos/TokenSignerDO';
import { handleRequest } from '../../src/http';
import { stubOfflineNetwork } from './manager';
import { resetTokenKeySetObject, resetTokenSignerObject } from './reset';
import { config, env } from './test-env';

const keySet = () => getTokenKeySetStub(env, config);

beforeEach(async () => {
  stubOfflineNetwork();
  for (let shard = 0; shard < TOKEN_SIGNER_SHARDS; shard += 1) {
    await resetTokenSignerObject(getTokenSignerStub(env, config, shard));
  }
  await resetTokenKeySetObject(keySet());
});

afterEach(async () => {
  vi.restoreAllMocks();
  await runInDurableObject(keySet(), (_instance, state) => state.storage.deleteAlarm());
});

const unusedKid = () => bytesToBase64url(crypto.getRandomValues(new Uint8Array(32)));

function storedLists(): Promise<string[]> {
  return runInDurableObject(keySet(), async (_instance, state) =>
    [...(await state.storage.list<{ revokedKids: string }>({ prefix: DOCUMENT_PREFIX })).values()]
      .map(document => document.revokedKids)
      .sort()
  );
}

function storedAlarm(): Promise<number | null> {
  return runInDurableObject(keySet(), (_instance, state) => state.storage.getAlarm());
}

/** Blocks the first `documentName` digest of `message` until the returned release is called. */
function holdDigest(message: string) {
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let blocked = false;
  vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (algorithm, data) => {
    if (!blocked && new TextDecoder().decode(data as Uint8Array) === message) {
      blocked = true;
      entered.resolve();
      await release.promise;
    }
    return await digest(algorithm, data);
  });
  return { entered: entered.promise, release: () => release.resolve(), wasBlocked: () => blocked };
}

/** Restarts the object with the list's document unread, as a background rebuild leaves it. */
async function restartUnread(revokedKids: string): Promise<void> {
  const name = await documentName(revokedKids);
  await runInDurableObject(keySet(), async (_instance, state) => {
    const document = await state.storage.get<Record<string, unknown>>(name);
    if (document === undefined) throw new Error(`no stored document for ${revokedKids}`);
    await state.storage.put(name, { ...document, read: false });
  });
  // A separate turn, so the write above is committed before the restart.
  await runInDurableObject(keySet(), (_instance, state) => state.abort('restart')).catch(
    () => undefined
  );
}

it('keeps the retry backoff when a read arrives after a failed refresh', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await keySet().read([]);
  const builtAt = await runInDurableObject(
    keySet(),
    async (_instance, state) =>
      (await state.storage.get<{ builtAt: number }>(await documentName('')))?.builtAt ?? 0
  );
  const refreshAt = builtAt + TOKEN_JWKS_CACHE_MS - TOKEN_KEY_SET_REFRESH_AHEAD_MS;
  vi.spyOn(Date, 'now').mockReturnValue(refreshAt);
  vi.spyOn(TokenSignerDO.prototype, 'getJwks').mockRejectedValue(new Error('shard down'));

  // The refresh fails: the alarm backs off.
  expect(await runDurableObjectAlarm(keySet())).toBe(true);
  expect(await storedAlarm()).toBe(refreshAt + TOKEN_KEY_SET_RETRY_MS);
  // A read of the still-fresh document must not pull the alarm back to the passed refresh time.
  expect(await keySet().read([])).toMatchObject({ status: 'ok', stale: false });
  expect(await storedAlarm()).toBe(refreshAt + TOKEN_KEY_SET_RETRY_MS);
});

it('does not write back a list a newer read pushed out while a read waited on its rebuild', async () => {
  const [first, second, third] = [unusedKid(), unusedKid(), unusedKid()];
  await keySet().read([first]);
  await keySet().read([second]);
  // Both go stale; the second is read (and rebuilt) again, so only the first is left stale.
  // In one turn of the object, so its own alarm cannot rebuild both first.
  await runInDurableObject(keySet(), async (instance, state) => {
    await instance.invalidate(0);
    await state.storage.deleteAlarm();
  });
  await keySet().read([second]);

  // The alarm rebuilds the first list; a read of it joins that rebuild, and while the shard calls
  // are in flight a read of a third list pushes the first list out.
  const getJwks = TokenSignerDO.prototype.getJwks;
  let started = false;
  let joined = false;
  let shardCallsWhileJoined = 0;
  vi.spyOn(TokenSignerDO.prototype, 'getJwks').mockImplementation(async function (
    this: TokenSignerDO
  ) {
    if (!started) {
      started = true;
      // Hold the alarm's rebuild of the first list until the read of it has joined.
      while (!joined) await scheduler.wait(5);
      await scheduler.wait(20);
      await keySet().read([third]);
    } else if (joined) {
      shardCallsWhileJoined += 1;
    }
    return await getJwks.call(this);
  });
  const alarm = runInDurableObject(keySet(), instance => instance.alarm());
  while (!started) await scheduler.wait(5);
  const joinedRead = keySet().read([first]);
  joined = true;
  const [, answer] = await Promise.all([alarm, joinedRead]);

  // The read got the rebuilt set and built nothing of its own: after it joined, the shards were
  // called by the third list's build and at most the alarm's three other calls, never by a second
  // build of the first list (which would add four more).
  expect(answer).toMatchObject({ status: 'ok', stale: false });
  expect(shardCallsWhileJoined).toBeGreaterThanOrEqual(TOKEN_SIGNER_SHARDS);
  expect(shardCallsWhileJoined).toBeLessThan(2 * TOKEN_SIGNER_SHARDS);
  expect(await storedLists()).toEqual([second, third].sort());
});

it('rebuilds a list invalidated during an alarm run whose own alarm joined that run', async () => {
  await keySet().read([unusedKid()]);
  await keySet().read([unusedKid()]);

  // Hold the first list's rebuild, so the invalidation replaces the second one before its turn.
  const getJwks = TokenSignerDO.prototype.getJwks;
  let started = false;
  let released = false;
  vi.spyOn(TokenSignerDO.prototype, 'getJwks').mockImplementation(async function (
    this: TokenSignerDO
  ) {
    started = true;
    while (!released) await scheduler.wait(5);
    return await getJwks.call(this);
  });
  const stale = await runInDurableObject(keySet(), async (instance, state) => {
    await instance.invalidate(0);
    const running = instance.alarm();
    while (!started) await scheduler.wait(5);
    await instance.invalidate(0);
    // The joined call below stands for this alarm firing; nothing else is left to wake the object.
    await state.storage.deleteAlarm();
    const joined = instance.alarm();
    released = true;
    await Promise.all([running, joined]);
    const documents = await state.storage.list<{ stale: boolean }>({ prefix: DOCUMENT_PREFIX });
    return [...documents.values()].map(document => document.stale);
  });

  expect(stale).toEqual([false, false]);
});

it('keeps a due alarm that has not run yet when a read of another list asks for a later one', async () => {
  const [first, second] = [unusedKid(), unusedKid()];
  await keySet().read([first]);
  const builtAt = await runInDurableObject(
    keySet(),
    async (_instance, state) =>
      (await state.storage.get<{ builtAt: number }>(await documentName(first)))?.builtAt ?? 0
  );
  const firstRefresh = builtAt + TOKEN_JWKS_CACHE_MS - TOKEN_KEY_SET_REFRESH_AHEAD_MS;
  expect(await storedAlarm()).toBe(firstRefresh);

  // The first list's refresh is due but has not run; a read of a second list arrives.
  vi.spyOn(Date, 'now').mockReturnValue(firstRefresh + 1);
  await keySet().read([second]);
  expect(await storedAlarm()).toBe(firstRefresh);
});

it('keeps the retry backoff across an eviction', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await keySet().read([]);
  const builtAt = await runInDurableObject(
    keySet(),
    async (_instance, state) =>
      (await state.storage.get<{ builtAt: number }>(await documentName('')))?.builtAt ?? 0
  );
  const refreshAt = builtAt + TOKEN_JWKS_CACHE_MS - TOKEN_KEY_SET_REFRESH_AHEAD_MS;
  vi.spyOn(Date, 'now').mockReturnValue(refreshAt);
  vi.spyOn(TokenSignerDO.prototype, 'getJwks').mockRejectedValue(new Error('shard down'));
  expect(await runDurableObjectAlarm(keySet())).toBe(true);
  expect(await storedAlarm()).toBe(refreshAt + TOKEN_KEY_SET_RETRY_MS);

  await runInDurableObject(keySet(), (_instance, state) => state.abort('evicted')).catch(
    () => undefined
  );
  expect(await keySet().read([])).toMatchObject({ status: 'ok', stale: false });
  expect(await storedAlarm()).toBe(refreshAt + TOKEN_KEY_SET_RETRY_MS);
});

it('answers 503 for a set that is past its period when it reaches the Worker, and keeps nothing', async () => {
  const served = async (revoked: string) => {
    const response = await handleRequest(
      new Request(`${config.issuer}${JWKS_PATH}`),
      { ...env, TOKEN_SIGNING_KIDS_REVOKED: revoked },
      createExecutionContext()
    );
    return response.status;
  };
  const [kept, aged] = [unusedKid(), unusedKid()];
  const read = TokenKeySetDO.prototype.read;
  const reads = vi.spyOn(TokenKeySetDO.prototype, 'read').mockImplementation(async function (
    this: TokenKeySetDO,
    revokedKids: readonly string[]
  ) {
    const answer = await read.call(this, revokedKids);
    // The answer for `aged` arrives one period after its build: expired in transit.
    return revokedKids.includes(aged) && answer.status === 'ok'
      ? { ...answer, builtAt: Date.now() - TOKEN_JWKS_CACHE_MS }
      : answer;
  });

  vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(await served(kept)).toBe(200);
  // Expired in transit: the same 503 as when no set is available...
  expect(await served(aged)).toBe(503);
  // ...and nothing kept: the isolate's copy for the other list still serves.
  expect(await served(kept)).toBe(200);
  expect(reads).toHaveBeenCalledTimes(2);
});

it('stops background rebuilds once the run of retries has ended, until a change note', async () => {
  await keySet().read([]);
  // A stale rebuild gave the document a fresh build time after its retries ran out.
  const now = Date.now();
  const name = await documentName('');
  await runInDurableObject(keySet(), async (_instance, state) => {
    const document = await state.storage.get<Record<string, unknown>>(name);
    await state.storage.put(name, {
      ...document,
      builtAt: now,
      stale: true,
      retry: { until: now - 1, next: now - 1 },
    });
    await state.storage.deleteAlarm();
  });
  // A separate turn, so the write above is committed before the restart.
  await runInDurableObject(keySet(), (_instance, state) => state.abort('restart')).catch(
    () => undefined
  );
  const shardReads = vi.spyOn(TokenSignerDO.prototype, 'getJwks');
  const stored = await runInDurableObject(keySet(), (_instance, state) =>
    state.storage.get<{ stale: boolean; builtAt: number; retry: unknown }>(name)
  );
  expect(stored).toMatchObject({ stale: true, builtAt: now, retry: { until: now - 1 } });

  await runInDurableObject(keySet(), instance => instance.alarm());
  expect(shardReads).not.toHaveBeenCalled();

  // A change note clears the retry state, and the alarm rebuilds again.
  await runInDurableObject(keySet(), async (instance, state) => {
    await instance.invalidate(0);
    await state.storage.deleteAlarm();
  });
  await runInDurableObject(keySet(), instance => instance.alarm());
  expect(shardReads).toHaveBeenCalledTimes(TOKEN_SIGNER_SHARDS);
});

it('keeps the most recently stored lists across a restart', async () => {
  // Two lists whose storage keys sort against their store order.
  let first = unusedKid();
  let second = unusedKid();
  while ((await documentName(second)) > (await documentName(first))) {
    [first, second] = [unusedKid(), unusedKid()];
  }
  await keySet().read([first]);
  await keySet().read([second]);
  await runInDurableObject(keySet(), (_instance, state) => state.abort('restart')).catch(
    () => undefined
  );

  const third = unusedKid();
  await keySet().read([third]);
  expect(await storedLists()).toEqual([second, third].sort());
});

it('writes no read mark for a list a newer read evicted while the mark resolved', async () => {
  const [first, second, third] = [unusedKid(), unusedKid(), unusedKid()];
  await keySet().read([first]);
  await keySet().read([second]);
  // A document left unread by a rebuild takes its read mark on the next read.
  await restartUnread(first);

  const held = holdDigest(first);
  const { lists } = await runInDurableObject(keySet(), async (instance, state) => {
    const marking = instance.read([first]);
    await held.entered;
    // A read of a third list trims the first list while its mark resolves the digest.
    await instance.read([third]);
    held.release();
    expect(await marking).toMatchObject({ status: 'ok' });
    await state.storage.deleteAlarm();
    const documents = [
      ...(await state.storage.list<{ revokedKids: string }>({ prefix: DOCUMENT_PREFIX })).values(),
    ];
    return { lists: documents.map(document => document.revokedKids).sort() };
  });
  expect(held.wasBlocked()).toBe(true);
  // The evicted list stayed evicted: at most `KEPT_LISTS` documents, never the first list again.
  expect(lists).toEqual([second, third].sort());
});

it('keeps a change note revision a resolved read mark would have overwritten', async () => {
  const [first, second] = [unusedKid(), unusedKid()];
  await keySet().read([first]);
  await keySet().read([second]);
  await restartUnread(first);

  const held = holdDigest(first);
  const { firstDocument, lists } = await runInDurableObject(keySet(), async (instance, state) => {
    const marking = instance.read([first]);
    await held.entered;
    // The change note marks every held document stale while the mark resolves its digest.
    await instance.invalidate(0);
    held.release();
    expect(await marking).toMatchObject({ status: 'ok' });
    await state.storage.deleteAlarm();
    const documents = [
      ...(
        await state.storage.list<{ revokedKids: string; stale: boolean }>({
          prefix: DOCUMENT_PREFIX,
        })
      ).values(),
    ];
    return {
      lists: documents.map(document => document.revokedKids).sort(),
      firstDocument: documents.find(document => document.revokedKids === first),
    };
  });
  expect(held.wasBlocked()).toBe(true);
  expect(lists).toEqual([first, second].sort());
  // The change note's stale revision won: the mark wrote nothing back over it.
  expect(firstDocument).toMatchObject({ stale: true });
});
