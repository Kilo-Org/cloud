import { createExecutionContext, runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import worker, { ageCheckpointKeysCacheForTest, resetCheckpointKeysCacheForTest } from '../src';
import { SignerDO, getSignerDOStub, type CheckpointPublicKey } from '../src/dos/SignerDO';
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

function signerRequest(): Promise<Response> {
  return worker.fetch(new Request(URL), env, createExecutionContext());
}

async function keysOf(response: Response): Promise<{ keys: unknown[] }> {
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

it('serves a cached key set, shrinks max-age, and re-reads after the TTL', async () => {
  await storeKey(KEY);
  const first = await signerRequest();
  expect(await keysOf(first)).toEqual({ keys: [KEY] });
  expect(first.headers.get('cache-control')).toBe('public, max-age=60');
  expect(first.headers.get('age')).toBeNull();

  // A changed stored key is invisible while the isolate copy is fresh: no second object read.
  await storeKey(ROTATED_KEY);
  expect(await keysOf(await signerRequest())).toEqual({ keys: [KEY] });
  expect(await keysOf(await signerRequest())).toEqual({ keys: [KEY] });

  ageCheckpointKeysCacheForTest(30_000);
  const aged = await signerRequest();
  expect(await keysOf(aged)).toEqual({ keys: [KEY] });
  const maxAge = Number((aged.headers.get('cache-control') ?? '').replace('public, max-age=', ''));
  expect(maxAge).toBeLessThan(60);
  expect(maxAge).toBeLessThanOrEqual(30);
  expect(aged.headers.get('age')).toBeNull();

  // Past the TTL the object is read again.
  ageCheckpointKeysCacheForTest(31_000);
  const refreshed = await signerRequest();
  expect(await keysOf(refreshed)).toEqual({ keys: [ROTATED_KEY] });
  expect(refreshed.headers.get('cache-control')).toBe('public, max-age=60');
});

it('serves a concurrent cache miss even when the first signer read fails', async () => {
  const started = Promise.withResolvers<void>();
  const interrupted = Promise.withResolvers<CheckpointPublicKey[]>();
  const read = vi
    .spyOn(SignerDO.prototype, 'publicKeys')
    .mockImplementationOnce(() => {
      started.resolve();
      return interrupted.promise;
    })
    .mockResolvedValueOnce([KEY]);
  try {
    const first = signerRequest();
    const settled = Promise.allSettled([first]);
    await started.promise;
    const second = signerRequest();
    interrupted.reject(new Error('signer request interrupted'));
    expect(await keysOf(await second)).toEqual({ keys: [KEY] });
    await settled;
  } finally {
    read.mockRestore();
  }
});

it('does not cache a failed read', async () => {
  await storeKey({ ...KEY, x: '' });
  await expect(signerRequest()).rejects.toThrow();

  await storeKey(KEY);
  expect(await keysOf(await signerRequest())).toEqual({ keys: [KEY] });
});
