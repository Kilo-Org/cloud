import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { getFeedStub, getManagerAuthStub, getSignerStub } from '../../src/dos/stubs';
import { config, env } from './test-env';

const REFUSED = { status: 'misconfigured', reason: 'load failed' } as const;

/**
 * Replaces an object's stored state with something its load cannot parse, then restarts it. The
 * constructor's load fails inside its `blockConcurrencyWhile`, which catches the failure, so the
 * object it leaves answers `misconfigured` instead of throwing from its not-loaded phase. Every
 * call after the restart takes a fresh stub: workerd keeps the broken actor channel on the stub
 * that aborted, and a new stub opens a new one.
 */
describe('a durable object whose load fails', () => {
  it('answers signer calls misconfigured when its stored state cannot load', async () => {
    const before = getSignerStub(env, config, 15);
    await runInDurableObject(before, async (_instance, state) => {
      await state.storage.deleteAlarm();
      await state.storage.put('signer-state', { not: 'a signer state' });
    });
    await runInDurableObject(before, (_instance, state) => state.abort('test restart')).catch(
      () => undefined
    );
    await vi.waitFor(
      async () => {
        expect(await getSignerStub(env, config, 15).publicKeys()).toEqual(REFUSED);
      },
      { timeout: 5000 }
    );
    expect(await getSignerStub(env, config, 15).removeKid('uts-token-15-abc')).toEqual(REFUSED);
  });

  it('answers feed calls misconfigured when its stored state cannot load', async () => {
    const before = getFeedStub(env, config, 1);
    await runInDurableObject(before, async (_instance, state) => {
      await state.storage.deleteAlarm();
      await state.storage.put('feed-key-state', { not: 'a feed state' });
    });
    await runInDurableObject(before, (_instance, state) => state.abort('test restart')).catch(
      () => undefined
    );
    await vi.waitFor(
      async () => {
        expect(await getFeedStub(env, config, 1).publicKeys()).toEqual(REFUSED);
      },
      { timeout: 5000 }
    );
    expect(await getFeedStub(env, config, 1).head()).toEqual({ status: 'misconfigured' });
    expect(await getFeedStub(env, config, 1).publish([])).toEqual(REFUSED);
  });

  it('answers manager key and login calls misconfigured when its stored key cannot load', async () => {
    const before = getManagerAuthStub(env, config);
    await runInDurableObject(before, async (_instance, state) => {
      await state.storage.put('manager-login-key', { not: 'a login key' });
    });
    await runInDurableObject(before, (_instance, state) => state.abort('test restart')).catch(
      () => undefined
    );
    await vi.waitFor(
      async () => {
        expect(await getManagerAuthStub(env, config).jwks()).toEqual(REFUSED);
      },
      { timeout: 5000 }
    );
    expect(await getManagerAuthStub(env, config).signLoginJwt()).toEqual(REFUSED);
  });
});
