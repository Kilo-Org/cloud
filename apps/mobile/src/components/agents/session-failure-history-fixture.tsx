/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { SessionFailureHistorySectionView } from './session-failure-history-section';

type FailureHistory =
  inferRouterOutputs<MobileRouter>['cloudAgentNextFailures']['getSessionFailureHistory'];

const STATES = ['loading', 'empty', 'error', 'happy'] as const;
type FixtureState = (typeof STATES)[number];

const HAPPY_HISTORY: FailureHistory = {
  session: {
    cloudAgentSessionId: 'workspace_fixture',
    kiloSessionId: 'kilo-session-fixture',
    createdAt: '2026-12-18T09:50:00.000Z',
    organizationId: null,
    sandboxId: 'sandbox-fixture',
    title: 'Fixture session',
    gitUrl: null,
  },
  setupFailure: {
    occurredAt: '2026-12-18T09:55:00.000Z',
    stage: 'environment',
    code: 'clone_failed',
    responsibility: 'user',
    reason: 'Repository could not be cloned',
    userVisibleError: 'The repository could not be cloned.',
    diagnostic: 'fatal: repository not found',
    diagnosticExpiresAt: '2027-01-17T09:55:00.000Z',
    diagnosticStatus: 'present',
  },
  runs: [
    {
      messageId: 'msg-failed-fixture',
      status: 'failed',
      queuedAt: '2026-12-18T10:00:00.000Z',
      dispatchAcceptedAt: '2026-12-18T10:00:01.000Z',
      agentActivityObservedAt: null,
      terminalAt: '2026-12-18T10:02:00.000Z',
      failureStage: 'agent',
      failureCode: 'provider_error',
      failureResponsibility: 'provider',
      failureReason: 'Upstream provider error',
      userVisibleError: 'The assistant stopped with an error.',
      diagnostic: 'provider response status 502',
      diagnosticExpiresAt: '2027-01-17T10:02:00.000Z',
      diagnosticStatus: 'present',
      wrapperRunId: null,
    },
    {
      messageId: 'msg-completed-fixture',
      status: 'completed',
      queuedAt: '2026-12-18T10:05:00.000Z',
      dispatchAcceptedAt: '2026-12-18T10:05:01.000Z',
      agentActivityObservedAt: '2026-12-18T10:05:05.000Z',
      terminalAt: '2026-12-18T10:07:00.000Z',
      failureStage: null,
      failureCode: null,
      failureResponsibility: null,
      failureReason: null,
      userVisibleError: null,
      diagnostic: null,
      diagnosticExpiresAt: null,
      diagnosticStatus: 'missing',
      wrapperRunId: null,
    },
  ],
  retention: {
    runWindowDays: 90,
    diagnosticDays: 30,
    historyRunLimit: 50,
  },
};

const EMPTY_HISTORY: FailureHistory = {
  ...HAPPY_HISTORY,
  setupFailure: null,
  runs: HAPPY_HISTORY.runs.filter(run => run.status === 'completed'),
};

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

/**
 * Development-only renderer for the session failure history section. Each
 * design-gate link selects one still state (`loading`, `empty`, `error`,
 * `happy`) without touching a backend.
 */
export function SessionFailureHistoryFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  let history: FailureHistory | undefined = undefined;
  if (active === 'happy') {
    history = HAPPY_HISTORY;
  } else if (active === 'empty') {
    history = EMPTY_HISTORY;
  }
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('sessionFailureHistory.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <SessionFailureHistorySectionView
          history={history}
          isError={active === 'error'}
          exportingFormat={null}
          onRetry={() => undefined}
          onExport={() => undefined}
        />
      </DetailScreenScrollView>
    </View>
  );
}
