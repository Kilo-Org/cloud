import { type BitbucketRepositoryListStatus } from '@kilocode/app-shared/integrations-errors';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { type ParseKeys } from 'i18next';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

export type BitbucketIntegrationStatus = RouterOutputs['organizations']['bitbucket']['getStatus'];

export type BitbucketIntegrationViewState =
  | { readonly kind: 'loading' }
  | {
      readonly kind: 'error';
      readonly permissionDenied: boolean;
      readonly variant: 'neutral' | 'offline' | 'permission' | 'not-found' | 'server' | 'timeout';
      readonly isRetrying: boolean;
    }
  | {
      readonly kind: 'ready';
      readonly status: BitbucketIntegrationStatus;
      readonly statusRefetchFailed: boolean;
      readonly refreshing: boolean;
      readonly refreshFeedback: BitbucketRefreshFeedback | null;
      readonly refreshFailureMessage: string | null;
    };

type BitbucketMethod = BitbucketIntegrationStatus['method'];
type BitbucketRecoveryAction = BitbucketIntegrationStatus['recoveryAction'];

type BitbucketControlStatus = {
  canManage: boolean;
  method: BitbucketMethod;
  status: BitbucketIntegrationStatus['status'];
  recoveryAction: BitbucketRecoveryAction;
  integrationId: string | null;
};

export function bitbucketMethodLabelKey(method: BitbucketMethod): ParseKeys {
  return method === 'oauth'
    ? 'integrations.bitbucket.methodOAuth'
    : 'integrations.bitbucket.methodToken';
}

export function bitbucketConnectionStatusKey(
  status: BitbucketIntegrationStatus['status']
): ParseKeys {
  return status === 'connected' ? 'common.connected' : 'integrations.bitbucket.actionRequired';
}

export function bitbucketAdditionalPermissions(
  status: BitbucketIntegrationStatus
): readonly string[] {
  if (status.method !== 'workspace_access_token') {
    return [];
  }
  return status.unexpectedScopes;
}

export function canReplaceBitbucketToken(status: BitbucketControlStatus): boolean {
  if (!status.canManage || status.integrationId === null) {
    return false;
  }
  return (
    status.method === 'workspace_access_token' &&
    (status.status === 'connected' || status.recoveryAction === 'replace_token')
  );
}

export function canRefreshBitbucketRepositories(status: BitbucketControlStatus): boolean {
  return status.canManage && status.integrationId !== null && status.status === 'connected';
}

export function canDisconnectBitbucket(status: BitbucketControlStatus): boolean {
  return status.canManage && status.integrationId !== null;
}

export function isBitbucketReadOnly(status: { canManage: boolean }): boolean {
  return !status.canManage;
}

type BitbucketRecoveryGuidance = Readonly<{
  problemKey: ParseKeys;
  actionKey: ParseKeys | null;
}>;

export function bitbucketRecoveryGuidance(input: {
  method: BitbucketMethod;
  recoveryAction: BitbucketRecoveryAction;
  invalidationReason: string | null;
  canManage: boolean;
}): BitbucketRecoveryGuidance {
  if (input.method === 'oauth') {
    return {
      problemKey: 'integrations.bitbucket.recovery.oauthProblem',
      actionKey: input.canManage
        ? 'integrations.bitbucket.recovery.oauthManagerAction'
        : 'integrations.bitbucket.recovery.oauthMemberAction',
    };
  }

  let problemKey: ParseKeys = 'integrations.bitbucket.recovery.tokenGenericProblem';
  if (input.invalidationReason === 'expired') {
    problemKey = 'integrations.bitbucket.recovery.tokenExpiredProblem';
  } else if (input.invalidationReason === 'provider_rejected') {
    problemKey = 'integrations.bitbucket.recovery.tokenRejectedProblem';
  } else if (input.invalidationReason === 'workspace_mismatch') {
    problemKey = 'integrations.bitbucket.recovery.tokenWorkspaceMismatchProblem';
  } else if (input.invalidationReason === 'encryption_unreadable') {
    problemKey = 'integrations.bitbucket.recovery.tokenEncryptionProblem';
  }

  let actionKey: ParseKeys | null = null;
  if (input.recoveryAction === 'disconnect_and_connect') {
    actionKey = input.canManage
      ? 'integrations.bitbucket.recovery.tokenManagerDisconnectConnectAction'
      : 'integrations.bitbucket.recovery.tokenMemberDisconnectConnectAction';
  } else if (input.recoveryAction === 'replace_token') {
    actionKey = input.canManage
      ? 'integrations.bitbucket.recovery.tokenManagerReplaceAction'
      : 'integrations.bitbucket.recovery.tokenMemberReplaceAction';
  }
  return { problemKey, actionKey };
}

export function bitbucketReadOnlyNoticeKey(status: {
  method: BitbucketMethod;
  status: BitbucketIntegrationStatus['status'];
  recoveryAction: BitbucketRecoveryAction;
}): ParseKeys {
  if (status.method === 'oauth') {
    return status.status === 'workspace_selection_required'
      ? 'integrations.bitbucket.readOnlyOAuthWorkspaceSelection'
      : 'integrations.bitbucket.readOnlyOAuth';
  }
  return status.recoveryAction === 'disconnect_and_connect'
    ? 'integrations.bitbucket.readOnlyTokenDisconnectAndConnect'
    : 'integrations.bitbucket.readOnlyTokenReplace';
}

type BitbucketWorkspaceSelectionGuidance = Readonly<{
  titleKey: ParseKeys;
  descriptionKey: ParseKeys;
}>;

export function bitbucketWorkspaceSelectionGuidance(input: {
  canManage: boolean;
  canSelectWorkspace: boolean;
  availableWorkspaceCount: number;
}): BitbucketWorkspaceSelectionGuidance {
  if (!input.canManage) {
    return {
      titleKey: 'integrations.bitbucket.workspaceSelection.requiredTitle',
      descriptionKey: 'integrations.bitbucket.workspaceSelection.requiredMemberDescription',
    };
  }
  if (!input.canSelectWorkspace) {
    return {
      titleKey: 'integrations.bitbucket.workspaceSelection.waitingTitle',
      descriptionKey: 'integrations.bitbucket.workspaceSelection.waitingDescription',
    };
  }
  if (input.availableWorkspaceCount === 0) {
    return {
      titleKey: 'integrations.bitbucket.workspaceSelection.noWorkspacesTitle',
      descriptionKey: 'integrations.bitbucket.workspaceSelection.noWorkspacesDescription',
    };
  }
  return {
    titleKey: 'integrations.bitbucket.workspaceSelection.chooseTitle',
    descriptionKey: 'integrations.bitbucket.workspaceSelection.chooseWebGuidance',
  };
}

export type BitbucketRefreshFeedback = Readonly<{
  titleKey: ParseKeys;
  descriptionKey: ParseKeys;
  tone: 'warning' | 'error';
}>;

type BitbucketRefreshFailureStatus = Exclude<BitbucketRepositoryListStatus, 'available'>;

const REFRESH_FEEDBACK = {
  temporarily_unavailable: {
    titleKey: 'integrations.bitbucket.refresh.temporarilyUnavailableTitle',
    descriptionKey: 'integrations.bitbucket.refresh.temporarilyUnavailableDescription',
    tone: 'warning',
  },
  insufficient_permissions: {
    titleKey: 'integrations.bitbucket.refresh.insufficientPermissionsTitle',
    descriptionKey: 'integrations.bitbucket.refresh.insufficientPermissionsDescription',
    tone: 'warning',
  },
  not_connected: {
    titleKey: 'integrations.bitbucket.refresh.notConnectedTitle',
    descriptionKey: 'integrations.bitbucket.refresh.notConnectedDescription',
    tone: 'warning',
  },
  workspace_selection_required: {
    titleKey: 'integrations.bitbucket.refresh.workspaceSelectionTitle',
    descriptionKey: 'integrations.bitbucket.refresh.workspaceSelectionDescription',
    tone: 'warning',
  },
  reconnect_required: {
    titleKey: 'integrations.bitbucket.refresh.reconnectTitle',
    descriptionKey: 'integrations.bitbucket.refresh.reconnectDescription',
    tone: 'warning',
  },
  invalid_request: {
    titleKey: 'integrations.bitbucket.refresh.invalidRequestTitle',
    descriptionKey: 'integrations.bitbucket.refresh.invalidRequestDescription',
    tone: 'error',
  },
} satisfies Record<BitbucketRefreshFailureStatus, BitbucketRefreshFeedback>;

export function bitbucketRefreshFeedback(
  status: BitbucketRepositoryListStatus
): BitbucketRefreshFeedback | null {
  return status === 'available' ? null : REFRESH_FEEDBACK[status];
}
