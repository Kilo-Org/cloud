import { runInDurableObject } from 'cloudflare:test';
import { bytesToBase64url } from '@kilocode/worker-utils/base64url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TOKEN_SIGNER_SHARDS } from '../../src/constants';
import { getTokenKeySetStub, getTokenSignerStub } from '../../src/dos/stubs';
import { DOCUMENT_PREFIX } from '../../src/dos/TokenKeySetDO';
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

it('never stores again a list a newer read pushed out during the alarm, nor pushes that one out', async () => {
  const [first, second, third] = [unusedKid(), unusedKid(), unusedKid()];
  await keySet().read([first]);
  await keySet().read([second]);
  // Both kept documents go stale, so the alarm rebuilds both. In one turn of the object, so its
  // own alarm cannot rebuild them before the explicit call below.
  await runInDurableObject(keySet(), async (instance, state) => {
    await instance.invalidate(0);
    await state.storage.deleteAlarm();
  });

  // While the alarm rebuilds the first list, a read of a third list arrives and pushes it out.
  const getJwks = TokenSignerDO.prototype.getJwks;
  let readThird = true;
  vi.spyOn(TokenSignerDO.prototype, 'getJwks').mockImplementation(async function (
    this: TokenSignerDO
  ) {
    if (readThird) {
      readThird = false;
      await keySet().read([third]);
    }
    return await getJwks.call(this);
  });
  await runInDurableObject(keySet(), instance => instance.alarm());

  // The pushed-out first list was not stored again, and the third (current) list was kept.
  expect(await storedLists()).toEqual([second, third].sort());
});

it('reschedules refresh when an invalidation is replayed after the alarm was lost', async () => {
  const stub = keySet();
  await stub.read([unusedKid()]);
  await runInDurableObject(stub, async (instance, state) => {
    await instance.invalidate(0);
    await state.storage.deleteAlarm();
    await instance.invalidate(0);
    expect(await state.storage.getAlarm()).not.toBeNull();
  });
});
