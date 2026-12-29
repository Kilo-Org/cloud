/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';

import { ScreenHeader } from '@/components/screen-header';
import {
  buildComputePriceNote,
  type EnvironmentBuildAction,
  type EnvironmentBuildStatusRow,
} from '@/lib/cloud-environments/environment-build-copy';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { type SessionComputeRate } from '@/lib/session-compute-total';

import { EnvironmentBuildDetailView } from './environment-build-detail';

const STATES = ['loading', 'empty', 'error', 'happy'] as const;
type FixtureState = (typeof STATES)[number];

const ENVIRONMENT_ID = '00000000-0000-4000-8000-000000000001';
const PUBLISHED_BUILD_ID = '00000000-0000-4000-8000-000000000002';
const CAPTURED_AT = Date.UTC(2026, 11, 20, 10, 30);
const NEXT_ATTEMPT_AT = Date.UTC(2026, 11, 21, 12, 0);

const RATES: readonly SessionComputeRate[] = [
  {
    instance: 'standard-3',
    skuId: 'cloud-agent-containers-standard-3-2026-09',
    hourlyUsd: 1.5,
    available: true,
  },
  {
    instance: 'standard-4',
    skuId: 'cloud-agent-containers-standard-4-2026-09',
    hourlyUsd: 2.5,
    available: true,
  },
];

const EMPTY_STATUS: EnvironmentBuildStatusRow = {
  environmentId: ENVIRONMENT_ID,
  supported: true,
  unsupportedReason: null,
  configurationRevision: 1,
  activeBuild: null,
  latestBuild: null,
  published: null,
  automaticBackoff: null,
  sessionPreparationBudgetMs: 60_000,
};

const HAPPY_STATUS: EnvironmentBuildStatusRow = {
  ...EMPTY_STATUS,
  configurationRevision: 2,
  published: {
    buildId: PUBLISHED_BUILD_ID,
    revision: 2,
    sourceCommit: null,
    sourceBranch: null,
    repositories: [
      { repoFullName: 'acme/api', commit: 'abcdef1234567890abcdef1234567890abcdef12' },
      { repoFullName: 'acme/web', commit: '1234567890abcdef1234567890abcdef12345678' },
    ],
    capturedAt: CAPTURED_AT,
    size: null,
    setupDurationMs: 90_000,
    stale: null,
    expiresAt: CAPTURED_AT + 4 * 24 * 60 * 60 * 1000,
  },
  automaticBackoff: {
    revision: 2,
    failures: 2,
    nextAttemptAt: NEXT_ATTEMPT_AT,
  },
};

const PUBLISHED_LOG_LINES = [
  { seq: 1, text: 'Cloning acme/api and acme/web' },
  { seq: 2, text: 'Running setup commands' },
  { seq: 3, text: 'Snapshot published' },
];

const noop = (): void => undefined;

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

/**
 * Development-only renderer for the environment build detail states: loading,
 * not built yet (empty), status read failure (error), and a published snapshot
 * with repositories, budget and backoff warnings, snapshot log access, and the
 * Kilo-hosted price note (happy). Each design-gate link selects one still state
 * without a backend.
 */
export function EnvironmentBuildDetailFixture({ state }: Readonly<{ state?: string }>) {
  const { t, i18n } = useTranslation();
  const active = normalizeState(state);
  let status: EnvironmentBuildStatusRow | undefined = undefined;
  let action: EnvironmentBuildAction = { kind: 'none', message: '' };
  if (active === 'happy') {
    status = HAPPY_STATUS;
    action = { kind: 'refresh' };
  } else if (active === 'empty') {
    status = EMPTY_STATUS;
    action = { kind: 'build' };
  }
  const priceNote = status === undefined ? null : buildComputePriceNote(RATES, t, i18n.language);
  const publishedLogs =
    active === 'happy'
      ? {
          open: false,
          onToggle: noop,
          lines: PUBLISHED_LOG_LINES,
          truncated: false,
          isLoading: false,
          isError: false,
          onRetry: noop,
        }
      : null;

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('agentChat.environment.buildDetails')} />
      <ScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <EnvironmentBuildDetailView
          status={status}
          buildStatusFailed={active === 'error'}
          action={action}
          isSubmitting={false}
          activeLogs={null}
          publishedLogs={publishedLogs}
          priceNote={priceNote}
          onRetryBuildStatus={noop}
          onBuild={noop}
          onCancel={noop}
        />
      </ScrollView>
    </View>
  );
}
