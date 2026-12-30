/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  type BitbucketOAuthAttentionStatus,
  BitbucketOAuthManagement,
} from '@/components/code-reviewer/bitbucket-oauth-management';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';

type FixtureState =
  | 'workspace-select'
  | 'waiting-other-user'
  | 'no-workspaces'
  | 'reconnect-required'
  | 'read-only';

const WORKSPACES: Extract<
  BitbucketOAuthAttentionStatus,
  { status: 'workspace_selection_required' }
>['availableWorkspaces'] = [
  { uuid: '00000000-0000-4000-8000-000000000011', slug: 'acme-platform', name: 'Acme Platform' },
  { uuid: '00000000-0000-4000-8000-000000000012', slug: 'acme-mobile', name: 'Acme Mobile' },
];

function fixtureState(state: string | undefined): FixtureState {
  if (
    state === 'waiting-other-user' ||
    state === 'no-workspaces' ||
    state === 'reconnect-required' ||
    state === 'read-only'
  ) {
    return state;
  }
  return 'workspace-select';
}

function selectionStatus(
  overrides: Readonly<{
    canManage?: boolean;
    canSelectWorkspace?: boolean;
    availableWorkspaces?: Extract<
      BitbucketOAuthAttentionStatus,
      { status: 'workspace_selection_required' }
    >['availableWorkspaces'];
  }>
): BitbucketOAuthAttentionStatus {
  return {
    method: 'oauth',
    status: 'workspace_selection_required',
    integrationId: '00000000-0000-4000-8000-000000000001',
    integrationStatus: 'pending',
    recoveryAction: null,
    workspace: null,
    authorizingNickname: 'fixture-authorizer',
    availableWorkspaces: overrides.availableWorkspaces ?? WORKSPACES,
    canSelectWorkspace: overrides.canSelectWorkspace ?? true,
    canManage: overrides.canManage ?? true,
    invalidatedAt: null,
    invalidationReason: null,
    expiresAt: null,
    lastValidatedAt: null,
    repositoryCache: {
      status: 'uninitialized',
      repositories: [],
      syncedAt: null,
      totalCount: 0,
    },
  };
}

function reconnectStatus(canManage: boolean): BitbucketOAuthAttentionStatus {
  return {
    method: 'oauth',
    status: 'reconnect_required',
    integrationId: '00000000-0000-4000-8000-000000000001',
    integrationStatus: 'pending',
    recoveryAction: 'disconnect_and_connect',
    workspace: null,
    authorizingNickname: 'fixture-authorizer',
    canManage,
    invalidatedAt: null,
    invalidationReason: null,
    expiresAt: null,
    lastValidatedAt: null,
    repositoryCache: {
      status: 'uninitialized',
      repositories: [],
      syncedAt: null,
      totalCount: 0,
    },
  };
}

function statusFor(state: FixtureState): BitbucketOAuthAttentionStatus {
  switch (state) {
    case 'workspace-select': {
      return selectionStatus({});
    }
    case 'waiting-other-user': {
      return selectionStatus({ canSelectWorkspace: false, availableWorkspaces: [] });
    }
    case 'no-workspaces': {
      return selectionStatus({ availableWorkspaces: [] });
    }
    case 'reconnect-required': {
      return reconnectStatus(true);
    }
    case 'read-only': {
      return selectionStatus({
        canManage: false,
        canSelectWorkspace: false,
        availableWorkspaces: [],
      });
    }
    default: {
      return selectionStatus({});
    }
  }
}

/**
 * Development-only renderer for the native Bitbucket OAuth workspace selection
 * and recovery states. The design gate opens each state through
 * `kiloapp:///dev/bitbucket-oauth-fixture/<state>` without a backend, and a
 * release build refuses the route outright.
 */
export function BitbucketOAuthFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const fixture = fixtureState(state);
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('codeReviewer.bitbucketOAuth.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <BitbucketOAuthManagement scope={FIXTURE_ORGANIZATION_ID} status={statusFor(fixture)} />
      </DetailScreenScrollView>
    </View>
  );
}
