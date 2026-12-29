/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { type UsageBenchmarkCharges } from '@/lib/hooks/use-usage-analytics';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { BenchmarkChargesSection } from './benchmark-charges-section';

const STATES = ['happy', 'loading', 'empty', 'error'] as const;
type FixtureState = (typeof STATES)[number];

const FIXTURE_ERROR = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } };

const HAPPY_CHARGES: UsageBenchmarkCharges = {
  status: 'ok',
  totalCostMicrodollars: 1_480_000,
  totalRequestCount: 37,
  hasMorePools: false,
  pools: [
    {
      projectId: 'Auto-routing benchmarks / user/faq-bot/00000000-0000-4000-8000-000000000001',
      poolSlug: 'faq-bot',
      routerId: '00000000-0000-4000-8000-000000000001',
      poolScope: 'user',
      costMicrodollars: 1_240_000,
      requestCount: 25,
      models: [
        {
          model: 'anthropic/claude-sonnet-4',
          costMicrodollars: 900_000,
          requestCount: 15,
        },
        {
          model: 'openai/gpt-5',
          costMicrodollars: 240_000,
          requestCount: 6,
        },
      ],
      otherModelsCostMicrodollars: 100_000,
      otherModelsRequestCount: 4,
    },
    {
      projectId: 'Auto-routing benchmarks / org/faq-bot/00000000-0000-4000-8000-000000000002',
      poolSlug: 'faq-bot',
      routerId: '00000000-0000-4000-8000-000000000002',
      poolScope: 'org',
      costMicrodollars: 240_000,
      requestCount: 12,
      models: [
        {
          model: 'google/gemini-3-pro',
          costMicrodollars: 240_000,
          requestCount: 12,
        },
      ],
      otherModelsCostMicrodollars: 0,
      otherModelsRequestCount: 0,
    },
  ],
};

const EMPTY_CHARGES: UsageBenchmarkCharges = {
  status: 'empty',
  totalCostMicrodollars: 0,
  totalRequestCount: 0,
  hasMorePools: false,
  pools: [],
};

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function fixtureCharges(active: FixtureState): UsageBenchmarkCharges | undefined {
  if (active === 'happy') {
    return HAPPY_CHARGES;
  }
  if (active === 'empty') {
    return EMPTY_CHARGES;
  }
  return undefined;
}

/**
 * Development-only renderer for the benchmark charges section. Each design-gate
 * link selects one still state (`happy`, `loading`, `empty`, `error`) without a
 * backend.
 */
export function BenchmarkChargesFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('usage.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <BenchmarkChargesSection
          data={fixtureCharges(active)}
          error={active === 'error' ? FIXTURE_ERROR : null}
          loading={active === 'loading'}
          isRetrying={false}
          onRetry={() => undefined}
        />
      </DetailScreenScrollView>
    </View>
  );
}
