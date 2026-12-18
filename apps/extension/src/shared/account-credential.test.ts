/* eslint-disable vitest/prefer-import-in-mock -- the mocks stand in for the two token minters */
import { describe, expect, it, vi } from 'vitest';
import { utsOrgAccessToken } from './uts-org-session';
import { utsAccessToken } from './uts-session';
import {
  ORGANIZATION_STREAM_TICKET_PATH,
  cloudAgentScopeFor,
  trpcScopeFor,
  utsCredential,
} from './account-credential';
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

  const organizationCredential = () =>
    utsCredential(
      UTS_TARGETS.production,
      { grantId: 'grant-1', subject: 'subject-1' },
      undefined,
      {
        account: { grantId: 'org-grant-1', subject: 'subject-1' },
        organizationId: '9a1f4c3e-6d82-4b57-8e90-2c3d4e5f6a7b',
      }
    );

  it.each([
    'organizations.cloudAgentNext.getSession',
    'activeSessions.list',
    'cliSessionsV2.list',
    'cliSessionsV2.search',
    'cliSessionsV2.recentRepositories',
    'cliSessionsV2.get',
    'cliSessionsV2.getWithRuntimeState',
    'cliSessionsV2.getSessionMessages',
    'cliSessionsV2.getSessionMessagesPage',
    'cliSessionsV2.rename',
    'cliSessionsV2.share',
    'cliSessionsV2.unshare',
    ORGANIZATION_STREAM_TICKET_PATH,
  ])('sends the organization grant for the organization-bound %s', async path => {
    await expect(organizationCredential().tokenFor(trpcScopeFor(path), path)).resolves.toBe(
      'org-token'
    );
    expect(['kilo-api:cloud-agent.sessions.read', 'kilo-api:cloud-agent.sessions.write']).toContain(
      trpcScopeFor(path)
    );
  });

  it.each([
    undefined,
    'activeSessions.createWebTicket',
    'activeSessions.listInstances',
    'cliSessionsV2.delete',
    'cliSessionsV2.getSharedSession',
    'cloudAgentNext.getSession',
    'modelPreferences.get',
    'modelPreferences.setFavorites',
  ])('keeps the personal grant for the personal-only %s', async path => {
    await expect(
      organizationCredential().tokenFor('kilo-api:cloud-agent.sessions.read', path)
    ).resolves.toBe('personal-token');
  });

  it('keeps the personal grant for organization-bound paths without a selected organization', async () => {
    const credential = utsCredential(UTS_TARGETS.production, {
      grantId: 'grant-1',
      subject: 'subject-1',
    });
    for (const path of ['activeSessions.list', 'cliSessionsV2.list', ORGANIZATION_STREAM_TICKET_PATH]) {
      // eslint-disable-next-line no-await-in-loop -- each assertion names its own path
      await expect(credential.tokenFor(trpcScopeFor(path), path)).resolves.toBe('personal-token');
    }
  });

  it('reads the organization-bound transcript page with the read scope', () => {
    expect(trpcScopeFor('cliSessionsV2.getSessionMessagesPage')).toBe(
      'kilo-api:cloud-agent.sessions.read'
    );
  });
});
