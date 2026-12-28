import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  getFeedStub,
  getLoginRotationStub,
  getManagerAuthStub,
  getSignerStub,
} from '../../src/dos/stubs';
import { fixtureRpcAuth } from './support';
import { config, env } from './test-env';

/**
 * The methods marked `retryable()` answer a replay: they read memory or stored state and write
 * neither. These cases repeat each marked read and compare the stored state around them.
 */
describe('native Durable Object retries', () => {
  it('answers repeated marked feed reads identically and leaves the stored keys alone', async () => {
    const stub = getFeedStub(env, config, 0);
    // The first read bootstraps the object; it is the only write of this case.
    expect(await stub.publicKeys(fixtureRpcAuth('feed', 'publicKeys'))).toMatchObject({
      status: 'ok',
    });
    const stored = await runInDurableObject(stub, (_instance, state) =>
      state.storage.get('feed-key-state')
    );

    const keys = await stub.publicKeys(fixtureRpcAuth('feed', 'publicKeys'));
    expect(await stub.publicKeys(fixtureRpcAuth('feed', 'publicKeys'))).toEqual(keys);

    expect(
      await runInDurableObject(stub, (_instance, state) => state.storage.get('feed-key-state'))
    ).toEqual(stored);
  });

  it('answers repeated marked manager key-set reads identically and never creates the key', async () => {
    const stub = getManagerAuthStub(env, config);
    const first = await stub.jwks(fixtureRpcAuth('manager', 'jwks'));
    expect(first).toEqual({ status: 'ok', jwks: { keys: [] } });
    expect(await stub.jwks(fixtureRpcAuth('manager', 'jwks'))).toEqual(first);
    expect(
      await runInDurableObject(stub, (_instance, state) => state.storage.get('manager-login-key'))
    ).toBeUndefined();
  });

  it('answers repeated marked signer public-key reads identically and leaves the stored state alone', async () => {
    const stub = getSignerStub(env, config, 0);
    // The first read bootstraps the object; it is the only write of this case.
    expect(
      await stub.publicKeys(fixtureRpcAuth('signer', 'publicKeys', 0), { oidcAlgs: true })
    ).toMatchObject({ status: 'ok' });
    const stored = await runInDurableObject(stub, (_instance, state) =>
      state.storage.get('signer-state')
    );

    const keys = await stub.publicKeys(fixtureRpcAuth('signer', 'publicKeys', 0), {
      oidcAlgs: true,
    });
    expect(
      await stub.publicKeys(fixtureRpcAuth('signer', 'publicKeys', 0), { oidcAlgs: true })
    ).toEqual(keys);
    expect(
      await runInDurableObject(stub, (_instance, state) => state.storage.get('signer-state'))
    ).toEqual(stored);
  });

  it('answers repeated marked rotation phase reads identically and writes nothing', async () => {
    const stub = getLoginRotationStub(env, config);
    const before = await runInDurableObject(stub, (_instance, state) => state.storage.list());
    const first = await stub.phase();
    expect(first.switchedAt).toEqual({});
    expect(await stub.phase()).toEqual(first);
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.list())).toEqual(
      before
    );
  });
});
