import { type BitbucketRepositoryListStatus } from '@kilocode/app-shared/integrations-errors';
import { type TFunction } from 'i18next';

import { type BitbucketIntegrationStatus } from '@/lib/code-reviewer-bitbucket';

/** The backend repository refresh statuses that leave the cache unchanged. */
export type BitbucketRepositoryRefreshFailure = Exclude<BitbucketRepositoryListStatus, 'available'>;

/** The backend statuses that make a repository refresh result visible as a notice. */
export function bitbucketRefreshFailureStatus(
  status: BitbucketRepositoryListStatus
): BitbucketRepositoryRefreshFailure | null {
  return status === 'available' ? null : status;
}

type MethodLabelKey =
  | 'integrations.bitbucketDetails.methodOAuth'
  | 'codeReviewer.bitbucketConnect.tokenPlaceholder';

const METHOD_LABEL_KEYS = {
  oauth: 'integrations.bitbucketDetails.methodOAuth',
  workspace_access_token: 'codeReviewer.bitbucketConnect.tokenPlaceholder',
} as const satisfies Record<'oauth' | 'workspace_access_token', MethodLabelKey>;

/** The catalog key naming how the workspace authorized Kilo. */
export function bitbucketMethodLabelKey(
  method: BitbucketIntegrationStatus['method']
): MethodLabelKey {
  return method === 'oauth' ? METHOD_LABEL_KEYS.oauth : METHOD_LABEL_KEYS.workspace_access_token;
}

type StatusBadge = Readonly<{
  labelKey: 'common.connected' | 'integrations.bitbucketDetails.statusActionRequired';
  tone: 'good' | 'warn';
}>;

/** The badge word and hue for a connection status. */
export function bitbucketStatusBadge(status: BitbucketIntegrationStatus['status']): StatusBadge {
  return status === 'connected'
    ? { labelKey: 'common.connected', tone: 'good' }
    : { labelKey: 'integrations.bitbucketDetails.statusActionRequired', tone: 'warn' };
}

type RecoveryProblemKey =
  | 'integrations.bitbucketDetails.guidance.expired'
  | 'integrations.bitbucketDetails.guidance.providerRejected'
  | 'integrations.bitbucketDetails.guidance.workspaceMismatch'
  | 'integrations.bitbucketDetails.guidance.encryptionUnreadable'
  | 'integrations.bitbucketDetails.guidance.defaultProblem';

function recoveryProblemKey(invalidationReason: string | null): RecoveryProblemKey {
  if (invalidationReason === 'expired') {
    return 'integrations.bitbucketDetails.guidance.expired';
  }
  if (invalidationReason === 'provider_rejected') {
    return 'integrations.bitbucketDetails.guidance.providerRejected';
  }
  if (invalidationReason === 'workspace_mismatch') {
    return 'integrations.bitbucketDetails.guidance.workspaceMismatch';
  }
  if (invalidationReason === 'encryption_unreadable') {
    return 'integrations.bitbucketDetails.guidance.encryptionUnreadable';
  }
  return 'integrations.bitbucketDetails.guidance.defaultProblem';
}

/**
 * The recovery sentence for a workspace that needs attention, matching the web
 * integration page's guidance while pointing OAuth reconnection to the web,
 * where the mobile app cannot reconnect.
 */
export function bitbucketRecoveryGuidance(
  t: TFunction,
  input: {
    method: BitbucketIntegrationStatus['method'];
    recoveryAction: BitbucketIntegrationStatus['recoveryAction'];
    invalidationReason: string | null;
    canManage: boolean;
  }
): string {
  if (input.method === 'oauth') {
    const nextStep = t(
      input.canManage
        ? 'integrations.bitbucketDetails.guidance.oauthManageStep'
        : 'integrations.bitbucketDetails.guidance.oauthReadOnlyStep'
    );
    return t('integrations.bitbucketDetails.guidance.oauth', { nextStep });
  }

  const problem = t(recoveryProblemKey(input.invalidationReason));
  let nextStep: string | null = null;
  if (input.recoveryAction === 'disconnect_and_connect') {
    nextStep = t(
      input.canManage
        ? 'integrations.bitbucketDetails.guidance.disconnectAndConnectManageStep'
        : 'integrations.bitbucketDetails.guidance.disconnectAndConnectReadOnlyStep'
    );
  } else if (input.recoveryAction === 'replace_token') {
    nextStep = t(
      input.canManage
        ? 'integrations.bitbucketDetails.guidance.replaceTokenManageStep'
        : 'integrations.bitbucketDetails.guidance.replaceTokenReadOnlyStep'
    );
  }
  return nextStep === null
    ? problem
    : t('integrations.bitbucketDetails.guidance.withNextStep', { problem, nextStep });
}

type ControlsDescriptionKey =
  | 'integrations.bitbucketDetails.controlsDisconnectAndConnect'
  | 'integrations.bitbucketDetails.controlsDefault';

/** The description above the manager controls, or null for OAuth connections. */
export function bitbucketControlsDescription(
  t: TFunction,
  input: {
    method: BitbucketIntegrationStatus['method'];
    recoveryAction: BitbucketIntegrationStatus['recoveryAction'];
  }
): string | null {
  if (input.method === 'oauth') {
    return null;
  }
  const key: ControlsDescriptionKey =
    input.recoveryAction === 'disconnect_and_connect'
      ? 'integrations.bitbucketDetails.controlsDisconnectAndConnect'
      : 'integrations.bitbucketDetails.controlsDefault';
  return t(key);
}

type ReadOnlyNoticeKey =
  | 'integrations.bitbucketDetails.readOnlyOAuth'
  | 'integrations.bitbucketDetails.readOnlyOAuthWorkspaceSelection'
  | 'integrations.bitbucketDetails.readOnlyDisconnectAndConnect'
  | 'integrations.bitbucketDetails.readOnlyReplaceToken';

/** The read-only explanation for a viewer whose role cannot manage connections. */
export function bitbucketReadOnlyNoticeKey(
  status: Pick<BitbucketIntegrationStatus, 'method' | 'status' | 'recoveryAction'>
): ReadOnlyNoticeKey {
  if (status.method === 'oauth') {
    return status.status === 'workspace_selection_required'
      ? 'integrations.bitbucketDetails.readOnlyOAuthWorkspaceSelection'
      : 'integrations.bitbucketDetails.readOnlyOAuth';
  }
  return status.recoveryAction === 'disconnect_and_connect'
    ? 'integrations.bitbucketDetails.readOnlyDisconnectAndConnect'
    : 'integrations.bitbucketDetails.readOnlyReplaceToken';
}

type RefreshFeedbackCopyKey =
  | 'integrations.bitbucketDetails.refresh.temporarilyUnavailableTitle'
  | 'integrations.bitbucketDetails.refresh.temporarilyUnavailableDescription'
  | 'integrations.bitbucketDetails.refresh.insufficientPermissionsTitle'
  | 'integrations.bitbucketDetails.refresh.insufficientPermissionsDescription'
  | 'integrations.bitbucketDetails.refresh.notConnectedTitle'
  | 'integrations.bitbucketDetails.refresh.notConnectedDescription'
  | 'integrations.bitbucketDetails.workspaceSelectionTitle'
  | 'integrations.bitbucketDetails.refresh.workspaceSelectionRequiredDescription'
  | 'integrations.bitbucketDetails.reconnectTitle'
  | 'integrations.bitbucketDetails.refresh.reconnectRequiredDescription'
  | 'integrations.bitbucketDetails.refresh.invalidRequestTitle'
  | 'integrations.bitbucketDetails.refresh.invalidRequestDescription';

type RefreshFeedbackCopy = Readonly<{ title: string; description: string }>;

const REFRESH_FEEDBACK_COPY_KEYS = {
  temporarily_unavailable: {
    titleKey: 'integrations.bitbucketDetails.refresh.temporarilyUnavailableTitle',
    descriptionKey: 'integrations.bitbucketDetails.refresh.temporarilyUnavailableDescription',
  },
  insufficient_permissions: {
    titleKey: 'integrations.bitbucketDetails.refresh.insufficientPermissionsTitle',
    descriptionKey: 'integrations.bitbucketDetails.refresh.insufficientPermissionsDescription',
  },
  not_connected: {
    titleKey: 'integrations.bitbucketDetails.refresh.notConnectedTitle',
    descriptionKey: 'integrations.bitbucketDetails.refresh.notConnectedDescription',
  },
  workspace_selection_required: {
    titleKey: 'integrations.bitbucketDetails.workspaceSelectionTitle',
    descriptionKey: 'integrations.bitbucketDetails.refresh.workspaceSelectionRequiredDescription',
  },
  reconnect_required: {
    titleKey: 'integrations.bitbucketDetails.reconnectTitle',
    descriptionKey: 'integrations.bitbucketDetails.refresh.reconnectRequiredDescription',
  },
  invalid_request: {
    titleKey: 'integrations.bitbucketDetails.refresh.invalidRequestTitle',
    descriptionKey: 'integrations.bitbucketDetails.refresh.invalidRequestDescription',
  },
} satisfies Record<
  BitbucketRepositoryRefreshFailure,
  Readonly<{ titleKey: RefreshFeedbackCopyKey; descriptionKey: RefreshFeedbackCopyKey }>
>;

/** The banner copy for a refresh that did not update the repository cache. */
export function bitbucketRefreshFeedbackCopy(
  t: TFunction,
  status: BitbucketRepositoryRefreshFailure,
  method: BitbucketIntegrationStatus['method']
): RefreshFeedbackCopy {
  const { titleKey, descriptionKey } = REFRESH_FEEDBACK_COPY_KEYS[status];
  return {
    title: t(titleKey),
    description:
      status === 'insufficient_permissions'
        ? t(descriptionKey, { method: t(bitbucketMethodLabelKey(method)) })
        : t(descriptionKey),
  };
}
