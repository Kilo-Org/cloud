import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findGitLabIntegration: vi.fn(),
  getWorkerDb: vi.fn(),
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: mocks.getWorkerDb,
}));

vi.mock('./gitlab-lookup-service.js', () => ({
  GitLabLookupService: class GitLabLookupService {
    findGitLabIntegration = mocks.findGitLabIntegration;
  },
}));

import { DrizzleGitLabCredentialStore } from './gitlab-credential-store.js';

describe('DrizzleGitLabCredentialStore.findCredential', () => {
  const integrationId = '00000000-0000-4000-8000-000000000001';
  const grant = {
    grant_id: '00000000-0000-4000-8000-000000000002',
    subject_user_id: 'user-1',
    organization_id: null,
    provider_account_id: '77',
    config_id: '00000000-0000-4000-8000-000000000003',
    config_revision: 1,
    projects: {
      '42': {
        credential_id: '00000000-0000-4000-8000-000000000004',
        credential_version: 1,
        token_digest: 'a'.repeat(64),
      },
    },
  };
  const credential = { id: '00000000-0000-4000-8000-000000000004' };

  function fakeDb(results: unknown[][]) {
    return {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => results.shift() ?? [],
          }),
        }),
      }),
    };
  }

  beforeEach(() => {
    mocks.getWorkerDb.mockReset();
    mocks.findGitLabIntegration.mockReset().mockResolvedValue({
      success: true,
      integrationId,
      integrationType: 'oauth',
      accountId: '77',
      accountLogin: 'octocat',
      metadata: {
        gitlab_instance_url: 'https://gitlab.example.com',
        uts_forge_grant: grant,
      },
    });
  });

  it('returns the stored grant binding on a non-workflow project read', async () => {
    mocks.getWorkerDb.mockReturnValue(fakeDb([[credential], [{ selected: true }]]) as never);
    const store = new DrizzleGitLabCredentialStore({
      HYPERDRIVE: { connectionString: 'unused' },
    } as never);

    const loaded = await store.findCredential({
      actor: { userId: 'user-1' },
      selector: { credential: 'project-exact', integrationId, projectId: '42' },
    });

    expect(loaded).toMatchObject({
      parent: {
        integrationId,
        forgeGrant: grant,
        hasForgeGrantKey: true,
        projectSelected: true,
      },
      credential,
    });
  });
});
