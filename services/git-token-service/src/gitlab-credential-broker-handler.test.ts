import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resolveCredential: vi.fn(),
}));

vi.mock('./gitlab-credential-broker.js', () => ({
  GitLabCredentialBroker: class GitLabCredentialBroker {
    resolveCredential = mocks.resolveCredential;
  },
}));

import {
  GitLabCredentialBrokerRequestSchema,
  handleGitLabCredentialBrokerRequest,
} from './gitlab-credential-broker-handler.js';

describe('GitLabCredentialBrokerRequestSchema', () => {
  it.each([
    { credential: 'integration', integrationId: '00000000-0000-4000-8000-000000000001' },
    {
      credential: 'project-exact',
      integrationId: '00000000-0000-4000-8000-000000000001',
      projectId: '42',
    },
  ])('accepts the strict $credential selector', selector => {
    expect(GitLabCredentialBrokerRequestSchema.safeParse(selector).success).toBe(true);
  });

  it('rejects actor claims and fallback-shaped fields from request JSON', () => {
    expect(
      GitLabCredentialBrokerRequestSchema.safeParse({
        credential: 'integration',
        integrationId: '00000000-0000-4000-8000-000000000001',
        userId: 'attacker',
        projectId: '42',
      }).success
    ).toBe(false);
  });
});

describe('handleGitLabCredentialBrokerRequest', () => {
  it('forwards read options and negotiates credential identity', async () => {
    const selector = {
      credential: 'project-exact' as const,
      integrationId: '00000000-0000-4000-8000-000000000001',
      projectId: '42',
    };
    mocks.resolveCredential.mockResolvedValueOnce({
      status: 'available',
      token: 'glpat-fixture',
      instanceUrl: 'https://gitlab.example.test',
      glabIsOAuth2: false,
      integrationId: selector.integrationId,
      credentialId: '00000000-0000-4000-8000-000000000002',
      credentialVersion: 1,
      source: { type: 'project', projectId: selector.projectId },
    });

    await expect(
      handleGitLabCredentialBrokerRequest(
        {} as CloudflareEnv,
        { userId: 'user-1' },
        selector,
        undefined,
        undefined,
        { includeIdentity: true, unenrolledFallback: false, enrollment: true }
      )
    ).resolves.toEqual({
      status: 'available',
      token: 'glpat-fixture',
      instanceUrl: 'https://gitlab.example.test',
      glabIsOAuth2: false,
      credentialId: '00000000-0000-4000-8000-000000000002',
      credentialVersion: 1,
    });
    expect(mocks.resolveCredential).toHaveBeenCalledWith(
      { userId: 'user-1' },
      selector,
      undefined,
      { unenrolledFallback: false, enrollment: true }
    );
  });
});
