/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { type SessionComputeCharges, type SessionComputeRate } from '@/lib/session-compute-total';

import { SessionComputeSectionView } from './session-compute-section';

const STATES = ['no-usage', 'no-charge', 'charged', 'charged-with-uncharged', 'error'] as const;
type FixtureState = (typeof STATES)[number];

const RATES: readonly SessionComputeRate[] = [
  {
    instance: 'standard-3',
    skuId: 'cloud-agent-containers-standard-3-2026-09',
    hourlyUsd: 7.2,
    available: true,
  },
];

const NO_USAGE_CHARGES: SessionComputeCharges = {
  amountMicrodollars: 0,
  seconds: 0,
  scope: 'session',
  earlierRuns: null,
  runs: [],
};

const NO_CHARGE_CHARGES: SessionComputeCharges = {
  hasUnchargedUsage: true,
  amountMicrodollars: 0,
  seconds: 0,
  scope: 'session',
  earlierRuns: null,
  runs: [],
};

const CHARGED_RUN = {
  startedAt: '2026-12-18T10:00:00.000Z',
  stoppedAt: '2026-12-18T10:02:00.000Z',
  running: false,
  instance: 'standard-3',
  rateCentsPerSecond: 0.2,
  seconds: 120,
  amountMicrodollars: 240_000,
} as const;

const CHARGED_CHARGES: SessionComputeCharges = {
  amountMicrodollars: 240_000,
  seconds: 120,
  scope: 'session',
  earlierRuns: null,
  runs: [CHARGED_RUN],
};

const CHARGED_WITH_UNCHARGED_CHARGES: SessionComputeCharges = {
  ...CHARGED_CHARGES,
  hasUnchargedUsage: true,
};

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'charged';
}

function fixtureCharges(active: FixtureState): SessionComputeCharges | undefined {
  if (active === 'no-usage') {
    return NO_USAGE_CHARGES;
  }
  if (active === 'no-charge') {
    return NO_CHARGE_CHARGES;
  }
  if (active === 'charged') {
    return CHARGED_CHARGES;
  }
  if (active === 'charged-with-uncharged') {
    return CHARGED_WITH_UNCHARGED_CHARGES;
  }
  return undefined;
}

/**
 * Development-only renderer for the session compute section. Each design-gate
 * link selects one still state (`no-usage`, `no-charge`, `charged`,
 * `charged-with-uncharged`, `error`) without touching a backend.
 */
export function SessionComputeFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('cloudAgent.compute.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <SessionComputeSectionView
          charges={fixtureCharges(active)}
          isError={active === 'error'}
          onRetry={() => undefined}
          rates={RATES}
        />
      </DetailScreenScrollView>
    </View>
  );
}
