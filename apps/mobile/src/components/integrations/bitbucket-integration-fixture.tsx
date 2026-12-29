/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { type BitbucketIntegrationStatus } from '@/lib/code-reviewer-bitbucket';

import {
  type BitbucketDetailsLoadState,
  BitbucketIntegrationDetailsView,
} from './bitbucket-integration-details-screen';

const WORKSPACE_UUID = '00000000-0000-4000-8000-000000000001';
const API_REPOSITORY_UUID = '00000000-0000-4000-8000-000000000002';
const DOCS_REPOSITORY_UUID = '00000000-0000-4000-8000-000000000003';
const INTEGRATION_ID = '00000000-0000-4000-8000-000000000004';

const HAPPY_STATUS = {
  status: 'connected',
  recoveryAction: null,
  method: 'workspace_access_token',
  integrationId: INTEGRATION_ID,
  integrationStatus: 'active',
  workspace: {
    uuid: WORKSPACE_UUID,
    slug: 'acme-workspace',
    displayName: 'Acme Workspace',
  },
  invalidatedAt: null,
  invalidationReason: null,
  lastValidatedAt: '2026-12-28T12:00:00.000Z',
  unexpectedScopes: [],
  repositoryCache: {
    status: 'available',
    repositories: [
      {
        id: API_REPOSITORY_UUID,
        workspaceUuid: WORKSPACE_UUID,
        name: 'api',
        fullName: 'acme-workspace/api',
        private: true,
        defaultBranch: 'main',
      },
      {
        id: DOCS_REPOSITORY_UUID,
        workspaceUuid: WORKSPACE_UUID,
        name: 'docs',
        fullName: 'acme-workspace/docs',
        private: false,
        defaultBranch: 'main',
      },
    ],
    syncedAt: '2026-12-28T12:00:00.000Z',
  },
  canManage: true,
} satisfies BitbucketIntegrationStatus;

const EMPTY_STATUS = {
  status: 'not_connected',
  recoveryAction: null,
  method: 'workspace_access_token',
  integrationId: null,
  integrationStatus: null,
  workspace: null,
  invalidatedAt: null,
  invalidationReason: null,
  lastValidatedAt: null,
  unexpectedScopes: [],
  repositoryCache: {
    status: 'uninitialized',
    repositories: [],
    syncedAt: null,
  },
  canManage: true,
} satisfies BitbucketIntegrationStatus;

const RECONNECT_STATUS = {
  ...HAPPY_STATUS,
  status: 'reconnect_required',
  recoveryAction: 'replace_token',
  invalidatedAt: '2026-12-28T11:00:00.000Z',
  invalidationReason: 'provider_rejected',
  unexpectedScopes: ['repository:admin'],
} satisfies BitbucketIntegrationStatus;

const READONLY_STATUS = {
  ...HAPPY_STATUS,
  canManage: false,
} satisfies BitbucketIntegrationStatus;

const STATES = ['loading', 'empty', 'error', 'happy', 'reconnect', 'readonly'] as const;
type FixtureState = (typeof STATES)[number];

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function fixtureLoad(active: FixtureState): BitbucketDetailsLoadState {
  if (active === 'loading') {
    return { kind: 'loading' };
  }
  if (active === 'error') {
    return {
      kind: 'error',
      error: { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } },
      retrying: false,
    };
  }
  if (active === 'empty') {
    return { kind: 'ready', status: EMPTY_STATUS, refetchError: false };
  }
  if (active === 'reconnect') {
    return { kind: 'ready', status: RECONNECT_STATUS, refetchError: false };
  }
  if (active === 'readonly') {
    return { kind: 'ready', status: READONLY_STATUS, refetchError: false };
  }
  return { kind: 'ready', status: HAPPY_STATUS, refetchError: false };
}

const noop = () => undefined;

/**
 * Development-only renderer for the Bitbucket connection details screen. Each
 * design-gate link selects one still state (`loading`, `empty`, `error`,
 * `happy`, `reconnect`, `readonly`) without touching a backend.
 */
export function BitbucketIntegrationFixture({ state }: Readonly<{ state?: string }>) {
  const active = normalizeState(state);
  return (
    <BitbucketIntegrationDetailsView
      organizationId="org-fixture"
      load={fixtureLoad(active)}
      refreshFeedback={{ kind: 'idle' }}
      disconnecting={false}
      onRetry={noop}
      onOpenConnect={noop}
      onRefreshRepositories={noop}
      onDisconnect={noop}
    />
  );
}
