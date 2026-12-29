import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UTS_RPC_AUTH_BUCKET_MS } from '@kilocode/uts-contracts';
import {
  UTS_SIGNER_DO_CLASS,
  invalidateDoRpcAuthCache,
  signerRpcIdentity,
} from '../../src/dos/rpc-auth';
import type { Env, UtsConfig } from '../../src/env';
import type * as RpcAuth from '../../src/dos/rpc-auth';
import { signerForGrant } from '../../src/keys/signer-choice';

const observed = vi.hoisted(() => ({
  mintCalls: [] as Array<{
    target: { class: string; method: string; object: string };
    options: { nowMs?: number; bundleTimeoutMs?: number } | undefined;
  }>,
  mintResult: null as
    | null
    | { status: 'token'; token: string }
    | { status: 'unavailable' }
    | { status: 'misconfigured' },
  beforeFingerprint: null as null | (() => Promise<void> | void),
  stubCalls: [] as Array<{ method: string; args: unknown[] }>,
  stubResult: null as unknown,
  stubOptions: [] as unknown[],
  nextToken: 1,
}));

vi.mock('../../src/dos/rpc-auth', async importOriginal => {
  const actual = await importOriginal<typeof RpcAuth>();
  return {
    ...actual,
    cacheFingerprint: async (parts: string[]) => {
      await observed.beforeFingerprint?.();
      return await actual.cacheFingerprint(parts);
    },
    mintDoRpcAuth: async (
      _env: unknown,
      _config: unknown,
      _ctx: unknown,
      target: { class: string; method: string; object: string },
      options?: { nowMs?: number; bundleTimeoutMs?: number }
    ) => {
      observed.mintCalls.push({ target, options });
      if (observed.mintResult !== null) return observed.mintResult;
      const token = `token-${observed.nextToken}`;
      observed.nextToken += 1;
      return { status: 'token' as const, token };
    },
  };
});

const {
  SIGNER_CALL_DEADLINE_MARGIN_MS,
  SIGNER_DO_RPC_MINT_TIMEOUT_MS,
  SIGNER_MIN_OBJECT_CALL_RESERVE_MS,
  SIGNER_SIGN_DEADLINE_MS,
  idTokenSignerAccess,
  invalidateSignerAuthCache,
  logoutTokenSignerAccess,
  signerAccess,
  signerWithIdTokenAccess,
} = await import('../../src/token/mint');

const config = { environment: 'production', jurisdiction: 'eu' } as UtsConfig;
const KEY = 'signer-rpc-fixture-key-0000000000001';
const BASE = 1_800_000_000_000;

function makeEnv(key = KEY): Env {
  return {
    UTS_DO_RPC_HMAC_KEY: key,
    UTS_SIGNER_DO: {
      jurisdiction: () => ({
        getByName: (name: string, options?: unknown) => {
          observed.stubOptions.push({ name, options });
          return makeStub();
        },
      }),
    },
  } as unknown as Env;
}

function makeStub() {
  const record =
    (method: string, fallback: unknown) =>
    async (...args: unknown[]) => {
      observed.stubCalls.push({ method, args });
      return observed.stubResult ?? fallback;
    };
  return {
    signMany: record('signMany', { status: 'signed', kid: 'kid', tokens: ['token'] }),
    signManyWithIdToken: record('signManyWithIdToken', {
      status: 'signed',
      kid: 'kid',
      tokens: ['token'],
      idToken: 'id-token',
    }),
    signIdToken: record('signIdToken', { status: 'signed', kid: 'kid', token: 'id-token' }),
    signLogoutToken: record('signLogoutToken', { status: 'signed', kid: 'kid', token: 'logout' }),
  };
}

let now = BASE;

beforeEach(() => {
  now = BASE;
  observed.mintCalls = [];
  observed.mintResult = null;
  observed.beforeFingerprint = null;
  observed.stubCalls = [];
  observed.stubResult = null;
  observed.stubOptions = [];
  observed.nextToken = 1;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  invalidateSignerAuthCache();
  invalidateDoRpcAuthCache();
});

afterEach(() => {
  vi.restoreAllMocks();
  invalidateSignerAuthCache();
  invalidateDoRpcAuthCache();
});

describe('signer DO RPC auth reuse and deadline budgeting', () => {
  it('reuses a minted token within its acceptance bucket and re-mints on expiry or secret change', async () => {
    const env = makeEnv();
    const access = signerAccess(env, config);

    await expect(access('grant-a', [])).resolves.toEqual({ status: 'signed', tokens: ['token'] });
    await expect(access('grant-a', [])).resolves.toEqual({ status: 'signed', tokens: ['token'] });

    expect(observed.mintCalls).toHaveLength(1);
    expect(observed.stubCalls).toHaveLength(2);
    expect(observed.stubCalls[1]?.args[1]).toBe(observed.stubCalls[0]?.args[1]);
    expect(observed.stubCalls[0]?.args[1]).toBe('token-1');

    await signerWithIdTokenAccess(env, config)('grant-a', [], {} as never);
    expect(observed.mintCalls).toHaveLength(2);
    expect(observed.mintCalls[0]?.target).toEqual({
      class: UTS_SIGNER_DO_CLASS,
      method: 'signMany',
      object: signerRpcIdentity(config, signerForGrant('grant-a')),
    });
    expect(observed.mintCalls[1]?.target.method).toBe('signManyWithIdToken');

    await signerAccess(makeEnv('signer-rpc-fixture-key-0000000000002'), config)('grant-a', []);
    expect(observed.mintCalls).toHaveLength(3);

    now = BASE + UTS_RPC_AUTH_BUCKET_MS;
    await access('grant-a', []);
    expect(observed.mintCalls).toHaveLength(4);
    expect(observed.stubCalls.at(-1)?.args[1]).toBe('token-4');
  });

  it('caps the bundle timeout to the remaining signing budget after the object call reserve', async () => {
    observed.beforeFingerprint = () => {
      now = BASE + SIGNER_SIGN_DEADLINE_MS - 700;
    };

    await expect(signerAccess(makeEnv(), config)('grant-a', [])).resolves.toEqual({
      status: 'signed',
      tokens: ['token'],
    });

    expect(observed.mintCalls).toHaveLength(1);
    expect(observed.mintCalls[0]?.options).toEqual({
      nowMs: BASE,
      bundleTimeoutMs: 700 - SIGNER_MIN_OBJECT_CALL_RESERVE_MS,
    });
    expect(observed.mintCalls[0]?.options?.bundleTimeoutMs).toBeLessThan(
      SIGNER_DO_RPC_MINT_TIMEOUT_MS
    );
  });

  it('returns unavailable without minting or invoking the signer RPC when just the object call reserve remains', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    observed.beforeFingerprint = () => {
      now = BASE + SIGNER_SIGN_DEADLINE_MS - SIGNER_MIN_OBJECT_CALL_RESERVE_MS;
    };

    await expect(signerAccess(makeEnv(), config)('grant-a', [])).resolves.toEqual({
      status: 'unavailable',
    });
    expect(observed.mintCalls).toHaveLength(0);
    expect(observed.stubCalls).toHaveLength(0);
    expect(error).not.toHaveBeenCalled();
  });

  it('reserves the object deadline margin for stub scheduling and every signing RPC method', async () => {
    const env = makeEnv();
    const expectedObjectDeadline = BASE + SIGNER_SIGN_DEADLINE_MS - SIGNER_CALL_DEADLINE_MARGIN_MS;
    const claims = {} as never;
    const options = undefined;

    await signerAccess(env, config)('grant-a', claims);
    await signerWithIdTokenAccess(env, config)('grant-a', claims, claims, options);
    await idTokenSignerAccess(env, config)('grant-a', claims, options);
    await logoutTokenSignerAccess(env, config)({ sid: 'grant-a' } as never, options);

    expect(observed.stubCalls.map(call => call.method)).toEqual([
      'signMany',
      'signManyWithIdToken',
      'signIdToken',
      'signLogoutToken',
    ]);
    expect(observed.stubCalls[0]?.args.at(-1)).toBe(expectedObjectDeadline);
    expect(observed.stubCalls[1]?.args.at(-1)).toBe(expectedObjectDeadline);
    expect(observed.stubCalls[2]?.args.at(-1)).toBe(expectedObjectDeadline);
    expect(observed.stubCalls[3]?.args.at(-1)).toBe(expectedObjectDeadline);
    for (const entry of observed.stubOptions) {
      const options = (entry as { options?: Record<string, unknown> }).options;
      const schedule = Object.values(options ?? {}).find(
        (value): value is { timeoutMs: number } =>
          typeof value === 'object' &&
          value !== null &&
          typeof (value as { timeoutMs?: unknown }).timeoutMs === 'number'
      );
      expect(schedule?.timeoutMs).toBe(SIGNER_SIGN_DEADLINE_MS - SIGNER_CALL_DEADLINE_MARGIN_MS);
    }
  });

  it('returns unavailable without invoking the stub when the object deadline has elapsed', async () => {
    const env = makeEnv();
    const access = signerAccess(env, config);
    await access('grant-a', []);
    expect(observed.stubCalls).toHaveLength(1);

    observed.beforeFingerprint = () => {
      now = BASE + SIGNER_SIGN_DEADLINE_MS - 50;
    };
    await expect(access('grant-a', [])).resolves.toEqual({ status: 'unavailable' });
    expect(observed.mintCalls).toHaveLength(1);
    expect(observed.stubCalls).toHaveLength(1);
  });

  it('clears cached tokens on explicit invalidation and ignores in-flight writes from before it', async () => {
    const env = makeEnv();
    const access = signerAccess(env, config);
    await access('grant-a', []);
    expect(observed.mintCalls).toHaveLength(1);

    invalidateSignerAuthCache();
    await access('grant-a', []);
    expect(observed.mintCalls).toHaveLength(2);

    const gate = Promise.withResolvers<void>();
    observed.beforeFingerprint = async () => {
      await gate.promise;
    };
    const inFlight = access('grant-a', []);
    invalidateSignerAuthCache();
    gate.resolve();
    await inFlight;
    observed.beforeFingerprint = null;

    await access('grant-a', []);
    expect(observed.mintCalls).toHaveLength(4);
  });

  it('never caches an unavailable or misconfigured mint and preserves signer refusals', async () => {
    const env = makeEnv();
    const access = signerAccess(env, config);

    observed.mintResult = { status: 'unavailable' };
    await expect(access('grant-a', [])).resolves.toEqual({ status: 'unavailable' });
    expect(observed.stubCalls).toHaveLength(0);

    observed.mintResult = { status: 'misconfigured' };
    await expect(access('grant-a', [])).resolves.toEqual({ status: 'unavailable' });
    expect(observed.stubCalls).toHaveLength(0);

    observed.mintResult = null;
    observed.stubResult = { status: 'refused', reason: 'unauthorized' };
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(access('grant-a', [])).resolves.toEqual({
      status: 'misconfigured',
      reason: 'unauthorized',
    });
    expect(error).toHaveBeenCalledWith(expect.stringContaining('"event":"uts.mint.sign_refused"'));
    expect(observed.mintCalls).toHaveLength(3);
  });
});
