import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { OrgKiloPassBillingSection } from '@/components/organization/billing-screen';
import {
  type OrgKiloPassSummary,
  type OrgKiloPassSummaryTerms,
} from '@/components/organization/org-kilo-pass-row-state';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = [
  'monthly',
  'yearly',
  'canceling',
  'condition',
  'ended',
  'empty',
  'loading',
  'error',
] as const;

type OrgKiloPassFixtureState = (typeof FIXTURE_STATES)[number];

function isOrgKiloPassFixtureState(value: string | undefined): value is OrgKiloPassFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const FIXTURE_TERMS: OrgKiloPassSummaryTerms = {
  tier: 'tier_49',
  tierName: 'Pro',
  pricePerPassUsd: 49,
  baseCreditsPerPassUsd: 49,
  bonusCreditsPerPassUsd: 0,
  unlockSpendPerPassUsd: 100,
  bonusMode: 'after_base',
};

const FIXTURE_AGREEMENT = {
  tier: 'tier_49' as const,
  cadence: 'monthly' as const,
  paidSeatCount: 8,
  planVersion: 1,
  paidThrough: '2027-03-01T00:00:00+00:00',
  terms: FIXTURE_TERMS,
};

function fixtureSummary(state: OrgKiloPassFixtureState): OrgKiloPassSummary | undefined {
  if (state === 'loading' || state === 'error') {
    return undefined;
  }
  if (state === 'empty') {
    return {
      state: 'unavailable',
      commercialState: null,
      processingCondition: null,
      agreement: null,
    };
  }
  if (state === 'yearly') {
    return {
      state: 'active',
      commercialState: 'active',
      processingCondition: 'ready',
      agreement: {
        ...FIXTURE_AGREEMENT,
        cadence: 'yearly',
        terms: { ...FIXTURE_TERMS, bonusCreditsPerPassUsd: 10 },
      },
    };
  }
  if (state === 'canceling') {
    return {
      state: 'cancel_at_period_end',
      commercialState: 'cancel_at_period_end',
      processingCondition: 'ready',
      agreement: FIXTURE_AGREEMENT,
    };
  }
  if (state === 'condition') {
    return {
      state: 'active',
      commercialState: 'active',
      processingCondition: 'blocked',
      agreement: FIXTURE_AGREEMENT,
    };
  }
  if (state === 'ended') {
    return {
      state: 'ended',
      commercialState: 'ended',
      processingCondition: 'ready',
      agreement: { ...FIXTURE_AGREEMENT, paidThrough: null },
    };
  }
  return {
    state: 'active',
    commercialState: 'active',
    processingCondition: 'ready',
    agreement: FIXTURE_AGREEMENT,
  };
}

/**
 * Development-only route for the design gate: the organization Kilo Pass
 * billing readout against fixed answers. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the path
 * outright so the fixture is never reachable while signed out.
 */
export default function OrgKiloPassFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState: OrgKiloPassFixtureState = isOrgKiloPassFixtureState(state)
    ? state
    : 'monthly';

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organization.billing.title')} />
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <OrgKiloPassBillingSection
          data={fixtureSummary(fixtureState)}
          isError={fixtureState === 'error'}
          onRetry={() => undefined}
        />
      </TabScreenScrollView>
    </View>
  );
}
