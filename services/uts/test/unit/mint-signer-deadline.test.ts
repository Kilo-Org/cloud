import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type * as RpcAuthModule from '../../src/dos/rpc-auth';
import type * as StubsModule from '../../src/dos/stubs';
import type {
  RelyingPartySignOptions,
  SignManyResult,
  SignManyWithIdTokenResult,
  SignResult,
} from '../../src/dos/UtsSignerDO';
import type { Env, UtsConfig } from '../../src/env';
import type {
  SignableIdTokenBaseClaims,
  SignableIdTokenClaims,
  SignableLogoutTokenClaims,
} from '../../src/keys/claims';
import {
  idTokenSignerAccess,
  invalidateSignerAuthCache,
  logoutTokenSignerAccess,
  signerAccess,
  signerWithIdTokenAccess,
  SIGNER_DO_RPC_MINT_TIMEOUT_MS,
  SIGNER_SIGN_DEADLINE_MS,
} from '../../src/token/mint';

type RpcTarget = { class: string; method: string; object: string };
type MintResult =
  | { status: 'token'; token: string }
  | { status: 'unavailable' }
  | { status: 'misconfigured' };
type MintOptions = { nowMs?: number; bundleTimeoutMs?: number };

const harness = vi.hoisted(() => ({
  mints: [] as Array<{ target: RpcTarget; options: MintOptions | undefined }>,
  mintImpl: null as
    | null
    | ((target: RpcTarget, options: MintOptions | undefined) => Promise<MintResult>),
  stubOptions: [] as Array<{ signer: number; options: unknown }>,
  calls: [] as Array<{ method: string; args: unknown[] }>,
  rpcError: null as null | Error | (() => unknown),
  rpcResult: null as null | ((method: string) => unknown),
}));

vi.mock('../../src/dos/rpc-auth', async importOriginal => {
  const actual = await importOriginal<typeof RpcAuthModule>();
  return {
    ...actual,
    mintDoRpcAuth: (async (
      _env: Parameters<typeof actual.mintDoRpcAuth>[0],
      _config: Parameters<typeof actual.mintDoRpcAuth>[1],
      _ctx: Parameters<typeof actual.mintDoRpcAuth>[2],
      target: Parameters<typeof actual.mintDoRpcAuth>[3],
      options?: Parameters<typeof actual.mintDoRpcAuth>[4]
    ) => {
      harness.mints.push({ target, options });
      if (harness.mintImpl !== null) return await harness.mintImpl(target, options);
      return { status: 'token' as const, token: `v2.${'A'.repeat(64)}` };
    }) as typeof actual.mintDoRpcAuth,
  };
});

vi.mock('../../src/dos/stubs', async importOriginal => {
  const actual = await importOriginal<typeof StubsModule>();
  return {
    ...actual,
    getSignerStub: (
      _env: Parameters<typeof actual.getSignerStub>[0],
      _config: Parameters<typeof actual.getSignerStub>[1],
      signer: number,
      options?: Parameters<typeof actual.getSignerStub>[3]
    ) => {
      harness.stubOptions.push({ signer, options });
      const rpc = async <T>(method: string, args: unknown[]): Promise<T> => {
        harness.calls.push({ method, args });
        if (harness.rpcError !== null) {
          const failure =
            typeof harness.rpcError === 'function' ? harness.rpcError() : harness.rpcError;
          throw failure;
        }
        if (harness.rpcResult !== null) return harness.rpcResult(method) as T;
        if (method === 'signMany') {
          return { status: 'signed', kid: 'kid', tokens: ['token'] } as T;
        }
        if (method === 'signManyWithIdToken') {
          return { status: 'signed', kid: 'kid', tokens: ['token'], idToken: ES384_TOKEN } as T;
        }
        return { status: 'signed', kid: 'kid', token: ES384_TOKEN } as T;
      };
      return {
        signMany: (...args: unknown[]): Promise<SignManyResult> => rpc('signMany', args),
        signManyWithIdToken: (...args: unknown[]): Promise<SignManyWithIdTokenResult> =>
          rpc('signManyWithIdToken', args),
        signIdToken: (...args: unknown[]): Promise<SignResult> => rpc('signIdToken', args),
        signLogoutToken: (...args: unknown[]): Promise<SignResult> => rpc('signLogoutToken', args),
      };
    },
  };
});

const T0 = 1_800_000_000_000;
const ES384_TOKEN = `${Buffer.from(JSON.stringify({ alg: 'ES384' })).toString('base64url')}.payload.signature`;
const config = { environment: 'development', jurisdiction: 'none' } as unknown as UtsConfig;
const envWith = (secret: string): Env => ({ UTS_DO_RPC_HMAC_KEY: secret }) as unknown as Env;
const env = envWith('do-rpc-signer-cache-fixture-key-0001');
const accessClaims = [{ scope: 'openid' }] as never;
const idBaseClaims = { sub: 'subject' } as unknown as SignableIdTokenBaseClaims;
const idClaims = { sub: 'subject' } as unknown as SignableIdTokenClaims;
const logoutClaims = { sub: 'subject', sid: 'sid-1' } as unknown as SignableLogoutTokenClaims;

let errors: MockInstance<typeof console.error>;

beforeEach(() => {
  errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  harness.mints.length = 0;
  harness.mintImpl = null;
  harness.stubOptions.length = 0;
  harness.calls.length = 0;
  harness.rpcError = null;
  harness.rpcResult = null;
  invalidateSignerAuthCache();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('signer signing deadlines and DO RPC auth reuse', () => {
  it('reuses a bucketed token across calls, invalidates explicitly, and isolates secret sources', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
    const sign = signerAccess(env, config);
    expect(await sign('grant-1', accessClaims)).toEqual({ status: 'signed', tokens: ['token'] });
    now.mockReturnValue(T0 + 1);
    expect(await sign('grant-1', accessClaims)).toEqual({ status: 'signed', tokens: ['token'] });
    expect(harness.mints).toHaveLength(1);

    invalidateSignerAuthCache();
    now.mockReturnValue(T0 + 2);
    expect(await sign('grant-1', accessClaims)).toEqual({ status: 'signed', tokens: ['token'] });
    expect(harness.mints).toHaveLength(2);

    now.mockReturnValue(T0 + 3);
    expect(
      await signerAccess(envWith('do-rpc-signer-cache-fixture-key-0002'), config)(
        'grant-1',
        accessClaims
      )
    ).toEqual({ status: 'signed', tokens: ['token'] });
    expect(harness.mints).toHaveLength(3);

    now.mockReturnValue(T0 + 30_000);
    expect(await sign('grant-1', accessClaims)).toEqual({ status: 'signed', tokens: ['token'] });
    expect(harness.mints).toHaveLength(4);
  });

  it('passes a bounded bundle timeout to uncached mints and fails closed without a mint budget', async () => {
    let now = T0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    expect(await signerAccess(env, config)('grant-1', accessClaims)).toEqual({
      status: 'signed',
      tokens: ['token'],
    });
    expect(harness.mints).toHaveLength(1);
    expect(harness.mints[0]?.options).toEqual({
      nowMs: T0,
      bundleTimeoutMs: SIGNER_DO_RPC_MINT_TIMEOUT_MS,
    });

    invalidateSignerAuthCache();
    harness.mints.length = 0;
    harness.calls.length = 0;
    now = T0;
    let nowCalls = 0;
    clock.mockImplementation(() => {
      nowCalls += 1;
      return nowCalls <= 1 ? T0 : T0 + 4_200;
    });
    expect(await signerAccess(env, config)('grant-1', accessClaims)).toEqual({
      status: 'signed',
      tokens: ['token'],
    });
    expect(harness.mints[0]?.options).toEqual({
      nowMs: T0,
      bundleTimeoutMs: SIGNER_SIGN_DEADLINE_MS - 4_200 - 500,
    });

    invalidateSignerAuthCache();
    harness.mints.length = 0;
    harness.calls.length = 0;
    now = T0;
    nowCalls = 0;
    clock.mockImplementation(() => {
      nowCalls += 1;
      return nowCalls === 1 ? T0 : T0 + 4_600;
    });
    expect(await signerAccess(env, config)('grant-1', accessClaims)).toEqual({
      status: 'unavailable',
    });
    expect(harness.mints).toHaveLength(0);
    expect(harness.calls).toHaveLength(0);
  });

  it('returns unavailable without calling the signer when the deadline elapses during minting', async () => {
    let now = T0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    harness.mintImpl = async () => {
      now = T0 + SIGNER_SIGN_DEADLINE_MS;
      return { status: 'token', token: `v2.${'B'.repeat(64)}` };
    };
    expect(await signerAccess(env, config)('grant-1', accessClaims)).toEqual({
      status: 'unavailable',
    });
    expect(harness.mints).toHaveLength(1);
    expect(harness.calls).toHaveLength(0);

    now = T0;
    clock.mockImplementation(() => now);
    invalidateSignerAuthCache();
    harness.mints.length = 0;
    harness.mintImpl = async () => {
      now = T0 + SIGNER_SIGN_DEADLINE_MS;
      return { status: 'token', token: `v2.${'B'.repeat(64)}` };
    };
    expect(
      await signerWithIdTokenAccess(env, config)('grant-1', accessClaims, idBaseClaims)
    ).toEqual({ status: 'unavailable' });
    expect(harness.calls).toHaveLength(0);
  });

  it('forwards deadlineAt and caller options to all four signing RPCs without mutating them', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0);
    const deadlineAt = T0 + SIGNER_SIGN_DEADLINE_MS;
    const options: RelyingPartySignOptions = { alg: 'ES384' };

    expect(await signerAccess(env, config)('grant-1', accessClaims)).toEqual({
      status: 'signed',
      tokens: ['token'],
    });
    expect(harness.calls[0]).toEqual({
      method: 'signMany',
      args: [accessClaims, `v2.${'A'.repeat(64)}`, deadlineAt],
    });

    expect(
      await signerWithIdTokenAccess(env, config)('grant-1', accessClaims, idBaseClaims, options)
    ).toEqual({ status: 'signed', tokens: ['token'], idToken: ES384_TOKEN });
    expect(harness.calls[1]?.method).toBe('signManyWithIdToken');
    expect(harness.calls[1]?.args).toEqual([
      accessClaims,
      idBaseClaims,
      `v2.${'A'.repeat(64)}`,
      { alg: 'ES384', deadlineAt },
    ]);
    expect(options).toEqual({ alg: 'ES384' });
    expect(harness.stubOptions.every(entry => entry.signer >= 0)).toBe(true);

    expect(await idTokenSignerAccess(env, config)('grant-1', idClaims, options)).toEqual({
      status: 'signed',
      token: ES384_TOKEN,
    });
    expect(harness.mints.map(entry => entry.target.method)).toEqual([
      'signMany',
      'signManyWithIdToken',
      'signIdToken',
    ]);
    expect(harness.calls[2]?.args[2]).toEqual({ alg: 'ES384', deadlineAt });
    expect(options).toEqual({ alg: 'ES384' });

    expect(await logoutTokenSignerAccess(env, config)(logoutClaims, options)).toEqual({
      status: 'signed',
      token: ES384_TOKEN,
    });
    expect(harness.mints.map(entry => entry.target.method)).toEqual([
      'signMany',
      'signManyWithIdToken',
      'signIdToken',
      'signLogoutToken',
    ]);
    expect(harness.calls[3]?.args[2]).toEqual({ alg: 'ES384', deadlineAt });
    expect(options).toEqual({ alg: 'ES384' });

    harness.calls.length = 0;
    invalidateSignerAuthCache();
    expect(await idTokenSignerAccess(env, config)('grant-1', idClaims, options)).toEqual({
      status: 'signed',
      token: ES384_TOKEN,
    });
    expect(harness.calls[0]?.args[2]).toEqual({ alg: 'ES384', deadlineAt });
    expect(options).toEqual({ alg: 'ES384' });
    expect(errors).not.toHaveBeenCalled();
  });

  it('fails closed on a signer reset without repeating the RPC', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0);
    const reset = new Error('Durable Object reset because its code was updated.');
    harness.rpcError = reset;
    const cases: Array<{
      method: string;
      sign: () => Promise<unknown>;
    }> = [
      {
        method: 'signMany',
        sign: () => signerAccess(env, config)('grant-1', accessClaims),
      },
      {
        method: 'signManyWithIdToken',
        sign: () => signerWithIdTokenAccess(env, config)('grant-1', accessClaims, idBaseClaims),
      },
      {
        method: 'signIdToken',
        sign: () => idTokenSignerAccess(env, config)('grant-1', idClaims),
      },
      {
        method: 'signLogoutToken',
        sign: () => logoutTokenSignerAccess(env, config)(logoutClaims),
      },
    ];

    for (const testCase of cases) {
      invalidateSignerAuthCache();
      harness.mints.length = 0;
      harness.stubOptions.length = 0;
      harness.calls.length = 0;
      errors.mockClear();

      expect(await testCase.sign()).toEqual({ status: 'unavailable' });
      expect(harness.calls.map(call => call.method)).toEqual([testCase.method]);
      expect(harness.mints).toHaveLength(1);
      expect(harness.stubOptions).toEqual([
        {
          signer: expect.any(Number),
          options: { ['retry']: { maxRetries: 1, timeoutMs: SIGNER_SIGN_DEADLINE_MS } },
        },
      ]);
      expect(errors).toHaveBeenCalledTimes(1);
    }
  });

  it('disables runtime retries when less than the minimum retry budget remains', async () => {
    let now = T0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    harness.mintImpl = async () => {
      now = T0 + SIGNER_SIGN_DEADLINE_MS - 499;
      return { status: 'token', token: `v2.${'A'.repeat(64)}` };
    };

    expect(await signerAccess(env, config)('grant-1', accessClaims)).toEqual({
      status: 'signed',
      tokens: ['token'],
    });
    expect(harness.mints[0]?.options).toEqual({
      nowMs: T0,
      bundleTimeoutMs: SIGNER_DO_RPC_MINT_TIMEOUT_MS,
    });
    expect(harness.stubOptions).toEqual([
      { signer: expect.any(Number), options: { ['retry']: { maxRetries: 0 } } },
    ]);
  });

  it('does not repeat signer failures across reset, overloaded, and transport errors', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0);
    const failures: unknown[] = [
      new Error('Durable Object reset because its code was updated.'),
      Object.assign(new Error('Durable Object reset because its code was updated.'), {
        overloaded: true,
      }),
      new Error('Durable Object is overloaded.'),
      new Error('Network connection lost.'),
      new Error('internal error; reference = abc'),
      new Error('Durable Object is broken: test'),
      new Error('signer exploded'),
    ];

    for (const failure of failures) {
      invalidateSignerAuthCache();
      harness.mints.length = 0;
      harness.calls.length = 0;
      harness.stubOptions.length = 0;
      errors.mockClear();
      harness.rpcError = failure as Error;

      expect(await signerAccess(env, config)('grant-1', accessClaims)).toEqual({
        status: 'unavailable',
      });
      expect(harness.calls).toHaveLength(1);
      expect(harness.stubOptions).toHaveLength(1);
      expect(harness.mints).toHaveLength(1);
      expect(errors).toHaveBeenCalledTimes(1);
      expect(String(errors.mock.calls[0]?.[0])).toContain('uts.mint.sign_failed');
    }
  });

  it('returns unavailable after a reset once the signing deadline has elapsed without repeating the RPC', async () => {
    let now = T0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    harness.rpcError = () => {
      now = T0 + SIGNER_SIGN_DEADLINE_MS;
      return new Error('Durable Object reset because its code was updated.');
    };

    expect(await signerAccess(env, config)('grant-1', accessClaims)).toEqual({
      status: 'unavailable',
    });
    expect(harness.calls).toHaveLength(1);
    expect(harness.mints).toHaveLength(1);
    expect(harness.stubOptions).toHaveLength(1);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0]?.[0])).toContain('uts.mint.sign_failed');
  });

  it('fails each consecutive reset call once while reusing the auth token', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0);
    harness.rpcError = new Error('Durable Object reset because its code was updated.');

    expect(await signerAccess(env, config)('grant-1', accessClaims)).toEqual({
      status: 'unavailable',
    });
    expect(await signerAccess(env, config)('grant-1', accessClaims)).toEqual({
      status: 'unavailable',
    });
    expect(harness.calls).toHaveLength(2);
    expect(harness.mints).toHaveLength(1);
    expect(errors).toHaveBeenCalledTimes(2);
  });

  it('returns misconfigured for a refused signer response without repeating the RPC', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0);
    harness.rpcResult = () => ({ status: 'refused', reason: 'unauthorized' });

    expect(await signerAccess(env, config)('grant-1', accessClaims)).toEqual({
      status: 'misconfigured',
      reason: 'unauthorized',
    });
    expect(harness.calls).toHaveLength(1);
    expect(harness.stubOptions).toHaveLength(1);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0]?.[0])).toContain('uts.mint.sign_refused');
  });

  it('does not call or repeat the signer when the auth mint is unavailable', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0);
    harness.mintImpl = async () => ({ status: 'unavailable' });
    expect(await signerAccess(env, config)('grant-1', accessClaims)).toEqual({
      status: 'unavailable',
    });
    expect(harness.mints).toHaveLength(1);
    expect(harness.calls).toHaveLength(0);
    expect(harness.stubOptions).toHaveLength(0);
    expect(errors).not.toHaveBeenCalled();
  });
});
