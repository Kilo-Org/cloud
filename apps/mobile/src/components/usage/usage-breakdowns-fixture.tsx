/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { UsageBreakdownList } from './usage-breakdown-list';
import { projectDisplayLabels } from './usage-format';

const STATES = ['happy', 'loading', 'empty', 'error'] as const;
type FixtureState = (typeof STATES)[number];

const FIXTURE_ERROR = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } };

const MODEL_ENTRIES = [
  {
    key: 'anthropic/claude-sonnet-4',
    label: 'anthropic/claude-sonnet-4',
    value: 12_000_000,
    percentage: 60,
  },
  { key: 'openai/gpt-5', label: 'openai/gpt-5', value: 8_000_000, percentage: 40 },
] as const;

const FEATURE_ENTRIES = [
  { key: 'code-review', label: 'code-review', value: 11_000_000, percentage: 55 },
  { key: 'slack', label: 'slack', value: 9_000_000, percentage: 45 },
] as const;

const PROJECT_KEYS = [
  'Auto-routing benchmarks / org/shared/00000000-0000-4000-8000-000000000001',
  'Auto-routing benchmarks / org/shared/00000000-0000-4000-8000-000000000002',
  'Auto-routing benchmarks / user/solo/00000000-0000-4000-8000-000000000003',
  'handbook',
  '',
] as const;

const PROJECT_VALUES = [13_000_000, 5_000_000, 2_000_000, 6_000_000, 1_000_000] as const;
const PROJECT_PERCENTAGES = [48, 18, 7, 22, 5] as const;

const USER_ENTRIES = [
  { key: 'user-fixture-1', label: 'user1@example.test', value: 14_000_000, percentage: 70 },
  { key: 'user-fixture-2', label: 'user2@example.test', value: 6_000_000, percentage: 30 },
] as const;

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function fixtureEntries<T>(
  populated: readonly T[],
  isLoading: boolean,
  isEmpty: boolean
): readonly T[] | undefined {
  if (isLoading) {
    return undefined;
  }
  return isEmpty ? [] : populated;
}

/**
 * Development-only renderer for the usage breakdown sections. Each design-gate
 * link selects one still state (`happy`, `loading`, `empty`, `error`) without
 * touching a backend.
 */
export function UsageBreakdownsFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  const isLoading = active === 'loading';
  const isEmpty = active === 'empty';
  const isError = active === 'error';
  const projectLabels = projectDisplayLabels(PROJECT_KEYS, t('usage.unattributedProject'));
  const projectEntries = PROJECT_KEYS.map((key, index) => ({
    key,
    label: projectLabels.get(key) ?? key,
    value: PROJECT_VALUES[index] ?? 0,
    percentage: PROJECT_PERCENTAGES[index] ?? 0,
  }));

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
            title={t('usage.topModels')}
            entries={fixtureEntries(MODEL_ENTRIES, isLoading, isEmpty)}
            isLoading={isLoading}
            error={isError ? FIXTURE_ERROR : null}
            onRetry={() => undefined}
          />
          <UsageBreakdownList
            title={t('usage.topFeatures')}
            entries={fixtureEntries(FEATURE_ENTRIES, isLoading, isEmpty)}
            isLoading={isLoading}
            humanize
          />
          <UsageBreakdownList
            title={t('usage.topProjects')}
            entries={fixtureEntries(projectEntries, isLoading, isEmpty)}
            isLoading={isLoading}
            labelEllipsizeMode="middle"
          />
          <UsageBreakdownList
            title={t('usage.topUsers')}
            entries={fixtureEntries(USER_ENTRIES, isLoading, isEmpty)}
            isLoading={isLoading}
          />
        </View>
      </DetailScreenScrollView>
    </View>
  );
}
