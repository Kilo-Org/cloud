/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { type SandboxStatusRow } from '@/lib/cloud-environments/sandbox-status-copy';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { SessionSandboxSectionView } from './session-sandbox-section';

const NOW = 1_800_000_000_000;

const ACTIVE_FULL: SandboxStatusRow = {
  status: 'active',
  provider: 'Cloudflare Containers',
  observedAt: NOW,
  detailCode: 'sandbox_ready',
  runtime: {
    sandboxType: 'containers-standard-3',
    kiloCliVersion: '1.2.3',
    wrapperVersion: '4.5.6',
    startedAt: NOW - 600_000,
    stoppedAt: null,
  },
  workspaceSnapshot: { capturedAt: NOW - 300_000 },
  inactivityTimeoutMs: 600_000,
  estimatedSleepAt: NOW + 300_000,
};

const SLEEPING_SOON: SandboxStatusRow = {
  status: 'active',
  provider: 'Cloudflare',
  observedAt: NOW,
  detailCode: 'sandbox_ready',
  runtime: {
    sandboxType: 'isolated-standard',
    kiloCliVersion: null,
    wrapperVersion: null,
    startedAt: NOW - 900_000,
    stoppedAt: null,
  },
  workspaceSnapshot: { capturedAt: NOW - 120_000 },
  inactivityTimeoutMs: 300_000,
  estimatedSleepAt: NOW + 45_000,
};

const AWS_STOPPED: SandboxStatusRow = {
  status: 'sleeping',
  provider: 'AWS',
  observedAt: NOW,
  detailCode: 'sandbox_stopped',
  runtime: {
    sandboxType: 'unknown',
    instanceType: 'm7i.xlarge',
    kiloCliVersion: '3.4.5',
    wrapperVersion: '6.7.8',
    startedAt: NOW - 1_800_000,
    stoppedAt: NOW - 60_000,
  },
  workspaceSnapshot: { capturedAt: NOW - 120_000 },
  inactivityTimeoutMs: null,
  estimatedSleepAt: null,
};

const MINIMAL_UNKNOWN: SandboxStatusRow = {
  status: 'unknown',
  provider: 'Unknown',
  observedAt: NOW,
  detailCode: 'status_unavailable',
  runtime: {
    sandboxType: 'unknown',
    kiloCliVersion: '9.9.9',
    wrapperVersion: '8.8.8',
    startedAt: null,
    stoppedAt: null,
  },
  inactivityTimeoutMs: null,
  estimatedSleepAt: null,
};

const STATES = [
  'loading',
  'error',
  'active-full',
  'sleeping-soon',
  'aws-stopped',
  'minimal-unknown',
] as const;
type FixtureState = (typeof STATES)[number];

const FIXTURE_STATUS = {
  loading: undefined,
  error: undefined,
  'active-full': ACTIVE_FULL,
  'sleeping-soon': SLEEPING_SOON,
  'aws-stopped': AWS_STOPPED,
  'minimal-unknown': MINIMAL_UNKNOWN,
} satisfies Record<FixtureState, SandboxStatusRow | undefined>;

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'active-full';
}

/**
 * Development-only renderer for the session sandbox section. Each design-gate
 * link selects one fixed state (`loading`, `error`, `active-full`,
 * `sleeping-soon`, `aws-stopped`, `minimal-unknown`) without touching a
 * backend, with pinned timestamps so captures stay identical.
 */
export function SessionSandboxFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('agentChat.environment.sandbox')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <SessionSandboxSectionView
          data={FIXTURE_STATUS[active]}
          isError={active === 'error'}
          dataUpdatedAt={NOW}
          now={NOW}
          showRecovery={false}
          recoveryCapturedLabel={null}
          startFreshPending={false}
          onStartFresh={() => undefined}
        />
      </DetailScreenScrollView>
    </View>
  );
}
