import { STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ, type MintRequest } from '@kilocode/sts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { gitTokenServiceWithAuth } from './git-token-rpc-auth';

const KEY = 'synthetic-sts-worker-test-broker-key';
const READ_TOKEN = 'minted-git-token-read';

function issuingSts() {
  return {
    mintTokens: vi.fn(async (request: MintRequest) => ({
      status: 'ok' as const,
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'issued' as const,
        audience,
        scope,
        token: READ_TOKEN,
        jti: 'jti-git-token-read',
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })),
    })),
  };
}

function tokenService() {
  return {
    getToken: vi.fn(async () => 'installation-token'),
    getRepositoryToken: vi.fn(async () => 'repository-token'),
  };
}

describe('gitTokenServiceWithAuth', () => {
  it('fills the getToken defaults and sends the tokens.read token in the trailing slot', async () => {
    const service = tokenService();
    const STS = issuingSts();
    const tokens = gitTokenServiceWithAuth({
      GIT_TOKEN_SERVICE: service,
      STS,
      STS_BROKER_CALLER_HMAC_KEY: KEY,
    });

    await expect(tokens.getToken('installation-1', 'lite', 'integration-1')).resolves.toBe(
      'installation-token'
    );
    await tokens.getToken('installation-1', 'lite', 'integration-1', true);

    expect(service.getToken.mock.calls).toEqual([
      ['installation-1', 'lite', 'integration-1', false, READ_TOKEN],
      ['installation-1', 'lite', 'integration-1', true, READ_TOKEN],
    ]);
    expect(STS.mintTokens).toHaveBeenCalledWith(
      { tokens: [STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ] },
      expect.any(String)
    );
  });

  it('sends the tokens.read token after the repository ID', async () => {
    const service = tokenService();
    const tokens = gitTokenServiceWithAuth({
      GIT_TOKEN_SERVICE: service,
      STS: issuingSts(),
      STS_BROKER_CALLER_HMAC_KEY: KEY,
    });

    await expect(
      tokens.getRepositoryToken('installation-1', 'standard', 'integration-1', 4242)
    ).resolves.toBe('repository-token');

    expect(service.getRepositoryToken).toHaveBeenCalledExactlyOnceWith(
      'installation-1',
      'standard',
      'integration-1',
      4242,
      READ_TOKEN
    );
  });

  it('keeps the exact pre-STS arguments when the deployment cannot mint', async () => {
    const service = tokenService();
    const STS = issuingSts();
    const tokens = gitTokenServiceWithAuth({ GIT_TOKEN_SERVICE: service, STS });

    await tokens.getToken('installation-1', 'standard', 'integration-1');
    await tokens.getToken('installation-1', 'standard', 'integration-1', true);
    await tokens.getRepositoryToken('installation-1', 'standard', 'integration-1', 4242);

    expect(service.getToken.mock.calls).toEqual([
      ['installation-1', 'standard', 'integration-1'],
      ['installation-1', 'standard', 'integration-1', true],
    ]);
    expect(service.getRepositoryToken).toHaveBeenCalledExactlyOnceWith(
      'installation-1',
      'standard',
      'integration-1',
      4242
    );
    expect(STS.mintTokens).not.toHaveBeenCalled();
  });
});
