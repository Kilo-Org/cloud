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
  });

  it.each([undefined, ''])(
    'returns undefined without minting when the broker key is %j',
    async STS_BROKER_CALLER_HMAC_KEY => {
      const STS = issuingSts();
      const env = { STS, STS_BROKER_CALLER_HMAC_KEY };
      const proof = vi.fn(() =>
        brokerProofFromEnv({ STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY }, 'worker-utils', 'production')
      );

      await expect(gitTokenRpcAuth(env, 'tokens.read', undefined, proof)).resolves.toBeUndefined();
      expect(proof).not.toHaveBeenCalled();
      expect(STS.mintTokens).not.toHaveBeenCalled();
    }
  );

  it('returns undefined when broker proof construction throws', async () => {
    const STS = issuingSts();
    const env = { STS, STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY };

    await expect(
      gitTokenRpcAuth(env, 'tokens.read', undefined, () => {
        throw new Error('malformed broker key');
      })
    ).resolves.toBeUndefined();
    expect(STS.mintTokens).not.toHaveBeenCalled();
  });

  it('returns undefined when STS denies the scope', async () => {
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
  });

  it('returns undefined when the mint transport fails', async () => {
    const STS = { mintTokens: vi.fn(async () => Promise.reject(new Error('transport failed'))) };
    const env = { STS, STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY };

    await expect(
      gitTokenRpcAuth(env, 'tokens.read', undefined, brokerProof(env))
    ).resolves.toBeUndefined();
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

  it('warns with bounded attribution when STS denies the scope', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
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

    try {
      await expect(
        gitTokenRpcAuth(env, 'cloud-agent', undefined, brokerProof(env))
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledOnce();
      const line = JSON.parse(String(warn.mock.calls[0]?.[0]));
      expect(line).toEqual({
        event: 'git_token_rpc_credential_unavailable',
        route: 'cloud-agent',
        audience: GIT_TOKEN_RPC_SCOPES['cloud-agent'].audience,
        scope: GIT_TOKEN_RPC_SCOPES['cloud-agent'].scope,
        reason: 'token_denied',
        denied_reason: 'scope_not_allowed',
      });
      expect(String(warn.mock.calls[0]?.[0])).not.toContain(BROKER_KEY);
      expect(String(warn.mock.calls[0]?.[0])).not.toContain(MINTED);
    } finally {
      warn.mockRestore();
    }
  });

  it('warns with the bounded retry hint when the mint transport fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const STS = { mintTokens: vi.fn(async () => Promise.reject(new Error('transport failed'))) };
    const env = { STS, STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY };

    try {
      await expect(
        gitTokenRpcAuth(env, 'getTokenForRepo', undefined, brokerProof(env))
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledOnce();
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({
        event: 'git_token_rpc_credential_unavailable',
        route: 'tokens.read',
        audience: GIT_TOKEN_RPC_SCOPES['tokens.read'].audience,
        scope: GIT_TOKEN_RPC_SCOPES['tokens.read'].scope,
        reason: 'token_unavailable',
        retry_after_seconds: expect.any(Number),
      });
      expect(String(warn.mock.calls[0]?.[0])).not.toContain('transport failed');
    } finally {
      warn.mockRestore();
    }
  });

  it('warns with the bounded error name when broker proof construction throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const STS = issuingSts();
    const env = { STS, STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY };

    try {
      await expect(
        gitTokenRpcAuth(env, 'tokens.read', undefined, () => {
          throw new TypeError(`malformed broker key ${BROKER_KEY}`);
        })
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledOnce();
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({
        event: 'git_token_rpc_credential_unavailable',
        route: 'tokens.read',
        audience: GIT_TOKEN_RPC_SCOPES['tokens.read'].audience,
        scope: GIT_TOKEN_RPC_SCOPES['tokens.read'].scope,
        reason: 'broker_proof_error',
        error_name: 'TypeError',
      });
      expect(String(warn.mock.calls[0]?.[0])).not.toContain(BROKER_KEY);
      expect(String(warn.mock.calls[0]?.[0])).not.toContain('malformed broker key');
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    {
      label: 'a malformed error name',
      error: Object.assign(new Error('secret failure'), { name: 'bad name secret=value' }),
      expected: 'Error',
    },
    { label: 'a non-Error throw', error: 'secret string throw', expected: 'NonError' },
  ])('warns with a bounded error name for $label', async ({ error, expected }) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const STS = issuingSts();
    const env = { STS, STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY };

    try {
      await expect(
        gitTokenRpcAuth(env, 'tokens.read', undefined, () => {
          throw error;
        })
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledOnce();
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        reason: 'broker_proof_error',
        error_name: expected,
      });
      expect(String(warn.mock.calls[0]?.[0])).not.toContain('secret');
    } finally {
      warn.mockRestore();
    }
  });

  it('is silent on a successful mint and when the deployment cannot mint', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const STS = issuingSts();
    const env = { STS, STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY };

    try {
      await expect(gitTokenRpcAuth(env, 'tokens.read', undefined, brokerProof(env))).resolves.toBe(
        MINTED
      );
      await expect(
        gitTokenRpcAuth({ STS, STS_BROKER_CALLER_HMAC_KEY: '' }, 'tokens.read', undefined, () => {
          throw new Error('should not run');
        })
      ).resolves.toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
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
