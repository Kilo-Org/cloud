/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, httpLink } from '@trpc/client';
import { useMemo, useState } from 'react';

import { TRPCProvider } from '@/lib/trpc';
import { KiloPassReferralScreen } from './kilo-pass-referral-screen';

export type KiloPassReferralsFixtureState =
  | 'happy'
  | 'empty'
  | 'cap-reached'
  | 'ineligible'
  | 'loading'
  | 'error';

const FIXTURE_STATES = ['happy', 'empty', 'cap-reached', 'ineligible', 'loading', 'error'] as const;
const REFERRER_CAP_LIMIT = 5;

export function isKiloPassReferralsFixtureState(
  value: string | undefined
): value is KiloPassReferralsFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

type RouterOutputs = inferRouterOutputs<MobileRouter>;
type ReferralSummary = RouterOutputs['kiloPass']['getReferralRewardSummary'];
type ReferralReward = ReferralSummary['rewards'][number];
type SubscriptionContext = NonNullable<ReferralSummary['subscriptionContext']>;

const ACTIVE_CONTEXT: SubscriptionContext = {
  status: 'active',
  cadence: 'monthly' as SubscriptionContext['cadence'],
  cancelAtPeriodEnd: false,
};

const APPLIED_REWARD: ReferralReward = {
  id: 'referral-reward-fixture-applied',
  role: 'referrer' as ReferralReward['role'],
  status: 'applied' as ReferralReward['status'],
  rewardAmountUsd: 24.5,
  earnedAt: '2026-11-05T12:00:00.000Z',
  appliedAt: '2026-12-05T12:00:00.000Z',
  expiresAt: null,
  sourceTier: 'tier_49',
  reviewReason: null,
};

const PENDING_REWARD: ReferralReward = {
  id: 'referral-reward-fixture-pending',
  role: 'referee' as ReferralReward['role'],
  status: 'pending' as ReferralReward['status'],
  rewardAmountUsd: 24.5,
  earnedAt: '2026-12-10T12:00:00.000Z',
  appliedAt: null,
  expiresAt: '2027-06-10T12:00:00.000Z',
  sourceTier: 'tier_19',
  reviewReason: null,
};

function makeSummary(
  subscriptionContext: SubscriptionContext | null,
  rewards: ReferralReward[],
  grantedRewards: number
): ReferralSummary {
  const pending = rewards.filter(
    reward => reward.status === 'pending' || reward.status === 'earned'
  );
  const applied = rewards.filter(reward => reward.status === 'applied');
  const sum = (items: ReferralReward[]) =>
    items.reduce((total, reward) => total + reward.rewardAmountUsd, 0);
  return {
    subscriptionContext,
    totals: {
      totalRewards: rewards.length,
      pendingRewards: pending.length,
      appliedRewards: applied.length,
      totalRewardAmountUsd: sum(rewards),
      pendingRewardAmountUsd: sum(pending),
      appliedRewardAmountUsd: sum(applied),
    },
    referrerCap: {
      grantedRewards,
      limit: REFERRER_CAP_LIMIT,
      reached: grantedRewards >= REFERRER_CAP_LIMIT,
    },
    rewards,
  };
}

const SUMMARY_BY_STATE = {
  happy: makeSummary(ACTIVE_CONTEXT, [APPLIED_REWARD, PENDING_REWARD], 2),
  empty: makeSummary(ACTIVE_CONTEXT, [], 0),
  'cap-reached': makeSummary(ACTIVE_CONTEXT, [APPLIED_REWARD, PENDING_REWARD], REFERRER_CAP_LIMIT),
  ineligible: makeSummary(null, [], 0),
} satisfies Record<Exclude<KiloPassReferralsFixtureState, 'loading' | 'error'>, ReferralSummary>;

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
          if (url.includes('/kiloPass.getReferralRewardSummary')) {
            if (state === 'loading') {
              return new Promise<Response>(() => {
                // The loading state stays pending while the design gate records the skeleton.
              });
            }
            if (state === 'error') {
              throw new Error('Fixture failure');
            }
            return fixtureResponse(SUMMARY_BY_STATE[state]);
          }
          throw new Error(`Read not provided by Kilo Pass referrals fixture: ${url}`);
        },
      }),
    ],
  });
}

function KiloPassReferralsFixtureSession({ state }: { state: KiloPassReferralsFixtureState }) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
  );
  const trpcClient = useMemo(() => createFixtureClient(state), [state]);
  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <KiloPassReferralScreen />
      </TRPCProvider>
    </QueryClientProvider>
  );
}

/**
 * Development-only renderer for the Kilo Pass referral rewards screen. Each
 * design-gate link selects one state (`happy`, `empty`, `cap-reached`,
 * `ineligible`, `loading`, `error`) against fixed tRPC answers without touching
 * a backend.
 */
export function KiloPassReferralsFixture({
  state,
}: Readonly<{ state: KiloPassReferralsFixtureState }>) {
  return <KiloPassReferralsFixtureSession key={state} state={state} />;
}
