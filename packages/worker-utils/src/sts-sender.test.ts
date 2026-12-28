import {
  brokerProofFromEnv,
  verifyBrokerCallerProof,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { honoExecutionCtx, readStsToken, senderAuth } from './sts-sender.js';

const TARGET = { audience: 'web', scope: 'web:glanceable-snapshot.read' } as const;
const MINTED = 'minted.sender.token';
const BROKER_KEY = 'uts-broker-key-that-is-long-enough-01234567890';
const PROOF = {
  brokerProof: brokerProofFromEnv({ STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY }, 'uts', 'production'),
};

function binding(answer: (request: MintRequest) => MintResult) {
  return { mintTokens: vi.fn(async (request: MintRequest) => answer(request)) };
}

function issue(request: MintRequest): MintResult {
  return {
    status: 'ok',
    tokens: request.tokens.map(({ audience, scope }) => ({
      status: 'issued' as const,
      audience,
      scope,
      token: MINTED,
      jti: 'jti-sender',
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    })),
  };
}

describe('senderAuth', () => {
  it.each([
    [undefined, 'legacy'],
    ['', 'legacy'],
    ['legacy', 'legacy'],
    ['sts', 'sts'],
  ] as const)('reads %j as %s', (value, mode) => {
    expect(senderAuth(value)).toBe(mode);
  });

  it.each(['STS', 'Legacy', 'secrets-store', 'both', ' sts'])('refuses %j', value => {
    expect(senderAuth(value)).toBeNull();
  });
});

describe('readStsToken', () => {
  it('mints once and serves the held token after that', async () => {
    const sts = binding(issue);

    expect(await readStsToken(sts, TARGET, undefined, PROOF)).toEqual({
      kind: 'token',
      token: MINTED,
    });
    expect(await readStsToken(sts, TARGET, undefined, PROOF)).toEqual({
      kind: 'token',
      token: MINTED,
    });
    expect(sts.mintTokens).toHaveBeenCalledTimes(1);
    expect(sts.mintTokens).toHaveBeenCalledWith({ tokens: [TARGET] }, expect.any(String));
  });

  it('attaches a verifying broker caller proof', async () => {
    let presented: string | undefined;
    const sts = {
      mintTokens: vi.fn(async (request: MintRequest, proof?: string) => {
        presented = proof;
        return issue(request);
      }),
    };

    expect(await readStsToken(sts, TARGET, undefined, PROOF)).toEqual({
      kind: 'token',
      token: MINTED,
    });
    expect(presented).toBeDefined();
    await expect(
      verifyBrokerCallerProof(BROKER_KEY, 'mintTokens', 'production', 'uts', presented)
    ).resolves.toBe(true);
  });

  it('hands a renewal to the invocation it is given', async () => {
    const minted = Promise.withResolvers<MintResult>();
    const sts = { mintTokens: vi.fn(() => minted.promise) };
    const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();

    const read = readStsToken(sts, TARGET, { waitUntil }, PROOF);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    const [handed] = waitUntil.mock.calls[0]!;
    let handedSettled = false;
    const settled = handed.then(() => {
      handedSettled = true;
    });

    await Promise.resolve();
    expect(handedSettled).toBe(false);

    minted.resolve(issue({ tokens: [TARGET] }));
    expect(await read).toEqual({ kind: 'token', token: MINTED });
    await settled;
    expect(handedSettled).toBe(true);
  });

  it('forwards read options to the token client, an aborted signal included', async () => {
    const sts = binding(issue);

    expect(
      await readStsToken(sts, TARGET, undefined, { ...PROOF, signal: AbortSignal.abort() })
    ).toMatchObject({ kind: 'unavailable', reason: 'token_unavailable' });
    expect(sts.mintTokens).not.toHaveBeenCalled();
  });

  it('keeps one token client per binding', async () => {
    const first = binding(issue);
    const second = binding(issue);

    expect(await readStsToken(first, TARGET, undefined, PROOF)).toEqual({
      kind: 'token',
      token: MINTED,
    });
    expect(await readStsToken(second, TARGET, undefined, PROOF)).toEqual({
      kind: 'token',
      token: MINTED,
    });

    expect(first.mintTokens).toHaveBeenCalledTimes(1);
    expect(second.mintTokens).toHaveBeenCalledTimes(1);
  });

  it('reports a missing binding, a denial and an unanswered mint without a token', async () => {
    expect(await readStsToken(undefined, TARGET, undefined, PROOF)).toEqual({
      kind: 'unavailable',
      reason: 'sts_binding_missing',
    });
    const denied = binding(request => ({
      status: 'ok',
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'denied' as const,
        audience,
        scope,
        reason: 'unknown_scope' as const,
      })),
    }));
    expect(await readStsToken(denied, TARGET, undefined, PROOF)).toEqual({
      kind: 'unavailable',
      reason: 'token_denied',
      deniedReason: 'unknown_scope',
    });
    expect(
      await readStsToken(
        binding(() => ({ status: 'unavailable', retryAfterSeconds: 5 })),
        TARGET,
        undefined,
        PROOF
      )
    ).toMatchObject({
      kind: 'unavailable',
      reason: 'token_unavailable',
      retryAfterSeconds: expect.any(Number),
    });
  });
});

describe('honoExecutionCtx', () => {
  it('reads the invocation context', () => {
    const ctx = { waitUntil: vi.fn() };
    expect(honoExecutionCtx({ executionCtx: ctx })).toBe(ctx);
  });

  it('reads a context Hono refuses outside a request as undefined', () => {
    const c = {
      get executionCtx(): { waitUntil(promise: Promise<unknown>): void } {
        throw new Error('This context has no ExecutionContext');
      },
    };

    expect(honoExecutionCtx(c)).toBeUndefined();
  });
});
