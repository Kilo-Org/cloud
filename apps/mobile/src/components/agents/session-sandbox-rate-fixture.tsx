/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  type SandboxComputePolicyStatus,
  type SandboxComputeRate,
} from '@/lib/cloud-environments/sandbox-status-copy';

import { SessionSandboxComputeRateView } from './session-sandbox-section';

const STATES = ['loading', 'paid', 'upcoming', 'rollout', 'included', 'unavailable'] as const;
type FixtureState = (typeof STATES)[number];

type FixtureData = Readonly<{
  policy: SandboxComputePolicyStatus | undefined;
  rates: readonly (SandboxComputeRate & { instance: 'standard-3' })[] | undefined;
}>;

const PAID_RATE: SandboxComputeRate & { instance: 'standard-3' } = {
  instance: 'standard-3',
  hourlyUsd: 0.18,
  available: true,
};

const UNAVAILABLE_RATE: SandboxComputeRate & { instance: 'standard-3' } = {
  instance: 'standard-3',
  hourlyUsd: 0.18,
  available: false,
};

const FIXTURES = {
  loading: { policy: undefined, rates: undefined },
  paid: {
    policy: { policy: 'charged', admitted: true, billingMode: 'paid' },
    rates: [PAID_RATE],
  },
  upcoming: {
    policy: { billingMode: 'shadow' },
    rates: [PAID_RATE],
  },
  rollout: {
    policy: { policy: 'shadow', admitted: true, billingMode: 'shadow' },
    rates: undefined,
  },
  included: {
    policy: { policy: 'exempt', admitted: true, billingMode: 'paid' },
    rates: undefined,
  },
  unavailable: {
    policy: { policy: 'charged', admitted: true, billingMode: 'paid' },
    rates: [UNAVAILABLE_RATE],
  },
} satisfies Record<FixtureState, FixtureData>;

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'paid';
}

/**
 * Development-only renderer for the next-start sandbox compute rate. Each
 * design-gate link selects one still state (`loading`, `paid`, `upcoming`,
 * `rollout`, `included`, `unavailable`) without touching a backend.
 */
export function SessionSandboxRateFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  const data = FIXTURES[active];
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('agentChat.environment.sandbox')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <SessionSandboxComputeRateView
          instance="standard-3"
          policy={data.policy}
          rates={data.rates}
        />
      </DetailScreenScrollView>
    </View>
  );
}
