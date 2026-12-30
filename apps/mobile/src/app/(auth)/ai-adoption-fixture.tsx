/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { type AIAdoptionTimeseries } from '@/components/usage/ai-adoption';
import { AIAdoptionView } from '@/components/usage/ai-adoption-section';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const STATES = ['loading', 'empty', 'error', 'unavailable', 'happy', 'distribution'] as const;
type FixtureState = (typeof STATES)[number];

const FIXTURE_DATA: AIAdoptionTimeseries = {
  timeseries: [
    { datetime: '2026-12-01T00:00:00.000Z', frequency: 24, depth: 18, coverage: 12 },
    { datetime: '2026-12-02T00:00:00.000Z', frequency: 30, depth: 22, coverage: 15 },
    { datetime: '2026-12-03T00:00:00.000Z', frequency: 28, depth: 26, coverage: 16 },
    { datetime: '2026-12-04T00:00:00.000Z', frequency: null, depth: null, coverage: null },
    { datetime: '2026-12-05T00:00:00.000Z', frequency: 34, depth: 28, coverage: 18 },
    { datetime: '2026-12-06T00:00:00.000Z', frequency: 38, depth: 30, coverage: 19 },
    { datetime: '2026-12-07T00:00:00.000Z', frequency: 32, depth: 27, coverage: 17 },
    { datetime: '2026-12-08T00:00:00.000Z', frequency: null, depth: null, coverage: null },
  ],
  weeklyTrends: {
    frequency: { change: 12.4, trend: 'up' },
    depth: { change: -3.1, trend: 'down' },
    coverage: { change: 0, trend: 'neutral' },
    total: { change: 5.2, trend: 'up' },
  },
  userScores: [
    { frequency: 36, depth: 31, coverage: 16, total: 83 },
    { frequency: 24, depth: 20, coverage: 12, total: 56 },
    { frequency: 12, depth: 9, coverage: 5, total: 26 },
    { frequency: 4, depth: 3, coverage: 1, total: 8 },
  ],
  isNewOrganization: false,
  unavailable: false,
};

const FIXTURE_EMPTY_DATA: AIAdoptionTimeseries = {
  timeseries: [],
  weeklyTrends: null,
  userScores: [],
  isNewOrganization: true,
  unavailable: false,
};

const FIXTURE_UNAVAILABLE_DATA: AIAdoptionTimeseries = {
  timeseries: [],
  weeklyTrends: null,
  userScores: [],
  isNewOrganization: false,
  unavailable: true,
};

const FIXTURE_ERROR = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } };

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function fixtureData(active: FixtureState): AIAdoptionTimeseries | undefined {
  switch (active) {
    case 'happy':
    case 'distribution': {
      return FIXTURE_DATA;
    }
    case 'empty': {
      return FIXTURE_EMPTY_DATA;
    }
    case 'unavailable': {
      return FIXTURE_UNAVAILABLE_DATA;
    }
    case 'loading':
    case 'error': {
      return undefined;
    }
    default: {
      return undefined;
    }
  }
}

/**
 * Development-only route for the design gate: the organization AI adoption
 * report in its loading, empty, error, unavailable, timeline and distribution
 * states.
 */
export default function AIAdoptionFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const active = normalizeState(state);
  const data = fixtureData(active);
  const error = active === 'error' ? FIXTURE_ERROR : null;

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('usage.orgTitle')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <AIAdoptionView
          key={active}
          data={data}
          error={error}
          isPending={active === 'loading'}
          isFetching={false}
          onRetry={() => undefined}
          initialView={active === 'distribution' ? 'distribution' : 'timeline'}
        />
      </DetailScreenScrollView>
    </View>
  );
}
