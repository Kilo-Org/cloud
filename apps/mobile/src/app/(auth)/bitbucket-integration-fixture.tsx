/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  BitbucketIntegrationView,
  type BitbucketIntegrationViewState,
} from '@/components/integrations/bitbucket-integration-screen';
import { type BitbucketIntegrationStatus } from '@/lib/integrations/bitbucket-details';
import { parseParam } from '@/lib/route-params';

const FIXTURE_STATES = [
  'loading',
  'empty',
  'error',
  'happy',
  'readonly',
  'reconnect',
  'oauth',
] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

type RepositoryCache = Extract<
  BitbucketIntegrationStatus['repositoryCache'],
  { status: 'available' }
>;

const REPOSITORIES: RepositoryCache['repositories'] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    workspaceUuid: '00000000-0000-4000-8000-000000000010',
    name: 'kilo-app',
    fullName: 'acme-robotics/kilo-app',
    private: true,
    defaultBranch: 'main',
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    workspaceUuid: '00000000-0000-4000-8000-000000000010',
    name: 'docs',
    fullName: 'acme-robotics/docs',
    private: false,
    defaultBranch: 'main',
  },
];

const WORKSPACE = {
  uuid: '00000000-0000-4000-8000-000000000010',
  slug: 'acme-robotics',
  displayName: 'Acme Robotics',
};
const REPOSITORY_CACHE: RepositoryCache = {
  status: 'available',
  repositories: REPOSITORIES,
  syncedAt: '2026-01-01T12:00:00.000Z',
};

const TOKEN_HAPPY: BitbucketIntegrationStatus = {
  method: 'workspace_access_token',
  status: 'connected',
  integrationId: '00000000-0000-4000-8000-000000000100',
  integrationStatus: 'active',
  recoveryAction: null,
  workspace: WORKSPACE,
  invalidatedAt: null,
  invalidationReason: null,
  lastValidatedAt: '2026-01-01T12:00:00.000Z',
  unexpectedScopes: ['repository:admin'],
  repositoryCache: REPOSITORY_CACHE,
  canManage: true,
};

const TOKEN_READONLY: BitbucketIntegrationStatus = { ...TOKEN_HAPPY, canManage: false };
const TOKEN_RECONNECT: BitbucketIntegrationStatus = {
  ...TOKEN_HAPPY,
  status: 'reconnect_required',
  recoveryAction: 'replace_token',
  invalidatedAt: '2026-01-02T12:00:00.000Z',
  invalidationReason: 'expired',
};
const TOKEN_NOT_CONNECTED: BitbucketIntegrationStatus = {
  method: 'workspace_access_token',
  status: 'not_connected',
  integrationId: null,
  integrationStatus: null,
  recoveryAction: null,
  workspace: null,
  invalidatedAt: null,
  invalidationReason: null,
  lastValidatedAt: null,
  unexpectedScopes: [],
  repositoryCache: { status: 'uninitialized', repositories: [], syncedAt: null },
  canManage: true,
};
const OAUTH_HAPPY: BitbucketIntegrationStatus = {
  method: 'oauth',
  status: 'connected',
  integrationId: '00000000-0000-4000-8000-000000000101',
  integrationStatus: 'active',
  recoveryAction: null,
  workspace: WORKSPACE,
  authorizingNickname: 'acme-authorizer',
  invalidatedAt: null,
  invalidationReason: null,
  expiresAt: null,
  lastValidatedAt: null,
  repositoryCache: REPOSITORY_CACHE,
  canManage: true,
};

const noop = () => undefined;

function fixtureState(state: FixtureState): BitbucketIntegrationViewState {
  if (state === 'loading') {
    return { kind: 'loading' };
  }
  if (state === 'error') {
    return { kind: 'error', permissionDenied: false, variant: 'server', isRetrying: false };
  }
  let status: BitbucketIntegrationStatus = TOKEN_HAPPY;
  if (state === 'empty') {
    status = TOKEN_NOT_CONNECTED;
  } else if (state === 'readonly') {
    status = TOKEN_READONLY;
  } else if (state === 'reconnect') {
    status = TOKEN_RECONNECT;
  } else if (state === 'oauth') {
    status = OAUTH_HAPPY;
  }
  return {
    kind: 'ready',
    status,
    statusRefetchFailed: false,
    refreshing: false,
    refreshFeedback: null,
    refreshFailureMessage: null,
  };
}

/**
 * Development-only route for the design gate: the Bitbucket integration
 * details screen against fixed answers. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the path
 * outright so the fixture is never reachable while signed out.
 */
export default function BitbucketIntegrationFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string | string[] }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixture: FixtureState = parseParam(state, FIXTURE_STATES) ?? 'happy';
  return (
    <BitbucketIntegrationView
      organizationName="Acme Robotics"
      state={fixtureState(fixture)}
      onRetry={noop}
      onConnect={noop}
      onReplaceToken={noop}
      onRefreshRepositories={noop}
      onDisconnect={noop}
      onRevokeToken={noop}
    />
  );
}
