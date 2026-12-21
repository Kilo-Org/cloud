import { env } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { issueCloudAgentGitHubSessionCapability } from '../../src/services/git-token-service-client.js';
import type { Env, GitTokenService } from '../../src/types.js';
import type { V1Auth } from '../../src/v1/auth.js';
import { gitCredential } from '../../src/v1/workspaces.js';

const RPC_STUB_BINDING = 'GIT_TOKEN_SERVICE_RPC_TEST';

function rpcStub(): GitTokenService {
  return (env as unknown as Record<string, GitTokenService>)[RPC_STUB_BINDING];
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('git-token-service RPC failure diagnostics', () => {
  it('emits a structured error record for a typed GitHub denial after RPC serialization', async () => {
    const consoleLog = vi.spyOn(console, 'log');

    const result = await issueCloudAgentGitHubSessionCapability(
      { GIT_TOKEN_SERVICE: rpcStub() },
      {
        githubRepo: 'acme/repo',
        userId: 'user-1',
        outboundContainerId: 'container-1',
        allowUserAuthorization: false,
      }
    );

    expect(result).toEqual({
      success: false,
      error: { reason: 'rpc_error', message: 'GitHub credential service is unavailable' },
    });
    const records = consoleLog.mock.calls
      .map(([record]) => record)
      .filter(record => record?.diagnosticEvent === 'git_token_service_rpc_failed');
    expect(records).toEqual([
      expect.objectContaining({
        level: 'error',
        message: 'Failed to call git-token-service issueGitHubSessionCapability',
        diagnosticEvent: 'git_token_service_rpc_failed',
        operation: 'issueGitHubSessionCapability',
        errorName: 'GitHubTokenGenerationError',
        errorCode: 403,
      }),
    ]);
  });
});

describe('v1 repository authorization over a real binding', () => {
  const auth = { principal: { userId: 'user-1', orgId: null } } as V1Auth;
  const authorize = (fullName: string) =>
    gitCredential({ GIT_TOKEN_SERVICE: rpcStub() } as unknown as Env, auth, {
      platform: 'github',
      fullName,
    });

  it('refuses a repository the exact owner cannot access', async () => {
    await expect(authorize('o/r')).rejects.toMatchObject({
      status: 403,
      code: 'repository_not_authorized',
    });
  });

  it('answers a retryable failure when more than one installation is eligible', async () => {
    await expect(authorize('o/ambiguous')).rejects.toMatchObject({
      status: 503,
      code: 'git_credential_unavailable',
      options: { retryable: true },
    });
  });
});
