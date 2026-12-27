/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { FolderOpen, Users } from '@/components/ui/icons';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { projectDisplayLabels } from './project-labels';
import { UsageBreakdownList } from './usage-breakdown-list';
import { buildUsageUserLabelMap } from './usage-filters';

const STATES = ['happy', 'loading', 'empty', 'error'] as const;
type FixtureState = (typeof STATES)[number];

const FIXTURE_ERROR = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } };

type BreakdownRow = Readonly<{
  key: string;
  label: string;
  value: number;
  percentage: number;
}>;

const BENCHMARK_FIRST =
  'Auto-routing benchmarks / org/handbook-bench/00000000-0000-4000-8000-000000000001';
const BENCHMARK_SECOND =
  'Auto-routing benchmarks / user/handbook-bench/00000000-0000-4000-8000-000000000002';
const MEMBER_WITH_EMAIL = '00000000-0000-4000-8000-000000000003';
const MEMBER_WITH_NAME = '00000000-0000-4000-8000-000000000004';
const UNRESOLVED_MEMBER = '00000000-0000-4000-8000-000000000005';

const PROJECT_ROWS: readonly BreakdownRow[] = [
  { key: 'handbook', label: 'handbook', value: 4_200_000, percentage: 35 },
  { key: BENCHMARK_FIRST, label: BENCHMARK_FIRST, value: 3_100_000, percentage: 26 },
  { key: BENCHMARK_SECOND, label: BENCHMARK_SECOND, value: 2_200_000, percentage: 18 },
  { key: '', label: '', value: 2_500_000, percentage: 21 },
];

const USER_ROWS: readonly BreakdownRow[] = [
  { key: MEMBER_WITH_EMAIL, label: '', value: 5_400_000, percentage: 55 },
  { key: MEMBER_WITH_NAME, label: '', value: 2_800_000, percentage: 28 },
  { key: UNRESOLVED_MEMBER, label: '', value: 1_700_000, percentage: 17 },
];

const ORG_MEMBERS = [
  { id: MEMBER_WITH_EMAIL, email: 'ada@example.com', name: 'Ada Lovelace', status: 'active' },
  { id: MEMBER_WITH_NAME, email: null, name: 'Grace Hopper', status: 'active' },
];

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

/**
 * Development-only renderer for the Top Projects and Top Users sections. Each
 * design-gate link selects one still state (`happy`, `loading`, `empty`,
 * `error`) without touching a backend.
 */
export function UsageSectionsFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  const templates = {
    unattributed: t('usage.projectLabels.unattributed'),
    benchmarkPool: t('usage.projectLabels.benchmarkPool'),
    benchmarkPoolDisambiguated: t('usage.projectLabels.benchmarkPoolDisambiguated'),
  };
  const projectLabels = projectDisplayLabels(
    PROJECT_ROWS.map(row => row.key),
    templates
  );
  const userLabels = buildUsageUserLabelMap(ORG_MEMBERS);
  const isLoading = active === 'loading';
  const error = active === 'error' ? FIXTURE_ERROR : null;
  const projectEntries =
    active === 'happy'
      ? PROJECT_ROWS.map(row => ({
          key: row.key,
          label: projectLabels.get(row.key) ?? row.key,
          value: row.value,
          percentage: row.percentage,
        }))
      : [];
  const userEntries =
    active === 'happy'
      ? USER_ROWS.map(row => ({
          key: row.key,
          label: userLabels.get(row.key) ?? row.key,
          value: row.value,
          percentage: row.percentage,
        }))
      : [];

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('usage.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <UsageBreakdownList
          title={t('usage.topProjects')}
          entries={projectEntries}
          isLoading={isLoading}
          error={error}
          onRetry={() => undefined}
          emptyTitle={t('usage.topProjectsEmpty')}
          emptyIcon={FolderOpen}
          labelLines={2}
        />
        <UsageBreakdownList
          title={t('usage.topUsers')}
          entries={userEntries}
          isLoading={isLoading}
          error={error}
          onRetry={() => undefined}
          emptyTitle={t('usage.topUsersEmpty')}
          emptyIcon={Users}
          labelLines={2}
        />
      </DetailScreenScrollView>
    </View>
  );
}
