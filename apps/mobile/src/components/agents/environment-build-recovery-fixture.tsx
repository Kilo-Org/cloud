/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture data does not ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  type EnvironmentBuildStatusRow,
  type EnvironmentBuildSummaryRow,
} from '@/lib/cloud-environments/environment-build-copy';

import { EnvironmentBuildDetailView } from './environment-build-detail';

const FIXTURE_STATES = ['loading', 'empty', 'error', 'failed', 'building', 'read-only'] as const;
export type EnvironmentBuildRecoveryFixtureState = (typeof FIXTURE_STATES)[number];

export function isEnvironmentBuildRecoveryFixtureState(
  value: string | undefined
): value is EnvironmentBuildRecoveryFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const ENVIRONMENT_ID = '00000000-0000-4000-8000-000000000011';
const BUILD_ID = '00000000-0000-4000-8000-000000000021';
const SNAPSHOT_BUILD_ID = '00000000-0000-4000-8000-000000000022';

const BASE_SUMMARY: Omit<EnvironmentBuildSummaryRow, 'buildId' | 'state'> = {
  revision: 1,
  trigger: 'manual',
  outcome: null,
  step: null,
  failureReason: null,
  failureDetail: null,
  sourceCommit: null,
  sourceBranch: null,
  setupDurationMs: null,
  createdAt: 1767225600000,
  finishedAt: null,
  cleanup: 'not_started',
  logTruncated: false,
};

function summary(
  buildId: string,
  state: EnvironmentBuildSummaryRow['state'],
  overrides: Partial<EnvironmentBuildSummaryRow> = {}
): EnvironmentBuildSummaryRow {
  return { ...BASE_SUMMARY, buildId, state, ...overrides };
}

function status(overrides: Partial<EnvironmentBuildStatusRow> = {}): EnvironmentBuildStatusRow {
  return {
    environmentId: ENVIRONMENT_ID,
    supported: true,
    unsupportedReason: null,
    configurationRevision: 1,
    activeBuild: null,
    latestBuild: null,
    published: null,
    automaticBackoff: null,
    sessionPreparationBudgetMs: 600_000,
    ...overrides,
  };
}

type Fixture = {
  status: EnvironmentBuildStatusRow | undefined;
  buildStatusFailed: boolean;
  canManage: boolean;
};

const FIXTURES = {
  loading: { status: undefined, buildStatusFailed: false, canManage: true },
  empty: { status: status(), buildStatusFailed: false, canManage: true },
  error: { status: undefined, buildStatusFailed: true, canManage: true },
  failed: {
    status: status({
      latestBuild: summary(BUILD_ID, 'failed', {
        failureReason: 'setup_failed',
        finishedAt: 1767225660000,
      }),
    }),
    buildStatusFailed: false,
    canManage: true,
  },
  building: {
    status: status({
      activeBuild: summary(BUILD_ID, 'preparing', { step: 'setup' }),
    }),
    buildStatusFailed: false,
    canManage: true,
  },
  'read-only': {
    status: status({
      latestBuild: summary(SNAPSHOT_BUILD_ID, 'succeeded', { finishedAt: 1767225600000 }),
      published: {
        buildId: SNAPSHOT_BUILD_ID,
        revision: 1,
        sourceCommit: '0123456789abcdef0123456789abcdef01234567',
        sourceBranch: 'main',
        capturedAt: 1767225600000,
        size: null,
        setupDurationMs: 0,
        stale: null,
        expiresAt: 1767825600000,
      },
    }),
    buildStatusFailed: false,
    canManage: false,
  },
} satisfies Record<EnvironmentBuildRecoveryFixtureState, Fixture>;

const noop = (): void => undefined;

/**
 * Development-only renderer for the environment build recovery states
 * (`loading`, `empty`, `error`, `failed`, `building`, `read-only`). Each
 * design-gate link opens one fixed state without a backend or a live session.
 */
export function EnvironmentBuildRecoveryFixture({
  state,
}: Readonly<{ state: EnvironmentBuildRecoveryFixtureState }>) {
  const { t } = useTranslation();
  const fixture = FIXTURES[state];
  return (
    <View className="flex-1 bg-card">
      <EnvironmentBuildDetailView
        environment={{
          id: ENVIRONMENT_ID,
          name: t('agentChat.environment.environmentBuildTitle'),
        }}
        status={fixture.status}
        buildStatusFailed={fixture.buildStatusFailed}
        description={t('agentChat.environment.environmentBuildDescription')}
        canManage={fixture.canManage}
        isSubmitting={false}
        logsOpen={false}
        onToggleLogs={noop}
        logsLines={[]}
        logsTruncated={false}
        logsLoading={false}
        logsError={false}
        onRetryLogs={noop}
        onClose={noop}
        onRetryBuildStatus={noop}
        onBuild={noop}
        onCancel={noop}
      />
    </View>
  );
}
