/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { View } from 'react-native';

import { type OrgKiloPassDetail } from '@/components/organization/org-kilo-pass-detail-model';
import { OrgKiloPassDetailView } from '@/components/organization/org-kilo-pass-detail-screen';
import { ROW_FRAME_CLASS } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';

export type OrgKiloPassDetailFixtureState =
  | 'loading'
  | 'active'
  | 'canceling'
  | 'failed'
  | 'ended'
  | 'child'
  | 'error';

const FIXTURE_STATES: readonly OrgKiloPassDetailFixtureState[] = [
  'loading',
  'active',
  'canceling',
  'failed',
  'ended',
  'child',
  'error',
];

export function isOrgKiloPassDetailFixtureState(
  value: string | undefined
): value is OrgKiloPassDetailFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const TERMS: OrgKiloPassDetail['terms'] = {
  tier: 'tier_49',
  tierName: 'Pro',
  pricePerPassUsd: 49,
  baseCreditsPerPassUsd: 49,
  bonusCreditsPerPassUsd: 19.6,
  unlockSpendPerPassUsd: 100,
  bonusMode: 'after_base',
};

const ACTIVE_DETAIL: OrgKiloPassDetail = {
  state: 'active',
  commercialState: 'active',
  processingCondition: 'ready',
  tier: 'tier_49',
  cadence: 'monthly',
  terms: TERMS,
  paidSeatCount: 3,
  nextPaidSeatCount: 3,
  planVersion: 1,
  paidThrough: '2026-02-01T00:00:00.000Z',
  currentWindow: {
    startsAt: '2026-01-01T00:00:00.000Z',
    endsAt: '2026-02-01T00:00:00.000Z',
  },
  nextWindowStartsAt: '2026-02-01T00:00:00.000Z',
  latestRun: {
    id: '00000000-0000-4000-8000-000000000004',
    state: 'succeeded',
    window: {
      startsAt: '2026-01-01T00:00:00.000Z',
      endsAt: '2026-02-01T00:00:00.000Z',
    },
    failureCode: null,
    attemptCount: 1,
  },
  currentAllocations: [
    {
      organizationId: '00000000-0000-4000-8000-000000000001',
      organizationName: 'Acme',
      passCount: 1,
      kind: 'parent',
      hasProratedCredits: false,
      baseCreditsMicrodollars: 49_000_000,
      qualifyingSpendMicrodollars: 25_000_000,
      unlockTargetMicrodollars: 100_000_000,
      bonusCreditsMicrodollars: 0,
      bonusState: 'locked',
    },
    {
      organizationId: '00000000-0000-4000-8000-000000000002',
      organizationName: 'Acme West',
      passCount: 2,
      kind: 'child',
      hasProratedCredits: false,
      baseCreditsMicrodollars: 98_000_000,
      qualifyingSpendMicrodollars: 45_000_000,
      unlockTargetMicrodollars: 200_000_000,
      bonusCreditsMicrodollars: 0,
      bonusState: 'locked',
    },
  ],
  nextAllocations: [
    {
      organizationId: '00000000-0000-4000-8000-000000000001',
      organizationName: 'Acme',
      passCount: 1,
      kind: 'parent',
    },
    {
      organizationId: '00000000-0000-4000-8000-000000000002',
      organizationName: 'Acme West',
      passCount: 2,
      kind: 'child',
    },
  ],
};

const CANCELING_DETAIL: OrgKiloPassDetail = {
  ...ACTIVE_DETAIL,
  state: 'cancel_at_period_end',
  commercialState: 'cancel_at_period_end',
};

const FAILED_DETAIL: OrgKiloPassDetail = {
  ...ACTIVE_DETAIL,
  state: 'failed',
  processingCondition: 'failed',
  latestRun: {
    id: '00000000-0000-4000-8000-000000000005',
    state: 'failed',
    window: {
      startsAt: '2026-01-01T00:00:00.000Z',
      endsAt: '2026-02-01T00:00:00.000Z',
    },
    failureCode: 'provider_error',
    attemptCount: 2,
  },
};

const ENDED_DETAIL: OrgKiloPassDetail = {
  ...ACTIVE_DETAIL,
  state: 'ended',
  commercialState: 'ended',
  paidThrough: '2026-01-01T00:00:00.000Z',
  currentWindow: null,
  nextWindowStartsAt: null,
  latestRun: null,
  currentAllocations: [],
  nextAllocations: [],
  nextPaidSeatCount: 3,
};

const DETAIL_BY_STATE = {
  active: ACTIVE_DETAIL,
  canceling: CANCELING_DETAIL,
  failed: FAILED_DETAIL,
  ended: ENDED_DETAIL,
} satisfies Record<
  Exclude<OrgKiloPassDetailFixtureState, 'loading' | 'child' | 'error'>,
  OrgKiloPassDetail
>;

const noop = () => undefined;

// A still placeholder for the design-gate capture: the production skeleton animates its
// shimmer forever, so a fixture that painted it would never settle for a sheet.
function StaticLoadingSkeleton() {
  return (
    <RowGroup>
      {Array.from({ length: 5 }, (_, index) => (
        <View key={index} className={ROW_FRAME_CLASS}>
          <View className="min-w-0 flex-1 gap-1">
            <View className="h-5 w-40 max-w-full rounded bg-muted-soft" />
          </View>
        </View>
      ))}
    </RowGroup>
  );
}

export function OrgKiloPassDetailFixture({
  state,
}: Readonly<{ state: OrgKiloPassDetailFixtureState }>) {
  if (state === 'loading') {
    return (
      <OrgKiloPassDetailView
        state={{ kind: 'loading' }}
        loadingSkeleton={<StaticLoadingSkeleton />}
      />
    );
  }
  if (state === 'child') {
    return <OrgKiloPassDetailView state={{ kind: 'child' }} />;
  }
  if (state === 'error') {
    return (
      <OrgKiloPassDetailView state={{ kind: 'error', isRetrying: false, handleRetry: noop }} />
    );
  }
  const data = DETAIL_BY_STATE[state];
  return (
    <OrgKiloPassDetailView
      state={{ kind: 'data', data }}
      onRequestCancel={noop}
      onRequestResume={noop}
      onRetryRun={noop}
    />
  );
}
