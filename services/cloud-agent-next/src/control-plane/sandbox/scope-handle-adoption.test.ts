import { describe, expect, it } from 'vitest';
import type {
  RuntimeProxyGrantDenial,
  RuntimeProxyGrantIssuance,
} from '../../runtime-credential-proxy-rpc.js';
import { CanonicalHandleMinter } from './scope-handle-adoption.js';

const DENIED: RuntimeProxyGrantDenial = { type: 'denied', reason: 'revoked' };

describe('CanonicalHandleMinter', () => {
  it('preserves a single-flight denial and clears it after settling', async () => {
    let mintCalls = 0;
    let claimCalls = 0;
    let settle: (result: RuntimeProxyGrantIssuance) => void = () => {};
    const minter = new CanonicalHandleMinter<string, string>(
      () => {
        mintCalls++;
        return new Promise(resolve => {
          settle = resolve;
        });
      },
      async () => {
        claimCalls++;
        return { exp: 5, sessionId: 'issuer' };
      }
    );
    const leader = minter.shared('key', 'peer', 'fence', 'attempt-1');
    const joiner = minter.shared('key', 'peer', 'fence', 'attempt-2');
    expect(mintCalls).toBe(1);
    settle(DENIED);
    await expect(leader).resolves.toEqual(DENIED);
    await expect(joiner).resolves.toEqual(DENIED);
    expect(claimCalls).toBe(0);
    expect(minter.size).toBe(0);

    const next = minter.shared('key', 'peer', 'fence', 'attempt-3');
    expect(mintCalls).toBe(2);
    settle(DENIED);
    await expect(next).resolves.toEqual(DENIED);
  });

  it.each([null, { type: 'unavailable' } as const])(
    'keeps a non-denial mint result %j as null without reading claims',
    async result => {
      let claimCalls = 0;
      const minter = new CanonicalHandleMinter<string, string>(
        async () => result,
        async () => {
          claimCalls++;
          return { exp: 5, sessionId: 'issuer' };
        }
      );
      await expect(minter.shared('key', 'peer', 'fence', 'attempt')).resolves.toBeNull();
      expect(claimCalls).toBe(0);
    }
  );

  it('returns a successful mint unchanged', async () => {
    const minter = new CanonicalHandleMinter<string, string>(
      async () => 'handle.jwt',
      async handle => ({ exp: handle === 'handle.jwt' ? 5 : 0, sessionId: 'issuer' })
    );
    await expect(minter.shared('key', 'peer', 'fence', 'attempt')).resolves.toEqual({
      handle: 'handle.jwt',
      exp: 5_000,
      issuerSessionId: 'issuer',
    });
  });
});
