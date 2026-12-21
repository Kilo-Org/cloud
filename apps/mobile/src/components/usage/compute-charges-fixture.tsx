/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { type ComputeCharges, type ComputeChargesGroupBy } from '@/lib/hooks/use-compute-charges';
import { type UsageScope } from '@/lib/hooks/use-usage-analytics';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { ComputeChargesView } from './compute-charges-section';

const STATES = ['happy', 'org', 'empty', 'loading', 'error'] as const;
type FixtureState = (typeof STATES)[number];

const PERSONAL_SCOPE: UsageScope = { kind: 'personal' };
const ORG_SCOPE: UsageScope = {
  kind: 'organization',
  organizationId: 'org-fixture',
  orgWide: true,
};

const PERSONAL_CHARGES: ComputeCharges = {
  rows: [
    {
      day: '2026-12-18',
      sessionId: null,
      memberId: null,
      memberName: null,
      skuId: 'cloud-agent-containers-standard-3-2026-09',
      skuName: 'Medium sandbox',
      rateCentsPerSecond: 0.2,
      seconds: 3720,
      amountMicrodollars: 7_440_000,
    },
    {
      day: '2026-12-17',
      sessionId: null,
      memberId: null,
      memberName: null,
      skuId: 'cloud-agent-containers-standard-4-2026-09',
      skuName: 'Large sandbox',
      rateCentsPerSecond: 0.4,
      seconds: 900,
      amountMicrodollars: 3_600_000,
    },
  ],
  hasMore: false,
  truncated: false,
  payer: { type: 'user', id: 'user-fixture' },
};

const ORG_CHARGES: ComputeCharges = {
  rows: [
    {
      day: '2026-12-18',
      sessionId: 'workspace_fixture_session_a',
      memberId: 'user-fixture-owner',
      memberName: 'Ada Lovelace',
      skuId: 'cloud-agent-containers-standard-4-2026-09',
      skuName: 'Large sandbox',
      rateCentsPerSecond: 0.4,
      seconds: 5400,
      amountMicrodollars: 21_600_000,
    },
    {
      day: '2026-12-17',
      sessionId: null,
      memberId: null,
      memberName: null,
      skuId: 'cloud-agent-containers-standard-3-2026-09',
      skuName: 'Medium sandbox',
      rateCentsPerSecond: 0.2,
      seconds: 1800,
      amountMicrodollars: 3_600_000,
    },
  ],
  hasMore: true,
  truncated: false,
  payer: { type: 'org', id: 'org-fixture' },
};

const EMPTY_CHARGES: ComputeCharges = {
  rows: [],
  hasMore: false,
  truncated: false,
  payer: { type: 'user', id: 'user-fixture' },
};

const FIXTURE_ERROR = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } };

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function fixtureCharges(active: FixtureState): ComputeCharges | undefined {
  if (active === 'happy') {
    return PERSONAL_CHARGES;
  }
  if (active === 'org') {
    return ORG_CHARGES;
  }
  if (active === 'empty') {
    return EMPTY_CHARGES;
  }
  return undefined;
}

/**
 * Development-only renderer for the compute charges view. Each design-gate
 * link selects one still state (`happy`, `org`, `empty`, `loading`, `error`)
 * so every layout and state can be measured without a backend.
 */
export function ComputeChargesFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  const [groupBy, setGroupBy] = useState<ComputeChargesGroupBy>(
    active === 'org' ? 'session' : 'day'
  );
  const [page, setPage] = useState(0);
  const scope = active === 'org' ? ORG_SCOPE : PERSONAL_SCOPE;
  const data = fixtureCharges(active);
  const error = active === 'error' ? FIXTURE_ERROR : null;

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('usage.compute.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <ComputeChargesView
          scope={scope}
          data={data}
          error={error}
          isFetching={false}
          groupBy={groupBy}
          page={page}
          onGroupByChange={value => {
            setGroupBy(value);
            setPage(0);
          }}
          onPrevious={() => {
            setPage(current => Math.max(0, current - 1));
          }}
          onNext={() => {
            setPage(current => current + 1);
          }}
          onRetry={() => undefined}
        />
      </DetailScreenScrollView>
    </View>
  );
}
