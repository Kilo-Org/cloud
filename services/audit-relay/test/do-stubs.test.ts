import {
  createExecutionContext,
  createScheduledController,
  runInDurableObject,
} from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import worker from '../src';
import { getRegistryDOStub } from '../src/dos/RegistryDO';
import { getSignerDOStub, SignerDO } from '../src/dos/SignerDO';
import { getStreamDOStub } from '../src/dos/StreamDO';
import { getVerifierCoordinatorStub, getVerifierDOStub, VerifierDO } from '../src/dos/VerifierDO';
import { env, uniqueStream } from './helpers';

const PUBLIC_KEY = {
  kty: 'OKP' as const,
  crv: 'Ed25519' as const,
  x: 'test-public',
  kid: 'test-kid',
  use: 'sig' as const,
  alg: 'EdDSA' as const,
};

afterEach(() => {
  vi.restoreAllMocks();
});

it('stub helpers name the same objects as the idFromName routing they replaced', () => {
  const stream = uniqueStream('stub-identity');
  expect(getRegistryDOStub(env).id.equals(env.AUDIT_REGISTRY.idFromName('registry'))).toBe(true);
  expect(getSignerDOStub(env).id.equals(env.AUDIT_SIGNER.idFromName('checkpoint-signer'))).toBe(
    true
  );
  expect(getStreamDOStub(env, stream).id.equals(env.AUDIT_STREAM.idFromName(stream))).toBe(true);
  expect(
    getVerifierDOStub(env, stream).id.equals(env.AUDIT_VERIFIER.idFromName(`holes:${stream}`))
  ).toBe(true);
  expect(getVerifierCoordinatorStub(env).id.equals(env.AUDIT_VERIFIER.idFromName('verifier'))).toBe(
    true
  );
});

it('coordinator helper reaches the stored sweep cursor of the existing coordinator object', async () => {
  const legacy = env.AUDIT_VERIFIER.get(env.AUDIT_VERIFIER.idFromName('verifier'));
  try {
    await getVerifierCoordinatorStub(env).writeSweepCursor('cursor-1');
    expect(await legacy.readSweepCursor()).toBe('cursor-1');
  } finally {
    await getVerifierCoordinatorStub(env).writeSweepCursor(undefined);
  }
});

it('repeats the marked registry floor read for an absent and a stored floor, writing nothing', async () => {
  const stub = getRegistryDOStub(env);
  const stream = uniqueStream('floor');
  expect(await stub.legacyFloor(stream)).toBe(0);
  expect(await stub.legacyFloor(stream)).toBe(0);

  await runInDurableObject(stub, (_instance, state) =>
    state.storage.put(`head:${stream}`, { seq: 42 })
  );
  try {
    expect(await stub.legacyFloor(stream)).toBe(42);
    expect(await stub.legacyFloor(stream)).toBe(42);
    const keys = await runInDurableObject(stub, (_instance, state) => [
      ...state.storage.list().keys(),
    ]);
    expect(keys).toEqual([`head:${stream}`]);
  } finally {
    await runInDurableObject(stub, (_instance, state) => state.storage.delete(`head:${stream}`));
  }
});

it('repeats the marked signer read with no key and with one key, leaving the stored bytes alone', async () => {
  const stub = getSignerDOStub(env);
  expect(await stub.publicKeys()).toEqual([]);
  expect(await stub.publicKeys()).toEqual([]);

  const stored = { publicKey: PUBLIC_KEY, pkcs8: 'test-private-placeholder' };
  await runInDurableObject(stub, (_instance, state) =>
    state.storage.put('checkpoint_signing_key', stored)
  );
  try {
    expect(await stub.publicKeys()).toEqual([PUBLIC_KEY]);
    expect(await stub.publicKeys()).toEqual([PUBLIC_KEY]);
    expect(
      await runInDurableObject(stub, (_instance, state) =>
        state.storage.get('checkpoint_signing_key')
      )
    ).toEqual(stored);
  } finally {
    await runInDurableObject(stub, (_instance, state) =>
      state.storage.delete('checkpoint_signing_key')
    );
  }
  expect(await stub.publicKeys()).toEqual([]);
});

it('repeats the marked sweep cursor read with no cursor and with one cursor', async () => {
  const stub = getVerifierCoordinatorStub(env);
  await stub.writeSweepCursor(undefined);
  expect(await stub.readSweepCursor()).toBeUndefined();
  expect(await stub.readSweepCursor()).toBeUndefined();

  try {
    await stub.writeSweepCursor('cursor-2');
    expect(await stub.readSweepCursor()).toBe('cursor-2');
    expect(await stub.readSweepCursor()).toBe('cursor-2');
  } finally {
    await stub.writeSweepCursor(undefined);
  }
});

it('rejects a stub retry budget outside the runtime range', () => {
  expect(() => env.AUDIT_REGISTRY.getByName('registry', { retry: { maxRetries: 11 } })).toThrow(
    RangeError
  );
  expect(() => env.AUDIT_REGISTRY.getByName('registry', { retry: { timeoutMs: 100 } })).toThrow(
    RangeError
  );
});

it('the keys route makes one signer attempt when the object reports a retryable failure', async () => {
  const calls = vi
    .spyOn(SignerDO.prototype, 'publicKeys')
    .mockRejectedValue(Object.assign(new Error('object reset'), { retryable: true }));

  await expect(
    worker.fetch(
      new Request('https://relay.test/.well-known/audit-checkpoint-keys.json'),
      env,
      createExecutionContext()
    )
  ).rejects.toThrow('object reset');
  expect(calls).toHaveBeenCalledTimes(1);
});

it('the keys route makes one signer attempt when the object reports an overload', async () => {
  const calls = vi
    .spyOn(SignerDO.prototype, 'publicKeys')
    .mockRejectedValue(
      Object.assign(new Error('overloaded'), { retryable: true, overloaded: true })
    );

  await expect(
    worker.fetch(
      new Request('https://relay.test/.well-known/audit-checkpoint-keys.json'),
      env,
      createExecutionContext()
    )
  ).rejects.toThrow('overloaded');
  expect(calls).toHaveBeenCalledTimes(1);
});

it('the hourly sweep makes one cursor read attempt when the object reports a retryable failure', async () => {
  const calls = vi
    .spyOn(VerifierDO.prototype, 'readSweepCursor')
    .mockRejectedValue(Object.assign(new Error('object moved'), { retryable: true }));

  await expect(
    worker.scheduled(createScheduledController({ cron: '0 * * * *' }), env)
  ).rejects.toThrow('object moved');
  expect(calls).toHaveBeenCalledTimes(1);
});

it('the hourly sweep makes one cursor read attempt when the object reports an overload', async () => {
  const calls = vi
    .spyOn(VerifierDO.prototype, 'readSweepCursor')
    .mockRejectedValue(
      Object.assign(new Error('overloaded'), { retryable: true, overloaded: true })
    );

  await expect(
    worker.scheduled(createScheduledController({ cron: '0 * * * *' }), env)
  ).rejects.toThrow('overloaded');
  expect(calls).toHaveBeenCalledTimes(1);
});

it('the sweep writes the cursor once, without an outer retry loop', async () => {
  await getVerifierCoordinatorStub(env).writeSweepCursor(undefined);
  const writes = vi.spyOn(VerifierDO.prototype, 'writeSweepCursor');
  await worker.scheduled(createScheduledController({ cron: '0 * * * *' }), env);
  expect(writes).toHaveBeenCalledTimes(1);
  expect(writes).toHaveBeenCalledWith(undefined);
});
