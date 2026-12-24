import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getCredential } = vi.hoisted(() => ({ getCredential: vi.fn() }));

vi.mock('./gitlab-credential-crypto.js', () => ({
  GitLabCredentialCrypto: class GitLabCredentialCrypto {},
}));
vi.mock('./gitlab-credential-store.js', () => ({
  DrizzleGitLabCredentialStore: class DrizzleGitLabCredentialStore {},
}));
vi.mock('./gitlab-oauth-credential-refresher.js', () => ({
  GitLabOAuthCredentialRefresher: class GitLabOAuthCredentialRefresher {},
}));
vi.mock('./gitlab-credential-service.js', () => ({
  GitLabCredentialService: class GitLabCredentialService {
    getCredential = getCredential;
    hasProjectCredentialCandidates = vi.fn();
  },
}));

import { handleGitLabCredentialBrokerRequest } from './gitlab-credential-broker-handler.js';

const integrationId = '00000000-0000-4000-8000-000000000001';
const selector = {
  credential: 'project-exact' as const,
  integrationId,
  projectId: '42',
};
const actor = { userId: 'user-1' };

describe('handleGitLabCredentialBrokerRequest', () => {
  beforeEach(() => {
    getCredential.mockReset();
    getCredential.mockResolvedValue({
      status: 'available',
      token: 'fixture-credential-value',
      instanceUrl: 'https://gitlab.example.com',
      integrationId,
      glabIsOAuth2: false,
      credentialId: '00000000-0000-4000-8000-000000000002',
      credentialVersion: 1,
      source: { type: 'project', projectId: '42' },
    });
  });

  it('labels a non-fallback, non-workflow project read as an enrollment read', async () => {
    await handleGitLabCredentialBrokerRequest({} as never, actor, selector);
    expect(getCredential).toHaveBeenCalledWith(actor, selector, undefined, {
      unenrolledFallback: false,
      enrollment: true,
    });
  });

  it('does not label a fallback read as an enrollment read', async () => {
    await handleGitLabCredentialBrokerRequest({} as never, actor, selector, undefined, undefined, {
      unenrolledFallback: true,
    });
    expect(getCredential).toHaveBeenCalledWith(actor, selector, undefined, {
      unenrolledFallback: true,
      enrollment: false,
    });
  });

  it('does not label a workflow grant read as an enrollment read', async () => {
    const grantId = '00000000-0000-4000-8000-000000000003';
    await handleGitLabCredentialBrokerRequest({} as never, actor, selector, undefined, grantId);
    expect(getCredential).toHaveBeenCalledWith(actor, selector, grantId, {
      unenrolledFallback: false,
      enrollment: false,
    });
  });
});
