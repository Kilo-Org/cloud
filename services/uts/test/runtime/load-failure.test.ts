import { describe, expect, it } from 'vitest';
import { UtsManagerAuthDO } from '../../src/dos/UtsManagerAuthDO';
import { UtsSignerDO } from '../../src/dos/UtsSignerDO';
import { UtsFeedDO } from '../../src/feed/UtsFeedDO';
import { env } from './test-env';

/**
 * A durable object state whose first storage read throws, as a failed load does. The pool cannot
 * make real storage fail, so each object is built directly from this state; the runtime resets
 * such an object on its next call, and the point here is that the instance it leaves behind
 * answers `misconfigured` instead of throwing.
 */
function failedLoad(name: string): {
  ctx: DurableObjectState;
  settled: () => Promise<void>;
} {
  let block: Promise<void> = Promise.resolve();
  const ctx = {
    id: { name, equals: () => true, toString: () => name },
    storage: {
      get: async () => {
        throw new Error('storage unavailable');
      },
    },
    blockConcurrencyWhile: (callback: () => Promise<void>) => {
      block = callback();
      return block;
    },
  } as unknown as DurableObjectState;
  return { ctx, settled: async () => await block.catch(() => undefined) };
}

const REFUSED = { status: 'misconfigured', reason: 'load failed' } as const;

describe('a durable object whose load fails', () => {
  it('answers signer calls misconfigured instead of throwing while it is not loaded', async () => {
    const { ctx, settled } = failedLoad('development:signer:00');
    const signer = new UtsSignerDO(ctx, env);
    await settled();
    expect(await signer.publicKeys()).toEqual(REFUSED);
    expect(await signer.removeKid('uts-token-0-abc')).toEqual(REFUSED);
  });

  it('answers feed calls misconfigured', async () => {
    const { ctx, settled } = failedLoad('development:feed:0');
    const feed = new UtsFeedDO(ctx, env);
    await settled();
    expect(await feed.publicKeys()).toEqual(REFUSED);
    expect(await feed.head()).toEqual({ status: 'misconfigured' });
    expect(await feed.publish([])).toEqual(REFUSED);
    await expect(feed.alarm()).resolves.toBeUndefined();
  });

  it('answers manager key and login calls misconfigured', async () => {
    const { ctx, settled } = failedLoad('development:manager-auth');
    const manager = new UtsManagerAuthDO(ctx, env);
    await settled();
    expect(await manager.jwks()).toEqual(REFUSED);
    expect(await manager.signLoginJwt()).toEqual(REFUSED);
  });
});
