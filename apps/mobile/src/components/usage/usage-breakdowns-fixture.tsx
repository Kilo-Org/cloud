/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { UsageBreakdownList } from './usage-breakdown-list';
import { projectDisplayLabels } from '@kilocode/app-shared/utils';
import { UsageSummarySkeleton, UsageSummaryTiles } from './usage-summary-tiles';

const STATES = ['happy', 'loading', 'empty', 'error'] as const;
type FixtureState = (typeof STATES)[number];

type FixtureEntry = {
  key: string;
  label: string;
  value: number;
  percentage: number;
};

const FIXTURE_ERROR = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } };

const PROJECT_ROUTER_ID = '00000000-0000-4000-8000-000000000001';
const PROJECT_UNATTRIBUTED = '';
const PROJECT_HANDBOOK = 'handbook';
const PROJECT_BENCHMARK = `Auto-routing benchmarks / org/my-pool/${PROJECT_ROUTER_ID}`;
const PROJECT_IDS = [PROJECT_UNATTRIBUTED, PROJECT_HANDBOOK, PROJECT_BENCHMARK] as const;

const MODEL_ENTRIES: readonly FixtureEntry[] = [
  {
    key: 'anthropic/claude-sonnet-4',
    label: 'anthropic/claude-sonnet-4',
    value: 3_200_000,
    percentage: 61,
  },
  { key: 'openai/gpt-5', label: 'openai/gpt-5', value: 2_100_000, percentage: 39 },
];

const FEATURE_ENTRIES: readonly FixtureEntry[] = [
  { key: 'code-review', label: 'code-review', value: 3_100_000, percentage: 59 },
  { key: 'slack', label: 'slack', value: 2_200_000, percentage: 41 },
];

const PROJECT_ENTRIES: readonly FixtureEntry[] = [
  { key: PROJECT_UNATTRIBUTED, label: PROJECT_UNATTRIBUTED, value: 2_600_000, percentage: 49 },
  { key: PROJECT_HANDBOOK, label: PROJECT_HANDBOOK, value: 1_700_000, percentage: 32 },
  { key: PROJECT_BENCHMARK, label: PROJECT_BENCHMARK, value: 1_000_000, percentage: 19 },
];

const USER_ENTRIES: readonly FixtureEntry[] = [
  { key: 'user-fixture-1', label: 'ada@example.com', value: 3_500_000, percentage: 66 },
  { key: 'user-fixture-2', label: 'Grace Hopper', value: 1_800_000, percentage: 34 },
];

const FIXTURE_SUMMARY = {
  costMicrodollars: 5_300_000,
  requestCount: 1842,
  totalTokens: 1_240_000,
  inputTokens: 980_000,
  outputTokens: 260_000,
  costPerRequest: 2877,
  distinctUsers: 7,
  distinctBots: 2,
};

const NO_ENTRIES: readonly FixtureEntry[] = [];

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function fixtureEntries(
  active: FixtureState,
  populated: readonly FixtureEntry[]
): readonly FixtureEntry[] {
  return active === 'happy' ? populated : NO_ENTRIES;
}

/**
 * Development-only renderer for the usage breakdown sections. Each design-gate
 * link selects one still state (`happy`, `loading`, `empty`, `error`) without
 * touching a backend.
 */
export function UsageBreakdownsFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  const loading = active === 'loading';
  const error = active === 'error' ? FIXTURE_ERROR : null;
  const emptyTitle = t('usage.emptyTitle');
  const projectLabels = projectDisplayLabels(PROJECT_IDS, t('usage.unattributed'));

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('usage.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <View className="gap-6">
          {active === 'loading' && <UsageSummarySkeleton showActiveUsers />}
          {active === 'happy' && <UsageSummaryTiles summary={FIXTURE_SUMMARY} showActiveUsers />}
          <UsageBreakdownList
            title={t('usage.topModels')}
            entries={fixtureEntries(active, MODEL_ENTRIES)}
            loading={loading}
            error={error}
            emptyTitle={emptyTitle}
            onRetry={() => undefined}
          />
          <UsageBreakdownList
            title={t('usage.topFeatures')}
            entries={fixtureEntries(active, FEATURE_ENTRIES)}
            humanize
            loading={loading}
            error={error}
            emptyTitle={emptyTitle}
            onRetry={() => undefined}
          />
          <UsageBreakdownList
            title={t('usage.topProjects')}
            entries={fixtureEntries(active, PROJECT_ENTRIES)}
            labelFor={entry => projectLabels.get(entry.key) ?? entry.label}
            loading={loading}
            error={error}
            emptyTitle={emptyTitle}
            onRetry={() => undefined}
          />
          <UsageBreakdownList
            title={t('usage.topUsers')}
            entries={fixtureEntries(active, USER_ENTRIES)}
            loading={loading}
            error={error}
            emptyTitle={emptyTitle}
            onRetry={() => undefined}
          />
        </View>
      </DetailScreenScrollView>
    </View>
  );
}
