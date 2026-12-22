import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GitLabCredentialBrokerRequestSchema,
  handleGitLabCredentialBrokerRequest,
} from './gitlab-credential-broker-handler.js';

const serviceMocks = vi.hoisted(() => ({
  getCredential: vi.fn(),
}));

vi.mock('./gitlab-credential-service.js', () => ({
  GitLabCredentialService: class GitLabCredentialService {
    getCredential = serviceMocks.getCredential;
    hasProjectCredentialCandidates = vi.fn();
  },
}));
vi.mock('./gitlab-credential-crypto.js', () => ({
  GitLabCredentialCrypto: class GitLabCredentialCrypto {},
}));
vi.mock('./gitlab-credential-store.js', () => ({
  DrizzleGitLabCredentialStore: class DrizzleGitLabCredentialStore {},
}));
vi.mock('./gitlab-oauth-credential-refresher.js', () => ({
  GitLabOAuthCredentialRefresher: class GitLabOAuthCredentialRefresher {},
}));

describe('GitLabCredentialBrokerRequestSchema', () => {
  it.each([
    { credential: 'integration', integrationId: '2d397344-f0e9-4f5d-a822-e005209d1c88' },
    {
      credential: 'project-exact',
      integrationId: '2d397344-f0e9-4f5d-a822-e005209d1c88',
      projectId: '42',
    },
  ])('accepts the strict $credential selector', selector => {
    expect(GitLabCredentialBrokerRequestSchema.safeParse(selector).success).toBe(true);
  });

  it('rejects actor claims and fallback-shaped fields from request JSON', () => {
    expect(
      GitLabCredentialBrokerRequestSchema.safeParse({
        credential: 'integration',
        integrationId: '2d397344-f0e9-4f5d-a822-e005209d1c88',
        userId: 'attacker',
        projectId: '42',
      }).success
    ).toBe(false);
  });
});

describe('handleGitLabCredentialBrokerRequest', () => {
  const env = {} as CloudflareEnv;
  const actor = { userId: 'user-1' };
  const integrationId = '2d397344-f0e9-4f5d-a822-e005209d1c88';
  const integrationSelector = { credential: 'integration' as const, integrationId };
  const projectSelector = {
    credential: 'project-exact' as const,
    integrationId,
    projectId: '42',
  };

  beforeEach(() => {
    serviceMocks.getCredential.mockReset().mockResolvedValue({ status: 'not_connected' });
  });

  it('forces the unenrolled fallback on a project-exact request without a workflow grant', async () => {
    await handleGitLabCredentialBrokerRequest(env, actor, projectSelector, undefined, undefined, {
      unenrolledFallback: false,
    });

    expect(serviceMocks.getCredential).toHaveBeenCalledWith(actor, projectSelector, undefined, {
      unenrolledFallback: true,
    });
  });

  it('keeps the workflow grant and leaves the fallback off for a UTS project-exact request', async () => {
    await handleGitLabCredentialBrokerRequest(env, actor, projectSelector, undefined, 'grant-1');

    expect(serviceMocks.getCredential).toHaveBeenCalledWith(actor, projectSelector, 'grant-1', {
      unenrolledFallback: false,
    });
  });

  it('leaves the fallback off for a project-exact enrollment request', async () => {
    await handleGitLabCredentialBrokerRequest(env, actor, projectSelector, undefined, undefined, {
      enrollment: true,
    });

    expect(serviceMocks.getCredential).toHaveBeenCalledWith(actor, projectSelector, undefined, {
      unenrolledFallback: false,
    });
  });

  it('does not force the fallback on an integration credential request', async () => {
    await handleGitLabCredentialBrokerRequest(
      env,
      actor,
      integrationSelector,
      undefined,
      undefined
    );

    expect(serviceMocks.getCredential).toHaveBeenCalledWith(actor, integrationSelector, undefined, {
      unenrolledFallback: false,
    });
  });
});
