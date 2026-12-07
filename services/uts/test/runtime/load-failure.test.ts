import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { getFeedStub, getManagerAuthStub, getSignerStub } from '../../src/dos/stubs';
import { config, env } from './test-env';

const REFUSED = { status: 'misconfigured', reason: 'load failed' } as const;

/**
 * Replaces an object's stored state with something its load cannot parse, then restarts it. The
 * constructor's load fails inside its `blockConcurrencyWhile`, which catches the failure, so the
 * object it leaves answers `misconfigured` instead of throwing from its not-loaded phase. A call
 * that still reaches the instance from before the restart is retried until the new one answers.
 */
describe('a durable object whose load fails', () => {
  it('answers signer calls misconfigured when its stored state cannot load', async () => {
    const stub = getSignerStub(env, config, 15);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.deleteAlarm();
      await state.storage.put('signer-state', { not: 'a signer state' });
    });
    await runInDurableObject(stub, (_instance, state) => state.abort('test restart')).catch(
      () => undefined
    );
    await vi.waitFor(
      async () => {
        expect(await stub.publicKeys()).toEqual(REFUSED);
      },
      { timeout: 5000 }
    );
    expect(await stub.removeKid('uts-token-15-abc')).toEqual(REFUSED);
  });

  it('answers feed calls misconfigured when its stored state cannot load', async () => {
    const stub = getFeedStub(env, config, 1);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.deleteAlarm();
      await state.storage.put('feed-key-state', { not: 'a feed state' });
    });
    await runInDurableObject(stub, (_instance, state) => state.abort('test restart')).catch(
      () => undefined
    );
    await vi.waitFor(
      async () => {
        expect(await stub.publicKeys()).toEqual(REFUSED);
      },
      { timeout: 5000 }
    );
    expect(await stub.head()).toEqual({ status: 'misconfigured' });
    expect(await stub.publish([])).toEqual(REFUSED);
  });

  it('answers manager key and login calls misconfigured when its stored key cannot load', async () => {
    const stub = getManagerAuthStub(env, config);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('manager-login-key', { not: 'a login key' });
    });
    await runInDurableObject(stub, (_instance, state) => state.abort('test restart')).catch(
      () => undefined
    );
    await vi.waitFor(
      async () => {
        expect(await stub.jwks()).toEqual(REFUSED);
      },
      { timeout: 5000 }
    );
    expect(await stub.signLoginJwt()).toEqual(REFUSED);
  });
});
