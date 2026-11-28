import { runInDurableObject } from 'cloudflare:test';
import { bytesToBase64url } from '@kilocode/worker-utils/base64url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  TOKEN_JWKS_CACHE_MS,
  TOKEN_KEY_SET_REFRESH_AHEAD_MS,
  TOKEN_KEY_SET_RETRY_MS,
  TOKEN_SIGNER_SHARDS,
} from '../../src/constants';
import { getTokenKeySetStub, getTokenSignerStub } from '../../src/dos/stubs';
import { DOCUMENT_PREFIX, documentName } from '../../src/dos/TokenKeySetDO';
import { TokenSignerDO } from '../../src/dos/TokenSignerDO';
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
  await runInDurableObject(keySet(), instance => instance.alarm());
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
  vi.spyOn(TokenSignerDO.prototype, 'getJwks').mockImplementation(async function (
    this: TokenSignerDO
  ) {
    if (!started) {
      started = true;
      // Joins the alarm's rebuild of the first list; it settles after that rebuild.
      void keySet().read([first]);
      await scheduler.wait(20);
      await keySet().read([third]);
    }
    return await getJwks.call(this);
  });
  await runInDurableObject(keySet(), instance => instance.alarm());
  // Let the joined read finish its work after the rebuild it waited on.
  await scheduler.wait(200);

  expect(started).toBe(true);
  expect(await storedLists()).toEqual([second, third].sort());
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
