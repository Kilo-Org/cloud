import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env, UtsConfig } from '../../src/env';
import { idTokenSignerAccess, SIGNER_SIGN_DEADLINE_MS, signerAccess } from '../../src/token/mint';

const state = vi.hoisted(() => ({
  now: 1_000_000,
  authDelayMs: 0,
  retries: [] as unknown[],
  signMany: vi.fn(async () => ({
    status: 'signed' as const,
    kid: 'kid',
    tokens: ['signed-token'],
  })),
  signIdToken: vi.fn(async () => ({
    status: 'signed' as const,
    kid: 'kid',
    token: 'signed-id-token',
  })),
}));

vi.mock('../../src/dos/rpc-auth', () => ({
  UTS_SIGNER_DO_CLASS: 'UtsSignerDO',
  doRpcAuthParam: () => 'auth-param',
  mintDoRpcAuth: async () => {
    state.now += state.authDelayMs;
    return { status: 'token', token: 'auth-token' };
  },
  signerRpcIdentity: () => 'signer-identity',
}));

vi.mock('../../src/dos/stubs', () => ({
  getSignerStub: (
    _env: unknown,
    _config: unknown,
    _signer: number,
    options?: { retry?: unknown }
  ) => {
    state.retries.push(options?.retry);
    return { signMany: state.signMany, signIdToken: state.signIdToken };
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  state.now = 1_000_000;
  state.authDelayMs = 0;
  state.retries.length = 0;
  state.signMany.mockClear();
  state.signIdToken.mockClear();
});

describe('signer object deadlines', () => {
  it('starts the signMany deadline after minting the RPC auth token', async () => {
    vi.spyOn(Date, 'now').mockImplementation(() => state.now);
    state.authDelayMs = 400;

    const outcome = await signerAccess({} as Env, {} as UtsConfig)('grant-1', []);

    expect(outcome).toEqual({ status: 'signed', tokens: ['signed-token'] });
    expect(state.retries).toEqual([{ timeoutMs: SIGNER_SIGN_DEADLINE_MS }]);
  });

  it('starts the relying-party token deadline after minting the RPC auth token', async () => {
    vi.spyOn(Date, 'now').mockImplementation(() => state.now);
    state.authDelayMs = 400;

    const outcome = await idTokenSignerAccess({} as Env, {} as UtsConfig)('grant-1', {} as never);

    expect(outcome).toEqual({ status: 'signed', token: 'signed-id-token' });
    expect(state.retries).toEqual([{ timeoutMs: SIGNER_SIGN_DEADLINE_MS }]);
  });
});
