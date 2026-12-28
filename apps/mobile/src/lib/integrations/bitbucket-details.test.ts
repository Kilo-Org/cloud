import { describe, expect, it } from 'vitest';

import {
  bitbucketAdditionalPermissions,
  bitbucketConnectionStatusKey,
  type BitbucketIntegrationStatus,
  bitbucketMethodLabelKey,
  bitbucketReadOnlyNoticeKey,
  bitbucketRecoveryGuidance,
  bitbucketRefreshFeedback,
  bitbucketWorkspaceSelectionGuidance,
  canDisconnectBitbucket,
  canRefreshBitbucketRepositories,
  canReplaceBitbucketToken,
  isBitbucketReadOnly,
} from './bitbucket-details';

function tokenStatus(overrides: Record<string, unknown> = {}): BitbucketIntegrationStatus {
  const status = {
    method: 'workspace_access_token',
    status: 'connected',
    integrationId: 'integration-1',
    integrationStatus: 'active',
    recoveryAction: null,
    workspace: { uuid: 'ws-uuid', slug: 'acme', displayName: 'Acme' },
    invalidatedAt: null,
    invalidationReason: null,
    lastValidatedAt: '2026-01-01T00:00:00.000Z',
    unexpectedScopes: [],
    repositoryCache: { status: 'uninitialized', repositories: [], syncedAt: null },
    canManage: true,
    ...overrides,
  };
  return status as BitbucketIntegrationStatus;
}

function oauthStatus(overrides: Record<string, unknown> = {}): BitbucketIntegrationStatus {
  const status = {
    method: 'oauth',
    status: 'connected',
    integrationId: 'oauth-1',
    integrationStatus: 'active',
    recoveryAction: null,
    workspace: { uuid: 'ws-uuid', slug: 'acme', displayName: 'Acme' },
    authorizingNickname: 'authorizer',
    invalidatedAt: null,
    invalidationReason: null,
    expiresAt: null,
    lastValidatedAt: null,
    repositoryCache: { status: 'uninitialized', repositories: [], syncedAt: null },
    canManage: true,
    ...overrides,
  };
  return status as BitbucketIntegrationStatus;
}

describe('bitbucket control gating', () => {
  it('allows token replacement only for a manageable workspace token connection that can be replaced', () => {
    expect(canReplaceBitbucketToken(tokenStatus())).toBe(true);
    expect(
      canReplaceBitbucketToken(
        tokenStatus({ status: 'reconnect_required', recoveryAction: 'replace_token' })
      )
    ).toBe(true);
    expect(canReplaceBitbucketToken(tokenStatus({ canManage: false }))).toBe(false);
    expect(canReplaceBitbucketToken(tokenStatus({ integrationId: null }))).toBe(false);
    expect(
      canReplaceBitbucketToken(
        tokenStatus({ status: 'reconnect_required', recoveryAction: 'disconnect_and_connect' })
      )
    ).toBe(false);
    expect(canReplaceBitbucketToken(oauthStatus())).toBe(false);
  });

  it('enables repository refresh only while connected and manageable', () => {
    expect(canRefreshBitbucketRepositories(tokenStatus())).toBe(true);
    expect(
      canRefreshBitbucketRepositories(
        tokenStatus({ status: 'reconnect_required', recoveryAction: 'replace_token' })
      )
    ).toBe(false);
    expect(canRefreshBitbucketRepositories(tokenStatus({ canManage: false }))).toBe(false);
    expect(canRefreshBitbucketRepositories(tokenStatus({ integrationId: null }))).toBe(false);
  });

  it('requires management authority and a named integration to disconnect', () => {
    expect(canDisconnectBitbucket(oauthStatus())).toBe(true);
    expect(canDisconnectBitbucket(tokenStatus({ canManage: false }))).toBe(false);
    expect(canDisconnectBitbucket(tokenStatus({ integrationId: null }))).toBe(false);
    expect(isBitbucketReadOnly(tokenStatus({ canManage: false }))).toBe(true);
    expect(isBitbucketReadOnly(tokenStatus())).toBe(false);
  });

  it('maps status and method labels to catalog keys', () => {
    expect(bitbucketMethodLabelKey('oauth')).toBe('integrations.bitbucket.methodOAuth');
    expect(bitbucketMethodLabelKey('workspace_access_token')).toBe(
      'integrations.bitbucket.methodToken'
    );
    expect(bitbucketConnectionStatusKey('connected')).toBe('common.connected');
    expect(bitbucketConnectionStatusKey('reconnect_required')).toBe(
      'integrations.bitbucket.actionRequired'
    );
  });

  it('reports only unexpected workspace token permissions', () => {
    expect(bitbucketAdditionalPermissions(tokenStatus({ unexpectedScopes: ['account'] }))).toEqual([
      'account',
    ]);
    expect(bitbucketAdditionalPermissions(oauthStatus())).toEqual([]);
  });
});

describe('bitbucket recovery and read-only guidance', () => {
  it('names the responsible role for OAuth and token recovery actions', () => {
    expect(
      bitbucketRecoveryGuidance({
        method: 'oauth',
        recoveryAction: 'disconnect_and_connect',
        invalidationReason: null,
        canManage: true,
      })
    ).toEqual({
      problemKey: 'integrations.bitbucket.recovery.oauthProblem',
      actionKey: 'integrations.bitbucket.recovery.oauthManagerAction',
    });
    expect(
      bitbucketRecoveryGuidance({
        method: 'oauth',
        recoveryAction: 'disconnect_and_connect',
        invalidationReason: null,
        canManage: false,
      }).actionKey
    ).toBe('integrations.bitbucket.recovery.oauthMemberAction');
    expect(
      bitbucketRecoveryGuidance({
        method: 'workspace_access_token',
        recoveryAction: 'replace_token',
        invalidationReason: 'expired',
        canManage: true,
      })
    ).toEqual({
      problemKey: 'integrations.bitbucket.recovery.tokenExpiredProblem',
      actionKey: 'integrations.bitbucket.recovery.tokenManagerReplaceAction',
    });
    expect(
      bitbucketRecoveryGuidance({
        method: 'workspace_access_token',
        recoveryAction: 'replace_token',
        invalidationReason: 'provider_rejected',
        canManage: false,
      })
    ).toEqual({
      problemKey: 'integrations.bitbucket.recovery.tokenRejectedProblem',
      actionKey: 'integrations.bitbucket.recovery.tokenMemberReplaceAction',
    });
    expect(
      bitbucketRecoveryGuidance({
        method: 'workspace_access_token',
        recoveryAction: 'disconnect_and_connect',
        invalidationReason: 'workspace_mismatch',
        canManage: false,
      }).problemKey
    ).toBe('integrations.bitbucket.recovery.tokenWorkspaceMismatchProblem');
    expect(
      bitbucketRecoveryGuidance({
        method: 'workspace_access_token',
        recoveryAction: 'disconnect_and_connect',
        invalidationReason: 'encryption_unreadable',
        canManage: true,
      }).actionKey
    ).toBe('integrations.bitbucket.recovery.tokenManagerDisconnectConnectAction');
    expect(
      bitbucketRecoveryGuidance({
        method: 'workspace_access_token',
        recoveryAction: null,
        invalidationReason: null,
        canManage: true,
      })
    ).toEqual({
      problemKey: 'integrations.bitbucket.recovery.tokenGenericProblem',
      actionKey: null,
    });
  });

  it('selects a read-only notice matching the connection state', () => {
    expect(bitbucketReadOnlyNoticeKey(tokenStatus({ recoveryAction: null }))).toBe(
      'integrations.bitbucket.readOnlyTokenReplace'
    );
    expect(
      bitbucketReadOnlyNoticeKey(
        tokenStatus({ recoveryAction: 'disconnect_and_connect', status: 'reconnect_required' })
      )
    ).toBe('integrations.bitbucket.readOnlyTokenDisconnectAndConnect');
    expect(bitbucketReadOnlyNoticeKey(oauthStatus())).toBe('integrations.bitbucket.readOnlyOAuth');
    expect(
      bitbucketReadOnlyNoticeKey(
        oauthStatus({ status: 'workspace_selection_required', recoveryAction: null })
      )
    ).toBe('integrations.bitbucket.readOnlyOAuthWorkspaceSelection');
  });

  it('explains who must choose a workspace in each selection state', () => {
    expect(
      bitbucketWorkspaceSelectionGuidance({
        canManage: false,
        canSelectWorkspace: false,
        availableWorkspaceCount: 0,
      })
    ).toEqual({
      titleKey: 'integrations.bitbucket.workspaceSelection.requiredTitle',
      descriptionKey: 'integrations.bitbucket.workspaceSelection.requiredMemberDescription',
    });
    expect(
      bitbucketWorkspaceSelectionGuidance({
        canManage: true,
        canSelectWorkspace: false,
        availableWorkspaceCount: 1,
      }).titleKey
    ).toBe('integrations.bitbucket.workspaceSelection.waitingTitle');
    expect(
      bitbucketWorkspaceSelectionGuidance({
        canManage: true,
        canSelectWorkspace: true,
        availableWorkspaceCount: 0,
      }).titleKey
    ).toBe('integrations.bitbucket.workspaceSelection.noWorkspacesTitle');
    expect(
      bitbucketWorkspaceSelectionGuidance({
        canManage: true,
        canSelectWorkspace: true,
        availableWorkspaceCount: 2,
      }).descriptionKey
    ).toBe('integrations.bitbucket.workspaceSelection.chooseWebGuidance');
  });
});

describe('bitbucket refresh feedback', () => {
  it('maps every non-available refresh status to inline feedback', () => {
    expect(bitbucketRefreshFeedback('available')).toBeNull();
    expect(bitbucketRefreshFeedback('temporarily_unavailable')).toEqual({
      titleKey: 'integrations.bitbucket.refresh.temporarilyUnavailableTitle',
      descriptionKey: 'integrations.bitbucket.refresh.temporarilyUnavailableDescription',
      tone: 'warning',
    });
    for (const status of [
      'insufficient_permissions',
      'not_connected',
      'workspace_selection_required',
      'reconnect_required',
    ] as const) {
      expect(bitbucketRefreshFeedback(status)?.tone).toBe('warning');
    }
    expect(bitbucketRefreshFeedback('invalid_request')).toEqual({
      titleKey: 'integrations.bitbucket.refresh.invalidRequestTitle',
      descriptionKey: 'integrations.bitbucket.refresh.invalidRequestDescription',
      tone: 'error',
    });
  });
});
