/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { type AIAdoptionTimeseries, buildAIAdoptionChartData } from './ai-adoption-data';
import { AIAdoptionMetricSheet } from './ai-adoption-metric-sheet';
import { AIAdoptionView } from './ai-adoption-section';

const STATES = [
  'loading',
  'empty',
  'new-org',
  'error',
  'unavailable',
  'timeline',
  'distribution',
  'metric-sheet',
] as const;
type FixtureState = (typeof STATES)[number];

const FIXTURE_ERROR = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } };

function point(
  day: string,
  ...[frequency, depth, coverage]: [number | null, number | null, number | null]
): AIAdoptionTimeseries['timeseries'][number] {
  return { datetime: `${day}T00:00:00.000Z`, frequency, depth, coverage };
}

const TIMELINE_DATA: AIAdoptionTimeseries = {
  timeseries: [
    point('2026-12-01', 18, 22.5, 7),
    point('2026-12-02', 22, 26.4, 9.2),
    point('2026-12-03', null, null, null),
    point('2026-12-04', 25.6, 29.8, 11.4),
    point('2026-12-05', 24, 31.2, 12),
    point('2026-12-06', 27.2, 32.4, 13.1),
    point('2026-12-07', 28.8, 34.6, 14.2),
    point('2026-12-08', 30.4, 36.1, 15.5),
    point('2026-12-09', null, null, null),
  ],
  weeklyTrends: {
    frequency: { change: 8.2, trend: 'up' },
    depth: { change: -2.4, trend: 'down' },
    coverage: { change: 0.4, trend: 'neutral' },
    total: { change: 5.6, trend: 'up' },
  },
  userScores: [
    { frequency: 12.4, depth: 18.2, coverage: 6.1, total: 36.7 },
    { frequency: 13.1, depth: 17.8, coverage: 6.4, total: 37.3 },
    { frequency: 12.8, depth: 18.1, coverage: 6, total: 36.9 },
    { frequency: 24.6, depth: 27.8, coverage: 12.4, total: 64.8 },
    { frequency: 28.2, depth: 30.1, coverage: 14.2, total: 72.5 },
    { frequency: 31.8, depth: 34.4, coverage: 15.6, total: 81.8 },
    { frequency: 34.2, depth: 37.6, coverage: 17.1, total: 88.9 },
  ],
  isNewOrganization: false,
  unavailable: false,
};

const EMPTY_DATA: AIAdoptionTimeseries = {
  timeseries: [point('2026-12-01', null, null, null), point('2026-12-02', null, null, null)],
  weeklyTrends: null,
  userScores: [],
  isNewOrganization: false,
  unavailable: false,
};

const NEW_ORG_DATA: AIAdoptionTimeseries = {
  timeseries: [],
  weeklyTrends: null,
  userScores: [],
  isNewOrganization: true,
  unavailable: false,
};

const UNAVAILABLE_DATA: AIAdoptionTimeseries = {
  timeseries: [],
  weeklyTrends: null,
  userScores: [],
  isNewOrganization: false,
  unavailable: true,
};

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'timeline';
}

function fixtureData(active: FixtureState): AIAdoptionTimeseries | undefined {
  if (active === 'loading' || active === 'error') {
    return undefined;
  }
  if (active === 'empty') {
    return EMPTY_DATA;
  }
  if (active === 'new-org') {
    return NEW_ORG_DATA;
  }
  if (active === 'unavailable') {
    return UNAVAILABLE_DATA;
  }
  return TIMELINE_DATA;
}

function fixtureTab(active: FixtureState): 'timeline' | 'distribution' {
  return active === 'distribution' ? 'distribution' : 'timeline';
}

const TIMELINE_DAYS = buildAIAdoptionChartData(TIMELINE_DATA.timeseries);

/**
 * Development-only renderer for the AI adoption report. Each design-gate link
 * selects one still state without touching a backend.
 */
export function AIAdoptionFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('usage.aiAdoption.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <AIAdoptionView
          data={fixtureData(active)}
          error={active === 'error' ? FIXTURE_ERROR : null}
          isFetching={false}
          onRetry={() => undefined}
          initialTab={fixtureTab(active)}
        />
      </DetailScreenScrollView>
      {active === 'metric-sheet' && (
        <AIAdoptionMetricSheet metric="frequency" days={TIMELINE_DAYS} onClose={() => undefined} />
      )}
    </View>
  );
}
