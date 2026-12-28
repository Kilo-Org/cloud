/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, httpLink } from '@trpc/client';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { type SessionComputeCharges, type SessionComputeRate } from '@/lib/session-compute-total';
import { TRPCProvider } from '@/lib/trpc';

import { SessionComputeSection } from './session-compute-section';

export type SessionComputeFixtureState =
  | 'no-usage'
  | 'no-charge'
  | 'charged'
  | 'charged-with-uncharged'
  | 'error';

const FIXTURE_STATES = [
  'no-usage',
  'no-charge',
  'charged',
  'charged-with-uncharged',
  'error',
] as const;

export function isSessionComputeFixtureState(
  value: string | undefined
): value is SessionComputeFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const RATES: SessionComputeRate[] = [
  {
    instance: 'standard-3',
    skuId: 'cloud-agent-containers-standard-3-2026-09',
    hourlyUsd: 7.2,
    available: true,
  },
  {
    instance: 'standard-4',
    skuId: 'cloud-agent-containers-standard-4-2026-09',
    hourlyUsd: 14.4,
    available: true,
  },
];

const NO_USAGE_CHARGES: SessionComputeCharges = {
  amountMicrodollars: 0,
  seconds: 0,
  scope: 'session',
  runs: [],
  earlierRuns: null,
};

const CHARGED_CHARGES: SessionComputeCharges = {
  amountMicrodollars: 2_400_000,
  seconds: 1200,
  scope: 'session',
  runs: [
    {
      startedAt: '2026-12-18T10:00:00.000Z',
      stoppedAt: '2026-12-18T10:20:00.000Z',
      running: false,
      instance: 'standard-3',
      rateCentsPerSecond: 0.2,
      seconds: 1200,
      amountMicrodollars: 2_400_000,
    },
  ],
  earlierRuns: null,
};

function chargesFor(state: Exclude<SessionComputeFixtureState, 'error'>): SessionComputeCharges {
  if (state === 'no-usage') {
    return NO_USAGE_CHARGES;
  }
  if (state === 'no-charge') {
    return { ...NO_USAGE_CHARGES, hasUnchargedUsage: true };
  }
  if (state === 'charged-with-uncharged') {
    return { ...CHARGED_CHARGES, hasUnchargedUsage: true };
  }
  return CHARGED_CHARGES;
}

function fixtureResponse(value: unknown): Response {
  // eslint-disable-next-line unicorn/prefer-response-static-json -- React Native's fetch polyfill has no static Response.json.
  return new Response(JSON.stringify({ result: { data: value } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function createFixtureClient() {
  return createTRPCClient<MobileRouter>({
    links: [
      httpLink({
        url: 'http://session-compute-fixture.invalid/api/trpc',
        fetch: async (input, init) => {
          await Promise.resolve();
          const url = input instanceof Request ? input.url : input.toString();
          if (init?.method !== 'GET') {
            throw new Error('Session compute fixture does not allow writes');
          }
          if (url.includes('/computeBilling.rates')) {
            return fixtureResponse(RATES);
          }
          throw new Error(`Read not provided by session compute fixture: ${url}`);
        },
      }),
    ],
  });
}

function SessionComputeFixtureView({
  state,
  charges,
}: Readonly<{
  state: SessionComputeFixtureState;
  charges: SessionComputeCharges | undefined;
}>) {
  const { t } = useTranslation();
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('cloudAgent.compute.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <SessionComputeSection
          charges={charges}
          isError={state === 'error'}
          onRetry={() => undefined}
        />
      </DetailScreenScrollView>
    </View>
  );
}

/**
 * Development-only renderer for the session compute section. Each design-gate
 * link selects one fixed state (`no-usage`, `no-charge`, `charged`,
 * `charged-with-uncharged`, `error`) against static compute rates without
 * touching a backend.
 */
export function SessionComputeFixture({ state }: Readonly<{ state: SessionComputeFixtureState }>) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
  );
  const trpcClient = useMemo(() => createFixtureClient(), []);
  const charges = state === 'error' ? undefined : chargesFor(state);
  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <SessionComputeFixtureView state={state} charges={charges} />
      </TRPCProvider>
    </QueryClientProvider>
  );
}
