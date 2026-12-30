import { type TFunction } from 'i18next';
import { describe, expect, it } from 'vitest';

import {
  bitbucketControlsDescription,
  bitbucketMethodLabelKey,
  bitbucketReadOnlyNoticeKey,
  bitbucketRecoveryGuidance,
  bitbucketRefreshFailureStatus,
  bitbucketRefreshFeedbackCopy,
  bitbucketStatusBadge,
} from './bitbucket-details';
import en from '@/i18n/locales/en.json';

/** The key plus its variables, so a case can see what interpolation it received. */
const translate = ((key: string, values?: Readonly<Record<string, unknown>>) =>
  values ? `${key} ${Object.values(values).join(' ')}` : key) as unknown as TFunction;

describe('bitbucketMethodLabelKey', () => {
  it('names OAuth and workspace access token connections', () => {
    expect(bitbucketMethodLabelKey('oauth')).toBe('integrations.bitbucketDetails.methodOAuth');
    expect(bitbucketMethodLabelKey('workspace_access_token')).toBe(
      'codeReviewer.bitbucketConnect.tokenPlaceholder'
    );
  });
});

describe('bitbucketStatusBadge', () => {
  it('shows connected in the good hue and every other state as action required', () => {
    expect(bitbucketStatusBadge('connected')).toEqual({
      labelKey: 'common.connected',
      tone: 'good',
    });
    expect(bitbucketStatusBadge('reconnect_required')).toEqual({
      labelKey: 'integrations.bitbucketDetails.statusActionRequired',
      tone: 'warn',
    });
    expect(bitbucketStatusBadge('workspace_selection_required')).toEqual({
      labelKey: 'integrations.bitbucketDetails.statusActionRequired',
      tone: 'warn',
    });
  });
});

describe('OAuth recovery guidance copy', () => {
  it('points OAuth recovery to the web because mobile cannot reconnect with OAuth', () => {
    const english = ((key: string, values?: Readonly<Record<string, unknown>>) => {
      let value: unknown = en;
      for (const part of key.split('.')) {
        value =
          typeof value === 'object' && value !== null
            ? (value as Record<string, unknown>)[part]
            : undefined;
      }
      if (typeof value !== 'string') {
        throw new TypeError(`Missing English copy for ${key}`);
      }
      return value.replaceAll(/\{\{(\w+)\}\}/g, (_, name: string) => {
        const replacement = values?.[name];
        return typeof replacement === 'string' ? replacement : '';
      });
    }) as unknown as TFunction;

    for (const canManage of [true, false]) {
      const guidance = bitbucketRecoveryGuidance(english, {
        method: 'oauth',
        recoveryAction: 'disconnect_and_connect',
        invalidationReason: null,
        canManage,
      });
      expect(guidance).toContain('OAuth on the web');
    }
  });
});

describe('bitbucketRecoveryGuidance', () => {
  it('names the manager and read-only steps for an OAuth connection', () => {
    expect(
      bitbucketRecoveryGuidance(translate, {
        method: 'oauth',
        recoveryAction: 'disconnect_and_connect',
        invalidationReason: null,
        canManage: true,
      })
    ).toContain('integrations.bitbucketDetails.guidance.oauthManageStep');
    expect(
      bitbucketRecoveryGuidance(translate, {
        method: 'oauth',
        recoveryAction: 'disconnect_and_connect',
        invalidationReason: null,
        canManage: false,
      })
    ).toContain('integrations.bitbucketDetails.guidance.oauthReadOnlyStep');
  });

  it.each([
    ['expired', 'integrations.bitbucketDetails.guidance.expired'],
    ['provider_rejected', 'integrations.bitbucketDetails.guidance.providerRejected'],
    ['workspace_mismatch', 'integrations.bitbucketDetails.guidance.workspaceMismatch'],
    ['encryption_unreadable', 'integrations.bitbucketDetails.guidance.encryptionUnreadable'],
    [null, 'integrations.bitbucketDetails.guidance.defaultProblem'],
    ['unknown', 'integrations.bitbucketDetails.guidance.defaultProblem'],
  ])('maps invalidation reason %j to %s', (invalidationReason, key) => {
    expect(
      bitbucketRecoveryGuidance(translate, {
        method: 'workspace_access_token',
        recoveryAction: null,
        invalidationReason,
        canManage: true,
      })
    ).toBe(key);
  });

  it('adds the role-aware recovery step for replace-token and reconnect states', () => {
    expect(
      bitbucketRecoveryGuidance(translate, {
        method: 'workspace_access_token',
        recoveryAction: 'replace_token',
        invalidationReason: 'provider_rejected',
        canManage: true,
      })
    ).toContain('integrations.bitbucketDetails.guidance.replaceTokenManageStep');
    expect(
      bitbucketRecoveryGuidance(translate, {
        method: 'workspace_access_token',
        recoveryAction: 'replace_token',
        invalidationReason: 'provider_rejected',
        canManage: false,
      })
    ).toContain('integrations.bitbucketDetails.guidance.replaceTokenReadOnlyStep');
    expect(
      bitbucketRecoveryGuidance(translate, {
        method: 'workspace_access_token',
        recoveryAction: 'disconnect_and_connect',
        invalidationReason: 'expired',
        canManage: true,
      })
    ).toContain('integrations.bitbucketDetails.guidance.disconnectAndConnectManageStep');
    expect(
      bitbucketRecoveryGuidance(translate, {
        method: 'workspace_access_token',
        recoveryAction: 'disconnect_and_connect',
        invalidationReason: 'expired',
        canManage: false,
      })
    ).toContain('integrations.bitbucketDetails.guidance.disconnectAndConnectReadOnlyStep');
  });
});

describe('bitbucketControlsDescription', () => {
  it('describes token controls and leaves OAuth controls undescribed', () => {
    expect(
      bitbucketControlsDescription(translate, {
        method: 'oauth',
        recoveryAction: 'disconnect_and_connect',
      })
    ).toBeNull();
    expect(
      bitbucketControlsDescription(translate, {
        method: 'workspace_access_token',
        recoveryAction: 'disconnect_and_connect',
      })
    ).toBe('integrations.bitbucketDetails.controlsDisconnectAndConnect');
    expect(
      bitbucketControlsDescription(translate, {
        method: 'workspace_access_token',
        recoveryAction: 'replace_token',
      })
    ).toBe('integrations.bitbucketDetails.controlsDefault');
    expect(
      bitbucketControlsDescription(translate, {
        method: 'workspace_access_token',
        recoveryAction: null,
      })
    ).toBe('integrations.bitbucketDetails.controlsDefault');
  });
});

describe('bitbucketReadOnlyNoticeKey', () => {
  it('selects the read-only explanation for each connection state', () => {
    expect(
      bitbucketReadOnlyNoticeKey({
        method: 'oauth',
        status: 'workspace_selection_required',
        recoveryAction: null,
      })
    ).toBe('integrations.bitbucketDetails.readOnlyOAuthWorkspaceSelection');
    expect(
      bitbucketReadOnlyNoticeKey({
        method: 'oauth',
        status: 'connected',
        recoveryAction: null,
      })
    ).toBe('integrations.bitbucketDetails.readOnlyOAuth');
    expect(
      bitbucketReadOnlyNoticeKey({
        method: 'workspace_access_token',
        status: 'reconnect_required',
        recoveryAction: 'disconnect_and_connect',
      })
    ).toBe('integrations.bitbucketDetails.readOnlyDisconnectAndConnect');
    expect(
      bitbucketReadOnlyNoticeKey({
        method: 'workspace_access_token',
        status: 'reconnect_required',
        recoveryAction: 'replace_token',
      })
    ).toBe('integrations.bitbucketDetails.readOnlyReplaceToken');
  });
});

describe('repository refresh feedback', () => {
  it('treats available as no visible failure and keeps every other status', () => {
    expect(bitbucketRefreshFailureStatus('available')).toBeNull();
    for (const status of [
      'temporarily_unavailable',
      'invalid_request',
      'not_connected',
      'workspace_selection_required',
      'reconnect_required',
      'insufficient_permissions',
    ] as const) {
      expect(bitbucketRefreshFailureStatus(status)).toBe(status);
    }
  });

  it.each([
    [
      'temporarily_unavailable',
      'integrations.bitbucketDetails.refresh.temporarilyUnavailableTitle',
    ],
    [
      'insufficient_permissions',
      'integrations.bitbucketDetails.refresh.insufficientPermissionsTitle',
    ],
    ['not_connected', 'integrations.bitbucketDetails.refresh.notConnectedTitle'],
    ['workspace_selection_required', 'integrations.bitbucketDetails.workspaceSelectionTitle'],
    ['reconnect_required', 'integrations.bitbucketDetails.reconnectTitle'],
    ['invalid_request', 'integrations.bitbucketDetails.refresh.invalidRequestTitle'],
  ] as const)('names the %s refresh result banner', (status, titleKey) => {
    const copy = bitbucketRefreshFeedbackCopy(translate, status, 'workspace_access_token');
    expect(copy.title).toBe(titleKey);
    expect(copy.description).not.toBe('');
  });

  it('names the connection method in the insufficient-permissions banner', () => {
    expect(
      bitbucketRefreshFeedbackCopy(translate, 'insufficient_permissions', 'oauth').description
    ).toContain('integrations.bitbucketDetails.methodOAuth');
    expect(
      bitbucketRefreshFeedbackCopy(translate, 'insufficient_permissions', 'workspace_access_token')
        .description
    ).toContain('codeReviewer.bitbucketConnect.tokenPlaceholder');
  });
});
