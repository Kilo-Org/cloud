import { runInDurableObject } from 'cloudflare:test';
import {
  isDurableObjectRetryDeadline,
  stubRetryForDeadline,
  withCallScope,
} from '@kilocode/worker-utils';
import { describe, expect, it } from 'vitest';
import {
  feedObjectName,
  getFeedStub,
  getLoginRotationStub,
  getManagerAuthStub,
} from '../../src/dos/stubs';
import { config, env } from './test-env';

/**
 * The methods marked `retryable()` answer a replay: they read memory or stored state and write
 * neither. These cases repeat each marked read and compare the stored state around them, then
 * check the stub budget the runtime accepts.
 */
describe('native Durable Object retries', () => {
  it('answers repeated marked feed reads identically and leaves the stored keys alone', async () => {
    const stub = getFeedStub(env, config, 0);
    // The first read bootstraps the object; it is the only write of this case.
    expect(await stub.publicKeys()).toMatchObject({ status: 'ok' });
    const stored = await runInDurableObject(stub, (_instance, state) =>
      state.storage.get('feed-key-state')
    );

    const keys = await stub.publicKeys();
    expect(await stub.publicKeys()).toEqual(keys);

    const hash = 'A'.repeat(43);
    const list = await stub.list(hash);
    expect(await stub.list(hash)).toEqual(list);

    const head = await stub.head();
    expect(await stub.head()).toEqual(head);

    expect(
      await runInDurableObject(stub, (_instance, state) => state.storage.get('feed-key-state'))
    ).toEqual(stored);
  });

  it('answers repeated marked manager key-set reads identically and never creates the key', async () => {
    const stub = getManagerAuthStub(env, config);
    const first = await stub.jwks();
    expect(first).toEqual({ status: 'ok', jwks: { keys: [] } });
    expect(await stub.jwks()).toEqual(first);
    expect(
      await runInDurableObject(stub, (_instance, state) => state.storage.get('manager-login-key'))
    ).toBeUndefined();
  });

  it('answers repeated marked rotation phase reads identically and writes nothing', async () => {
    const stub = getLoginRotationStub(env, config);
    const before = await runInDurableObject(stub, (_instance, state) => state.storage.list());
    const first = await stub.phase();
    expect(first.switchedAt).toEqual({});
    expect(await stub.phase()).toEqual(first);
    expect(
      await runInDurableObject(stub, (_instance, state) => state.storage.list())
    ).toEqual(before);
  });
});

describe('stub retry budgets', () => {
  it('turns a millisecond deadline into a budget and refuses one the runtime rejects', async () => {
    const now = Date.now();
    expect(stubRetryForDeadline(now + 5_000, now)).toEqual({ timeoutMs: 5_000 });
    // Below the runtime's 500 ms minimum a budget becomes a single attempt.
    expect(stubRetryForDeadline(now + 250, now)).toEqual({ maxRetries: 0 });

    const bounded = getFeedStub(env, config, 1, { retry: { maxRetries: 0 } });
    expect(await bounded.publicKeys()).toMatchObject({ status: 'ok' });

    const name = feedObjectName('development', 1);
    expect(() => env.UTS_FEED_DO.getByName(name, { retry: { timeoutMs: 499 } })).toThrow(
      RangeError
    );
    expect(() => env.UTS_FEED_DO.getByName(name, { retry: { timeoutMs: 60_001 } })).toThrow(
      RangeError
    );
    expect(() => env.UTS_FEED_DO.getByName(name, { retry: { maxRetries: 11 } })).toThrow(RangeError);
  });

  it('rejects at the call deadline when the operation does not settle', async () => {
    const started = Date.now();
    const error = await withCallScope(
      { deadlineAt: started + 25 },
      () => new Promise(() => {})
    ).catch(reason => reason);
    expect(isDurableObjectRetryDeadline(error)).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
