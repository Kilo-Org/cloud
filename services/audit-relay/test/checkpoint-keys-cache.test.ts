import { createExecutionContext, runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it } from 'vitest';
import worker, { resetCheckpointKeysCacheForTest } from '../src';
import { getSignerDOStub } from '../src/dos/SignerDO';
import { env } from './helpers';

const URL = 'https://relay.test/.well-known/audit-checkpoint-keys.json';

const KEY = {
  kty: 'OKP',
  crv: 'Ed25519',
  x: 'cached-public',
  kid: 'cached-kid',
  use: 'sig',
  alg: 'EdDSA',
} as const;

const ROTATED_KEY = { ...KEY, x: 'rotated-public', kid: 'rotated-kid' };

async function signerRequest(): Promise<{ keys: unknown[] }> {
  const response = await worker.fetch(new Request(URL), env, createExecutionContext());
  return (await response.json()) as { keys: unknown[] };
}

async function storeKey(publicKey: object): Promise<void> {
  await runInDurableObject(getSignerDOStub(env), (_instance, state) =>
    state.storage.put('checkpoint_signing_key', { publicKey, pkcs8: 'test-private-placeholder' })
  );
}

afterEach(() => {
  resetCheckpointKeysCacheForTest();
});

it('serves repeated public key reads from the isolate cache and wakes SignerDO once', async () => {
  await storeKey(KEY);
  const calls = { count: 0 };
  await runInDurableObject(getSignerDOStub(env), instance => {
    const read = instance.publicKeys.bind(instance);
    instance.publicKeys = async () => {
      calls.count += 1;
      return read();
    };
  });

  expect(await signerRequest()).toEqual({ keys: [KEY] });
  await storeKey(ROTATED_KEY);
  expect(await signerRequest()).toEqual({ keys: [KEY] });
  expect(await signerRequest()).toEqual({ keys: [KEY] });
  expect(calls.count).toBe(1);

  resetCheckpointKeysCacheForTest();
  expect(await signerRequest()).toEqual({ keys: [ROTATED_KEY] });
  expect(calls.count).toBe(2);
});

it('shares one SignerDO read between concurrent cache misses', async () => {
  await storeKey(ROTATED_KEY);
  const calls = { count: 0 };
  const started = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  await runInDurableObject(getSignerDOStub(env), instance => {
    instance.publicKeys = async () => {
      calls.count += 1;
      started.resolve();
      await held.promise;
      return [KEY];
    };
  });

  const pending = [signerRequest(), signerRequest(), signerRequest()];
  await started.promise;
  held.resolve();
  expect(await Promise.all(pending)).toEqual([
    { keys: [KEY] },
    { keys: [KEY] },
    { keys: [KEY] },
  ]);
  expect(calls.count).toBe(1);
});
