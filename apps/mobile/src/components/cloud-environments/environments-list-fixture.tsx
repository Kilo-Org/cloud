/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { View } from 'react-native';

import { type EnvironmentBuildStatusRow } from '@/lib/cloud-environments/environment-build-copy';
import { type EnvironmentSummaryRow } from '@/lib/cloud-environments/environment-selection';

import { EnvironmentsListView } from './environments-list-screen';

type EnvironmentsListFixtureState = 'happy' | 'empty' | 'loading' | 'error';

const FIXTURE_STATES = ['happy', 'empty', 'loading', 'error'] as const;

export function isEnvironmentsListFixtureState(
  value: string | undefined
): value is EnvironmentsListFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const ENVIRONMENTS: readonly EnvironmentSummaryRow[] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'Default workspace',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    plainVarCount: 2,
    secretCount: 1,
    commandCount: 1,
    configurationRevision: 2,
    sandboxAllocation: null,
    platform: 'github',
    repoFullName: 'acme/web',
    gitlabCloneUrl: null,
    bitbucketWorkspaceUuid: null,
    bitbucketRepositoryUuid: null,
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    name: 'Backend services',
    createdAt: '2026-01-02T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    plainVarCount: 4,
    secretCount: 2,
    commandCount: 1,
    configurationRevision: 3,
    sandboxAllocation: 'large',
    platform: 'gitlab',
    repoFullName: 'acme/api',
    gitlabCloneUrl: 'https://gitlab.example.com/acme/api.git',
    bitbucketWorkspaceUuid: null,
    bitbucketRepositoryUuid: null,
  },
  {
    id: '00000000-0000-4000-8000-000000000003',
    name: 'Release tooling',
    createdAt: '2026-01-03T00:00:00.000Z',
    updatedAt: '2026-01-03T00:00:00.000Z',
    plainVarCount: 0,
    secretCount: 0,
    commandCount: 0,
    configurationRevision: 1,
    sandboxAllocation: null,
    platform: 'bitbucket',
    repoFullName: 'acme/release',
    gitlabCloneUrl: null,
    bitbucketWorkspaceUuid: 'workspace-uuid',
    bitbucketRepositoryUuid: 'repository-uuid',
  },
];

const BUILD_STATUSES: readonly EnvironmentBuildStatusRow[] = [
  {
    environmentId: '00000000-0000-4000-8000-000000000001',
    supported: true,
    unsupportedReason: null,
    configurationRevision: 2,
    activeBuild: {
      buildId: '11111111-1111-4111-8111-111111111111',
      revision: 2,
      trigger: 'manual',
      state: 'preparing',
      outcome: null,
      step: 'setup',
      failureReason: null,
      failureDetail: null,
      sourceCommit: null,
      sourceBranch: null,
      setupDurationMs: null,
      createdAt: 1,
      finishedAt: null,
      cleanup: 'not_started',
      logTruncated: false,
    },
    latestBuild: null,
    published: null,
    automaticBackoff: null,
    sessionPreparationBudgetMs: 60_000,
  },
  {
    environmentId: '00000000-0000-4000-8000-000000000002',
    supported: true,
    unsupportedReason: null,
    configurationRevision: 3,
    activeBuild: null,
    latestBuild: null,
    published: {
      buildId: '22222222-2222-4222-8222-222222222222',
      revision: 3,
      sourceCommit: null,
      sourceBranch: null,
      capturedAt: 1,
      size: null,
      setupDurationMs: 1,
      stale: null,
      expiresAt: 2,
    },
    automaticBackoff: null,
    sessionPreparationBudgetMs: 60_000,
  },
  {
    environmentId: '00000000-0000-4000-8000-000000000003',
    supported: true,
    unsupportedReason: null,
    configurationRevision: 1,
    activeBuild: null,
    latestBuild: null,
    published: null,
    automaticBackoff: null,
    sessionPreparationBudgetMs: 60_000,
  },
];

const noop = () => undefined;

/**
 * Development-only renderer for the environments list. The design gate opens
 * `happy`, `empty`, `loading`, and `error` states without a backend.
 */
export function EnvironmentsListFixture({
  state,
}: Readonly<{ state: EnvironmentsListFixtureState }>) {
  const isPending = state === 'loading';
  const isError = state === 'error';
  const environments = state === 'empty' ? [] : ENVIRONMENTS;
  return (
    <View className="flex-1 bg-background">
      <EnvironmentsListView
        canManage
        environments={state === 'loading' ? undefined : environments}
        isPending={isPending}
        isError={isError}
        isFetching={false}
        onRetry={noop}
        buildStatusFor={environmentId =>
          BUILD_STATUSES.find(status => status.environmentId === environmentId)
        }
        buildStatusFailedFor={() => false}
        onOpenBuild={noop}
        onCreate={noop}
        onEdit={noop}
        onDelete={noop}
      />
    </View>
  );
}
