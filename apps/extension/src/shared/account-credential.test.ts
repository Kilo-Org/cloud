/* eslint-disable vitest/prefer-import-in-mock -- the mocks stand in for the two token minters */
import { extensionTrpcProcedureMeta } from '@kilocode/uts-contracts';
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
    utsCredential(UTS_TARGETS.production, { grantId: 'grant-1', subject: 'subject-1' }, undefined, {
      account: { grantId: 'org-grant-1', subject: 'subject-1' },
      organizationId: '9a1f4c3e-6d82-4b57-8e90-2c3d4e5f6a7b',
    });

  it.each([
    ['organizations.cloudAgentNext.getSession', 'kilo-api:cloud-agent.sessions.read'],
    [
      'organizations.cloudAgentNext.getSessionMessagesPage',
      'kilo-api:cloud-agent.org-session-history.hydrate',
    ],
    ['activeSessions.list', 'kilo-api:cloud-agent.sessions.read'],
    ['cliSessionsV2.list', 'kilo-api:cloud-agent.sessions.read'],
    ['cliSessionsV2.search', 'kilo-api:cloud-agent.sessions.read'],
    ['cliSessionsV2.recentRepositories', 'kilo-api:cloud-agent.sessions.read'],
    ['cliSessionsV2.get', 'kilo-api:cloud-agent.sessions.read'],
    ['cliSessionsV2.getPreviewStatus', 'kilo-api:cloud-agent.sessions.read'],
    ['cliSessionsV2.getShareIdentity', 'kilo-api:cloud-agent.sessions.read'],
    ['cliSessionsV2.getResumeTarget', 'kilo-api:cloud-agent.sessions.read'],
    ['cliSessionsV2.getSessionDiff', 'kilo-api:cloud-agent.sessions.read'],
    ['cliSessionsV2.getWithRuntimeState', 'kilo-api:cloud-agent.sessions.read'],
    ['cliSessionsV2.getSessionMessages', 'kilo-api:cloud-agent.sessions.read'],
    ['cliSessionsV2.getSessionMessagesPage', 'kilo-api:cloud-agent.sessions.read'],
    ['cliSessionsV2.rename', 'kilo-api:cloud-agent.sessions.write'],
    ['cliSessionsV2.share', 'kilo-api:cloud-agent.sessions.write'],
    ['cliSessionsV2.unshare', 'kilo-api:cloud-agent.sessions.write'],
  ] as const)(
    'sends the organization grant with exact scope for %s',
    async (path, expectedScope) => {
      expect(trpcScopeFor(path)).toBe(expectedScope);
      await expect(organizationCredential().tokenFor(expectedScope, path)).resolves.toBe(
        'org-token'
      );
    }
  );

  it('sends the organization grant with read scope for the stream ticket path', async () => {
    await expect(
      organizationCredential().tokenFor(
        'kilo-api:cloud-agent.sessions.read',
        ORGANIZATION_STREAM_TICKET_PATH
      )
    ).resolves.toBe('org-token');
  });

  it.each([
    undefined,
    'activeSessions.createWebTicket',
    'activeSessions.listInstances',
    'cliSessionsV2.delete',
    'cliSessionsV2.getSharedSession',
    'cloudAgentNext.getSession',
    'organizations.cloudAgentNext.getPendingInteractions',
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
    for (const path of [
      'activeSessions.list',
      'cliSessionsV2.list',
      ORGANIZATION_STREAM_TICKET_PATH,
    ]) {
      // eslint-disable-next-line no-await-in-loop -- each assertion names its own path
      await expect(credential.tokenFor(trpcScopeFor(path), path)).resolves.toBe('personal-token');
    }
  });

  it('reads the organization-bound transcript page with the read scope', () => {
    expect(trpcScopeFor('cliSessionsV2.getSessionMessagesPage')).toBe(
      'kilo-api:cloud-agent.sessions.read'
    );
  });

  it('classifies worktree refreshes as writes in both variants', () => {
    for (const path of [
      'cloudAgentNext.refreshWorktreeChanges',
      'organizations.cloudAgentNext.refreshWorktreeChanges',
    ]) {
      expect(trpcScopeFor(path)).toBe('kilo-api:cloud-agent.sessions.write');
    }
  });

  it('reads the previously omitted session queries with the read scope', () => {
    for (const path of [
      'cliSessionsV2.getSharedSession',
      'cloudAgentNext.getWorktreeFile',
      'cloudAgentNext.listWorkspaceArtifacts',
      'cloudAgentNext.getWorkspaceArtifactDownloadUrl',
      'cloudAgentNext.listPreviewServices',
      'cloudAgentNext.getWorkspaceSnapshotRecovery',
      'cloudAgentNext.getSandboxStatus',
      'organizations.cloudAgentNext.getSandboxSelectionOptions',
      'organizations.cloudAgentNext.getWorktreeFile',
      'organizations.cloudAgentNext.getSandboxStatus',
    ]) {
      expect(trpcScopeFor(path)).toBe('kilo-api:cloud-agent.sessions.read');
    }
  });

  it('does not classify the removed personal transcript procedure', () => {
    expect(extensionTrpcProcedureMeta('cloudAgentNext.getSessionMessages')).toBeUndefined();
    expect(trpcScopeFor('cloudAgentNext.getSessionMessages')).toBe(
      'kilo-api:cloud-agent.sessions.write'
    );
  });

  it('keeps model-preference scopes out of the Cloud Agent classifier', () => {
    for (const path of ['modelPreferences.get', 'modelPreferences.setFavorites']) {
      expect(cloudAgentScopeFor(path)).toBe('kilo-api:cloud-agent.sessions.write');
    }
  });
});
