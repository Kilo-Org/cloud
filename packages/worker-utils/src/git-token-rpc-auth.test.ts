import {
  brokerProofFromEnv,
  GIT_TOKEN_RPC_METHODS,
  GIT_TOKEN_RPC_SCOPES,
  STS_GIT_TOKEN_SERVICE_RPC_CLOUD_AGENT,
  STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ,
  type GitTokenRpcMethod,
  type MintRequest,
} from '@kilocode/sts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { gitTokenReadAuth, gitTokenRpcAuth } from './git-token-rpc-auth.js';

const BROKER_KEY = 'synthetic-worker-utils-test-broker-key';
const MINTED = 'minted.git.token';

function issuingSts() {
  return {
    mintTokens: vi.fn(async (request: MintRequest) => ({
      status: 'ok' as const,
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'issued' as const,
        audience,
        scope,
        token: MINTED,
        jti: 'jti-git-token',
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })),
    })),
  };
}

function brokerProof(env: { STS_BROKER_CALLER_HMAC_KEY?: string }) {
  return () => brokerProofFromEnv(env, 'worker-utils', 'production');
}

describe('gitTokenRpcAuth', () => {
  it('mints the tokens.read scope', async () => {
    const STS = issuingSts();
    const env = { STS, STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY };

    await expect(gitTokenRpcAuth(env, 'tokens.read', undefined, brokerProof(env))).resolves.toBe(
      MINTED
    );
    expect(STS.mintTokens).toHaveBeenCalledExactlyOnceWith(
      { tokens: [STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ] },
      expect.any(String)
    );
  });

  it('mints the cloud-agent scope', async () => {
    const STS = issuingSts();
    const env = { STS, STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY };

    await expect(gitTokenRpcAuth(env, 'cloud-agent', undefined, brokerProof(env))).resolves.toBe(
      MINTED
    );
    expect(STS.mintTokens).toHaveBeenCalledExactlyOnceWith(
      { tokens: [STS_GIT_TOKEN_SERVICE_RPC_CLOUD_AGENT] },
      expect.any(String)
    );
  });

  it('returns undefined without minting when STS cannot mint', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const STS = { mintTokens: 'not-a-function' };
      const proof = vi.fn(() =>
        brokerProofFromEnv({ STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY }, 'worker-utils', 'production')
      );

      await expect(
        gitTokenRpcAuth(
          { STS, STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY },
          'tokens.read',
          undefined,
          proof
        )
      ).resolves.toBeUndefined();
      expect(proof).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it.each([undefined, ''])(
    'returns undefined without minting when the broker key is %j',
    async STS_BROKER_CALLER_HMAC_KEY => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const STS = issuingSts();
        const env = { STS, STS_BROKER_CALLER_HMAC_KEY };
        const proof = vi.fn(() =>
          brokerProofFromEnv(
            { STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY },
            'worker-utils',
            'production'
          )
        );

        await expect(
          gitTokenRpcAuth(env, 'tokens.read', undefined, proof)
        ).resolves.toBeUndefined();
        expect(proof).not.toHaveBeenCalled();
        expect(STS.mintTokens).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    }
  );

  it('returns undefined when broker proof construction throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const STS = issuingSts();
      const env = { STS, STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY };

      await expect(
        gitTokenRpcAuth(env, 'tokens.read', undefined, () => {
          throw new TypeError('malformed broker key');
        })
      ).resolves.toBeUndefined();
      expect(STS.mintTokens).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledOnce();
      const payload = String(warn.mock.calls[0]?.[0]);
      expect(JSON.parse(payload)).toEqual({
        event: 'git_token_rpc_auth_unavailable',
        route: 'tokens.read',
        audience: STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ.audience,
        scope: STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ.scope,
        reason: 'broker_proof_failed',
        error_name: 'TypeError',
      });
      expect(payload).not.toContain('malformed broker key');
      expect(payload).not.toContain(BROKER_KEY);
    } finally {
      warn.mockRestore();
    }
  });

  it('returns undefined when STS denies the scope', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const STS = {
        mintTokens: vi.fn(async (request: MintRequest) => ({
          status: 'ok' as const,
          tokens: request.tokens.map(({ audience, scope }) => ({
            status: 'denied' as const,
            audience,
            scope,
            reason: 'scope_not_allowed' as const,
          })),
        })),
      };
      const env = { STS, STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY };

      await expect(
        gitTokenRpcAuth(env, 'cloud-agent', undefined, brokerProof(env))
      ).resolves.toBeUndefined();
      expect(STS.mintTokens).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledOnce();
      const payload = String(warn.mock.calls[0]?.[0]);
      expect(JSON.parse(payload)).toEqual({
        event: 'git_token_rpc_auth_unavailable',
        route: 'cloud-agent',
        audience: STS_GIT_TOKEN_SERVICE_RPC_CLOUD_AGENT.audience,
        scope: STS_GIT_TOKEN_SERVICE_RPC_CLOUD_AGENT.scope,
        reason: 'token_denied',
        denied_reason: 'scope_not_allowed',
      });
      expect(payload).not.toContain(BROKER_KEY);
    } finally {
      warn.mockRestore();
    }
  });

  it('returns undefined when the mint transport fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const STS = { mintTokens: vi.fn(async () => Promise.reject(new Error('transport failed'))) };
      const env = { STS, STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY };

      await expect(
        gitTokenRpcAuth(env, 'tokens.read', undefined, brokerProof(env))
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledOnce();
      const payload = String(warn.mock.calls[0]?.[0]);
      const parsed = JSON.parse(payload);
      expect(parsed).toEqual({
        event: 'git_token_rpc_auth_unavailable',
        route: 'tokens.read',
        audience: STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ.audience,
        scope: STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ.scope,
        reason: 'token_unavailable',
        retry_after_seconds: expect.any(Number),
      });
      expect(parsed.retry_after_seconds).toBeGreaterThanOrEqual(0);
      expect(payload).not.toContain('transport failed');
    } finally {
      warn.mockRestore();
    }
  });

  it('resolves every RPC method name to its canonical route scope', async () => {
    const methods = Object.keys(GIT_TOKEN_RPC_METHODS) as GitTokenRpcMethod[];
    expect(methods).toHaveLength(17);
    for (const method of methods) {
      const STS = issuingSts();
      const env = { STS, STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY };
      const expected = GIT_TOKEN_RPC_SCOPES[GIT_TOKEN_RPC_METHODS[method].route];

      await expect(gitTokenRpcAuth(env, method, undefined, brokerProof(env))).resolves.toBe(MINTED);
      expect(STS.mintTokens).toHaveBeenCalledExactlyOnceWith(
        { tokens: [expected] },
        expect.any(String)
      );
    }
  });
});

describe('gitTokenReadAuth', () => {
  it('mints the tokens.read scope', async () => {
    const STS = issuingSts();
    const env = { STS, STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY };

    await expect(gitTokenReadAuth(env, undefined, brokerProof(env))).resolves.toBe(MINTED);
    expect(STS.mintTokens).toHaveBeenCalledExactlyOnceWith(
      { tokens: [STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ] },
      expect.any(String)
    );
  });
});
