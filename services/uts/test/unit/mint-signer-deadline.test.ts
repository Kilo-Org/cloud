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
      return {
        signMany: async (...args: unknown[]): Promise<SignManyResult> => {
          harness.calls.push({ method: 'signMany', args });
          return { status: 'signed', kid: 'kid', tokens: ['token'] };
        },
        signManyWithIdToken: async (...args: unknown[]): Promise<SignManyWithIdTokenResult> => {
          harness.calls.push({ method: 'signManyWithIdToken', args });
          return { status: 'signed', kid: 'kid', tokens: ['token'], idToken: ES384_TOKEN };
        },
        signIdToken: async (...args: unknown[]): Promise<SignResult> => {
          harness.calls.push({ method: 'signIdToken', args });
          return { status: 'signed', kid: 'kid', token: ES384_TOKEN };
        },
        signLogoutToken: async (...args: unknown[]): Promise<SignResult> => {
          harness.calls.push({ method: 'signLogoutToken', args });
          return { status: 'signed', kid: 'kid', token: ES384_TOKEN };
        },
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
});
