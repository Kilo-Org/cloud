/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, httpLink } from '@trpc/client';
import { useMemo, useState } from 'react';

import { type KiloPassReferralRewardSummary } from '@/lib/kilo-pass/referrals';
import { TRPCProvider } from '@/lib/trpc';
import { KiloPassReferralsScreen } from './kilo-pass-referrals-screen';

export type KiloPassReferralsFixtureState = 'happy' | 'capped' | 'empty' | 'loading' | 'error';

const FIXTURE_STATES = ['happy', 'capped', 'empty', 'loading', 'error'] as const;

export function isKiloPassReferralsFixtureState(
  value: string | undefined
): value is KiloPassReferralsFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

type SubscriptionContext = NonNullable<KiloPassReferralRewardSummary['subscriptionContext']>;
type ReferralReward = KiloPassReferralRewardSummary['rewards'][number];
type ReferralRole = ReferralReward['role'];
type ReferralStatus = ReferralReward['status'];
type ReferralCadence = SubscriptionContext['cadence'];

const HAPPY_SUMMARY: KiloPassReferralRewardSummary = {
  subscriptionContext: {
    status: 'active',
    cadence: 'monthly' as ReferralCadence,
    cancelAtPeriodEnd: false,
  },
  totals: {
    totalRewards: 3,
    pendingRewards: 1,
    appliedRewards: 1,
    totalRewardAmountUsd: 58.5,
    pendingRewardAmountUsd: 24.5,
    appliedRewardAmountUsd: 24.5,
  },
  referrerCap: {
    grantedRewards: 2,
    limit: 5,
    reached: false,
  },
  rewards: [
    {
      id: 'referral-reward-fixture-applied',
      role: 'referrer' as ReferralRole,
      status: 'applied' as ReferralStatus,
      rewardAmountUsd: 24.5,
      earnedAt: '2026-10-05T12:00:00.000Z',
      appliedAt: '2026-11-05T12:00:00.000Z',
      expiresAt: null,
      sourceTier: 'tier_49',
      reviewReason: null,
    },
    {
      id: 'referral-reward-fixture-pending',
      role: 'referrer' as ReferralRole,
      status: 'earned' as ReferralStatus,
      rewardAmountUsd: 24.5,
      earnedAt: '2026-12-05T12:00:00.000Z',
      appliedAt: null,
      expiresAt: null,
      sourceTier: 'tier_49',
      reviewReason: null,
    },
    {
      id: 'referral-reward-fixture-expired',
      role: 'referee' as ReferralRole,
      status: 'expired' as ReferralStatus,
      rewardAmountUsd: 9.5,
      earnedAt: '2026-08-01T12:00:00.000Z',
      appliedAt: null,
      expiresAt: '2026-09-01T12:00:00.000Z',
      sourceTier: 'tier_19',
      reviewReason: null,
    },
  ],
};

const CAPPED_SUMMARY: KiloPassReferralRewardSummary = {
  ...HAPPY_SUMMARY,
  referrerCap: {
    grantedRewards: 5,
    limit: 5,
    reached: true,
  },
};

const EMPTY_SUMMARY: KiloPassReferralRewardSummary = {
  subscriptionContext: null,
  totals: {
    totalRewards: 0,
    pendingRewards: 0,
    appliedRewards: 0,
    totalRewardAmountUsd: 0,
    pendingRewardAmountUsd: 0,
    appliedRewardAmountUsd: 0,
  },
  referrerCap: {
    grantedRewards: 0,
    limit: 5,
    reached: false,
  },
  rewards: [],
};

function fixtureResponse(value: unknown): Response {
  // eslint-disable-next-line unicorn/prefer-response-static-json -- React Native's fetch polyfill has no static Response.json.
  return new Response(JSON.stringify({ result: { data: value } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function createFixtureClient(state: KiloPassReferralsFixtureState) {
  return createTRPCClient<MobileRouter>({
    links: [
      httpLink({
        url: 'http://kilo-pass-referrals-fixture.invalid/api/trpc',
        fetch: async (input, init) => {
          await Promise.resolve();
          const url = input instanceof Request ? input.url : input.toString();
          if (init?.method !== 'GET') {
            throw new Error('Kilo Pass referrals fixture does not allow writes');
          }
          if (!url.includes('/kiloPass.getReferralRewardSummary')) {
            throw new Error(`Read not provided by Kilo Pass referrals fixture: ${url}`);
          }
          if (state === 'loading') {
            return new Promise<Response>(() => {
              // The loading state stays pending while the design gate records the skeleton.
            });
          }
          if (state === 'error') {
            throw new Error('Fixture failure');
          }
          if (state === 'empty') {
            return fixtureResponse(EMPTY_SUMMARY);
          }
          if (state === 'capped') {
            return fixtureResponse(CAPPED_SUMMARY);
          }
          return fixtureResponse(HAPPY_SUMMARY);
        },
      }),
    ],
  });
}

function KiloPassReferralsFixtureSession({
  state,
}: Readonly<{ state: KiloPassReferralsFixtureState }>) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
  );
  const trpcClient = useMemo(() => createFixtureClient(state), [state]);
  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <KiloPassReferralsScreen />
      </TRPCProvider>
    </QueryClientProvider>
  );
}

/**
 * Development-only renderer for the Kilo Pass referral rewards screen. Each
 * design-gate link selects one state (`happy`, `capped`, `empty`, `loading`,
 * `error`) against fixed tRPC answers without touching a backend.
 */
export function KiloPassReferralsFixture({
  state,
}: Readonly<{ state: KiloPassReferralsFixtureState }>) {
  return <KiloPassReferralsFixtureSession key={state} state={state} />;
}
