/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { LineChart } from '@/components/ui/icons';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Skeleton } from '@/components/ui/skeleton';
import { type UsageCostSource } from '@/lib/hooks/use-usage-analytics';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { UsageSummarySkeleton, UsageSummaryTiles } from './usage-summary-tiles';

const STATES = ['billed', 'market', 'loading', 'empty', 'error'] as const;
type FixtureState = (typeof STATES)[number];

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

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'billed';
}

function fixtureCostSource(active: FixtureState): UsageCostSource {
  return active === 'market' ? 'market' : 'cost';
}

/**
 * Development-only renderer for the usage cost basis selector and totals. Each
 * design-gate link selects one still state (`billed`, `market`, `loading`,
 * `empty`, `error`) without touching a backend.
 */
export function UsageCostBasisFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  const [costSource, setCostSource] = useState<UsageCostSource>(() => fixtureCostSource(active));
  const costBasisOptions = [
    { value: 'cost' as const, label: t('usage.costBasis.billed') },
    { value: 'market' as const, label: t('usage.costBasis.market') },
  ];

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('usage.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <View className="gap-6">
          <SegmentedControl
            options={costBasisOptions}
            value={costSource}
            onChange={setCostSource}
            accessibilityLabel={t('usage.costBasis.picker')}
          />
          {(active === 'billed' || active === 'market') && (
            <UsageSummaryTiles
              summary={FIXTURE_SUMMARY}
              showActiveUsers={false}
              costSource={costSource}
            />
          )}
          {active === 'loading' && (
            <View className="gap-6">
              <UsageSummarySkeleton showActiveUsers={false} />
              <Skeleton className="h-32 w-full rounded-lg bg-muted-soft" />
            </View>
          )}
          {active === 'empty' && (
            <EmptyState icon={LineChart} title={t('usage.emptyTitle')} placement="top" />
          )}
          {active === 'error' && <QueryError variant="server" placement="top" />}
        </View>
      </DetailScreenScrollView>
    </View>
  );
}
