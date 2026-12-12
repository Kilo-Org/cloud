/* eslint-disable vitest/prefer-import-in-mock -- the mocks stand in for the two token minters */
import { describe, expect, it, vi } from 'vitest';
import { utsOrgAccessToken } from './uts-org-session';
import { utsAccessToken } from './uts-session';
import { cloudAgentScopeFor, trpcScopeFor, utsCredential } from './account-credential';
import { UTS_TARGETS } from './uts-target';

vi.mock('./uts-org-session', () => ({
  utsOrgAccessToken: vi.fn(() => Promise.resolve('org-token')),
}));
vi.mock('./uts-session', () => ({
  utsAccessToken: vi.fn(() => Promise.resolve('personal-token')),
}));

describe('account credential', () => {
  it('takes its product origin and cache identity from the confirmed grant', () => {
    const credential = utsCredential(UTS_TARGETS.production, {
      grantId: 'grant-1',
      subject: 'subject-1',
    });

    expect(credential.apiBaseUrl).toBe(UTS_TARGETS.production.resource);
    expect(credential.identity).toBe('uts:grant-1');
  });

  it('reads the repository picker with the read scope in both variants', () => {
    for (const path of [
      'cloudAgentNext.listGitHubRepositories',
      'organizations.cloudAgentNext.listGitHubRepositories',
    ]) {
      expect(trpcScopeFor(path)).toBe('kilo-api:cloud-agent.sessions.read');
    }
    expect(cloudAgentScopeFor('cloudAgentNext.prepareSession')).toBe(
      'kilo-api:cloud-agent.sessions.write'
    );
  });

  it('routes preferences to their own scopes', () => {
    expect(trpcScopeFor('modelPreferences.get')).toBe('kilo-api:model-preferences.read');
    expect(trpcScopeFor('modelPreferences.addFavorite')).toBe('kilo-api:model-preferences.write');
  });

  it('mints the organization grant only for an organization procedure', async () => {
    const credential = utsCredential(
      UTS_TARGETS.production,
      { grantId: 'grant-1', subject: 'subject-1' },
      undefined,
      {
        account: { grantId: 'org-grant-1', subject: 'subject-1' },
        organizationId: '9a1f4c3e-6d82-4b57-8e90-2c3d4e5f6a7b',
      }
    );

    await expect(
      credential.tokenFor(
        'kilo-api:cloud-agent.sessions.read',
        'organizations.cloudAgentNext.listGitHubRepositories'
      )
    ).resolves.toBe('org-token');
    await expect(
      credential.tokenFor(
        'kilo-api:cloud-agent.sessions.read',
        'cloudAgentNext.listGitHubRepositories'
      )
    ).resolves.toBe('personal-token');

    expect(utsOrgAccessToken).toHaveBeenCalledWith(
      UTS_TARGETS.production,
      'subject-1',
      '9a1f4c3e-6d82-4b57-8e90-2c3d4e5f6a7b',
      'kilo-api:cloud-agent.sessions.read',
      { grantId: 'org-grant-1', subject: 'subject-1' },
      expect.any(AbortSignal)
    );
    expect(utsAccessToken).toHaveBeenCalledWith(
      UTS_TARGETS.production,
      'kilo-api:cloud-agent.sessions.read',
      expect.objectContaining({ account: { grantId: 'grant-1', subject: 'subject-1' } })
    );
  });
});
