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
  callImpl: null as null | ((method: string) => unknown),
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
      const call = async <T>(method: string, args: unknown[]): Promise<T> => {
        harness.calls.push({ method, args });
        if (harness.callImpl !== null) return (await harness.callImpl(method)) as T;
        if (method === 'signMany') {
          return { status: 'signed', kid: 'kid', tokens: ['token'] } as T;
        }
        if (method === 'signManyWithIdToken') {
          return { status: 'signed', kid: 'kid', tokens: ['token'], idToken: ES384_TOKEN } as T;
        }
        return { status: 'signed', kid: 'kid', token: ES384_TOKEN } as T;
      };
      return {
        signMany: (...args: unknown[]): Promise<SignManyResult> => call('signMany', args),
        signManyWithIdToken: (...args: unknown[]): Promise<SignManyWithIdTokenResult> =>
          call('signManyWithIdToken', args),
        signIdToken: (...args: unknown[]): Promise<SignResult> => call('signIdToken', args),
        signLogoutToken: (...args: unknown[]): Promise<SignResult> => call('signLogoutToken', args),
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
  harness.callImpl = null;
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

  it('retries once with a fresh stub after a signer reset across all four signing RPCs', async () => {
    const reset = new Error('Durable Object reset because its code was updated.');
    const now = T0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const signedByMethod: Record<string, unknown> = {
      signMany: { status: 'signed', kid: 'kid', tokens: ['token'] },
      signManyWithIdToken: {
        status: 'signed',
        kid: 'kid',
        tokens: ['token'],
        idToken: ES384_TOKEN,
      },
      signIdToken: { status: 'signed', kid: 'kid', token: ES384_TOKEN },
      signLogoutToken: { status: 'signed', kid: 'kid', token: ES384_TOKEN },
    };
    const cases: Array<{
      method: string;
      sign: () => Promise<unknown>;
      expected: unknown;
    }> = [
      {
        method: 'signMany',
        sign: () => signerAccess(env, config)('grant-1', accessClaims),
        expected: { status: 'signed', tokens: ['token'] },
      },
      {
        method: 'signManyWithIdToken',
        sign: () => signerWithIdTokenAccess(env, config)('grant-1', accessClaims, idBaseClaims),
        expected: { status: 'signed', tokens: ['token'], idToken: ES384_TOKEN },
      },
      {
        method: 'signIdToken',
        sign: () => idTokenSignerAccess(env, config)('grant-1', idClaims),
        expected: { status: 'signed', token: ES384_TOKEN },
      },
      {
        method: 'signLogoutToken',
        sign: () => logoutTokenSignerAccess(env, config)(logoutClaims),
        expected: { status: 'signed', token: ES384_TOKEN },
      },
    ];

    for (const testCase of cases) {
      invalidateSignerAuthCache();
      harness.mints.length = 0;
      harness.stubOptions.length = 0;
      harness.calls.length = 0;
      errors.mockClear();
      let attempts = 0;
      harness.callImpl = method => {
        attempts += 1;
        if (attempts === 1) throw reset;
        return signedByMethod[method];
      };

      expect(await testCase.sign()).toEqual(testCase.expected);
      expect(harness.calls.map(call => call.method)).toEqual([testCase.method, testCase.method]);
      expect(harness.mints).toHaveLength(1);
      expect(harness.stubOptions).toHaveLength(2);
      expect(harness.stubOptions[1]?.options).toEqual(harness.stubOptions[0]?.options);
      const auths = harness.calls.map(call =>
        call.args.find(arg => typeof arg === 'string' && arg.startsWith('v2.'))
      );
      expect(auths[0]).toBeDefined();
      expect(auths[1]).toBe(auths[0]);
      expect(errors).not.toHaveBeenCalled();
    }
  });

  it('returns unavailable and logs once after two consecutive signer resets', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0);
    const reset = new Error('Durable Object reset because its code was updated.');
    harness.callImpl = () => {
      throw reset;
    };

    expect(await signerAccess(env, config)('grant-1', accessClaims)).toEqual({
      status: 'unavailable',
    });
    expect(harness.calls).toHaveLength(2);
    expect(harness.mints).toHaveLength(1);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0]?.[0])).toContain('uts.mint.sign_failed');
  });

  it('does not retry a reset after the signing deadline has elapsed', async () => {
    let now = T0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    harness.callImpl = () => {
      now = T0 + SIGNER_SIGN_DEADLINE_MS;
      throw new Error('Durable Object reset because its code was updated.');
    };

    expect(await signerAccess(env, config)('grant-1', accessClaims)).toEqual({
      status: 'unavailable',
    });
    expect(harness.calls).toHaveLength(1);
    expect(harness.stubOptions).toHaveLength(1);
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it('does not retry non-reset or overloaded signer failures', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0);
    const failures: unknown[] = [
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
      harness.calls.length = 0;
      harness.stubOptions.length = 0;
      errors.mockClear();
      harness.callImpl = () => {
        throw failure;
      };
      expect(await signerAccess(env, config)('grant-1', accessClaims)).toEqual({
        status: 'unavailable',
      });
      expect(harness.calls).toHaveLength(1);
      expect(harness.stubOptions).toHaveLength(1);
      expect(errors).toHaveBeenCalledTimes(1);
    }
  });

  it('does not retry a refused signer response or an auth mint failure', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0);
    harness.callImpl = () => ({ status: 'refused', reason: 'unauthorized' });

    expect(await signerAccess(env, config)('grant-1', accessClaims)).toEqual({
      status: 'misconfigured',
      reason: 'unauthorized',
    });
    expect(harness.calls).toHaveLength(1);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0]?.[0])).toContain('uts.mint.sign_refused');

    invalidateSignerAuthCache();
    harness.mints.length = 0;
    harness.calls.length = 0;
    errors.mockClear();
    harness.mintImpl = async () => ({ status: 'unavailable' });
    expect(await signerAccess(env, config)('grant-1', accessClaims)).toEqual({
      status: 'unavailable',
    });
    expect(harness.mints).toHaveLength(1);
    expect(harness.calls).toHaveLength(0);
    expect(errors).not.toHaveBeenCalled();
  });
});
