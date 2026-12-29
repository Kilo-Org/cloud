/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SeatSubscriptionContent } from '@/components/organization/seat-subscription-screen';
import { type OrgSeatSubscriptionDetail } from '@/components/organization/seat-subscription-model';
import { ScreenHeader } from '@/components/screen-header';

const FIXTURE_STATES = ['loading', 'empty', 'error', 'happy', 'scheduled'] as const;
type OrgSeatSubscriptionFixtureState = (typeof FIXTURE_STATES)[number];

const PERIOD_END_SECONDS = 1_767_225_600;

const HAPPY_SUBSCRIPTION: NonNullable<OrgSeatSubscriptionDetail['subscription']> = {
  status: 'active',
  cancel_at_period_end: false,
  current_period_end: PERIOD_END_SECONDS,
  schedule: null,
  items: {
    data: [
      {
        id: 'si_seats_fixture',
        quantity: 5,
        current_period_end: PERIOD_END_SECONDS,
        price: {
          product: 'prod_teams_fixture',
          unit_amount: 1800,
          recurring: { interval: 'month' },
        },
      },
      {
        id: 'si_pass_fixture',
        quantity: 5,
        current_period_end: PERIOD_END_SECONDS,
        price: {
          product: 'prod_kilo_pass_fixture',
          unit_amount: 4900,
          recurring: { interval: 'month' },
        },
      },
    ],
  },
};

const HAPPY_DATA: OrgSeatSubscriptionDetail = {
  subscription: HAPPY_SUBSCRIPTION,
  seatsUsed: 3,
  totalSeats: 5,
  nextSeatCount: null,
  nextSeatCountEffectiveAt: null,
  paidSeatItemId: 'si_seats_fixture',
};

const SCHEDULED_DATA: OrgSeatSubscriptionDetail = {
  ...HAPPY_DATA,
  subscription: { ...HAPPY_SUBSCRIPTION, schedule: 'sub_schedule_fixture' },
  nextSeatCount: 3,
  nextSeatCountEffectiveAt: '2026-11-01T00:00:00.000Z',
};

const EMPTY_DATA: OrgSeatSubscriptionDetail = {
  subscription: null,
  seatsUsed: 0,
  totalSeats: 0,
  nextSeatCount: null,
  nextSeatCountEffectiveAt: null,
  paidSeatItemId: null,
};

function isOrgSeatSubscriptionFixtureState(
  value: string | undefined
): value is OrgSeatSubscriptionFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

/**
 * Development-only route for the design gate: the organization seat
 * subscription details in loading, empty, error, happy and scheduled states.
 * A release build redirects to login so the fixture is never reachable.
 */
export default function OrgSeatSubscriptionFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const active = isOrgSeatSubscriptionFixtureState(state) ? state : 'happy';
  let data: OrgSeatSubscriptionDetail | undefined = undefined;
  if (active === 'happy') {
    data = HAPPY_DATA;
  } else if (active === 'scheduled') {
    data = SCHEDULED_DATA;
  } else if (active === 'empty') {
    data = EMPTY_DATA;
  }

  return (
    <View className="flex-1 bg-background" style={{ paddingBottom: insets.bottom }}>
      <ScreenHeader title={t('organization.billing.seatSubscription.title')} />
      <SeatSubscriptionContent
        planName={t('organization.hub.planTeams')}
        data={data}
        isPending={active === 'loading'}
        isError={active === 'error'}
        isFetching={false}
        onRetry={() => undefined}
      />
    </View>
  );
}
