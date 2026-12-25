/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { UsageBreakdownList } from './usage-breakdown-list';
import { projectDisplayLabels } from './usage-project-labels';

const STATES = ['happy', 'loading', 'empty', 'error'] as const;
type FixtureState = (typeof STATES)[number];

const FIXTURE_ERROR = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } };

const PROJECT_VALUES = [
  'handbook',
  'Auto-routing benchmarks / org/shared/00000000-0000-4000-8000-000000000001',
  'Auto-routing benchmarks / org/shared/00000000-0000-4000-8000-000000000002',
  '',
] as const;

const PROJECT_COSTS = [4_200_000, 1_800_000, 900_000, 300_000] as const;
const PROJECT_PERCENTAGES = [58.3, 25, 12.5, 4.2] as const;

const USER_ENTRIES = [
  { key: 'user-fixture-1', label: 'ada@example.com', value: 3_600_000, percentage: 60 },
  { key: 'user-fixture-2', label: 'grace@example.com', value: 2_400_000, percentage: 40 },
] as const;

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function fixtureEntries<T>(active: FixtureState, happy: readonly T[]): readonly T[] | undefined {
  if (active === 'loading' || active === 'error') {
    return undefined;
  }
  return active === 'empty' ? [] : happy;
}

/**
 * Development-only renderer for the usage ranking breakdowns. Each design-gate
 * link selects one still state (`happy`, `loading`, `empty`, `error`) without
 * touching a backend.
 */
export function UsageRankingsFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  const projectLabels = projectDisplayLabels(PROJECT_VALUES, t('usage.unattributedProject'));
  const projectEntries = PROJECT_VALUES.map((key, index) => ({
    key,
    label: projectLabels.get(key) ?? key,
    value: PROJECT_COSTS[index] ?? 0,
    percentage: PROJECT_PERCENTAGES[index] ?? 0,
  }));
  const entries = fixtureEntries(active, projectEntries);
  const userEntries = fixtureEntries(active, USER_ENTRIES);
  const error = active === 'error' ? FIXTURE_ERROR : null;
  const isFetching = active === 'loading';

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('usage.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <View className="gap-6">
          <UsageBreakdownList
            title={t('usage.topProjects')}
            entries={entries}
            error={error}
            isFetching={isFetching}
            onRetry={() => undefined}
          />
          <UsageBreakdownList
            title={t('usage.topUsers')}
            entries={userEntries}
            error={error}
            isFetching={isFetching}
            onRetry={() => undefined}
          />
        </View>
      </DetailScreenScrollView>
    </View>
  );
}
