/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { type ComputeContainerPolicy, type SessionComputeRate } from '@/lib/session-compute-total';

import { SandboxComputeRateView } from './session-sandbox-section';

const STATES = [
  'pending',
  'paid',
  'shadow-upcoming',
  'included',
  'rollout',
  'unavailable',
] as const;
type FixtureState = (typeof STATES)[number];

type FixtureCase = Readonly<{
  policy: Partial<ComputeContainerPolicy> | undefined;
  rate: Pick<SessionComputeRate, 'available' | 'hourlyUsd'> | undefined;
}>;

const RATE = { hourlyUsd: 12, available: true } as const;

const CASES = {
  pending: { policy: undefined, rate: undefined },
  paid: { policy: { billingMode: 'paid' }, rate: RATE },
  'shadow-upcoming': { policy: { billingMode: 'shadow' }, rate: RATE },
  included: { policy: { policy: 'exempt', billingMode: 'paid' }, rate: RATE },
  rollout: { policy: { policy: 'shadow', admitted: true, billingMode: 'shadow' }, rate: RATE },
  unavailable: { policy: { policy: 'shadow', admitted: false, billingMode: 'shadow' }, rate: RATE },
} satisfies Record<FixtureState, FixtureCase>;

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'paid';
}

/**
 * Development-only renderer for the next-start compute rate section. Each
 * design-gate link selects one still state (`pending`, `paid`,
 * `shadow-upcoming`, `included`, `rollout`, `unavailable`) without touching a
 * backend.
 */
export function SandboxComputeRateFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  const fixture = CASES[active];
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('agentChat.environment.sandbox')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <SandboxComputeRateView instance="standard-3" policy={fixture.policy} rate={fixture.rate} />
      </DetailScreenScrollView>
    </View>
  );
}
