/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, httpLink } from '@trpc/client';
import { useState } from 'react';
import { View } from 'react-native';

import { DismissFindingScreen } from '@/components/security-agent/dismiss-finding-screen';
import { type SecurityFinding } from '@/lib/security-agent';
import { TabBarLabelContext } from '@/lib/tab-bar-clearance';
import { TRPCProvider } from '@/lib/trpc';

const STATES = ['prefilled', 'triage', 'empty'] as const;
type FixtureState = (typeof STATES)[number];

const FINDING_ID = 'security-agent-dismiss-fixture';

const FINDING_BASE = {
  id: FINDING_ID,
  status: 'open',
  title: 'ReDoS in payments SDK',
  repo_full_name: 'acme/payments-sdk',
  package_name: 'payments-sdk',
  package_ecosystem: 'npm',
};

const ANALYSES = {
  prefilled: {
    analyzedAt: '2026-06-16T12:05:00.000Z',
    sandboxAnalysis: {
      isExploitable: false,
      exploitabilityReasoning: 'No vulnerable code path is reachable in this repository.',
      usageLocations: [],
      suggestedFix: 'No change needed.',
      suggestedAction: 'open_pr',
      summary: 'Dependency is not used by application code.',
      rawMarkdown: 'Analysis details',
      analysisAt: '2026-06-16T12:05:00.000Z',
    },
  },
  triage: {
    analyzedAt: '2026-06-16T12:00:00.000Z',
    triage: {
      needsSandboxAnalysis: false,
      needsSandboxReasoning: 'Package is only used by an inactive development tool.',
      suggestedAction: 'dismiss',
      confidence: 'high',
      triageAt: '2026-06-16T12:00:00.000Z',
    },
  },
} satisfies Record<Exclude<FixtureState, 'empty'>, SecurityFinding['analysis']>;

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'prefilled';
}

function findingForState(state: FixtureState) {
  return state === 'empty' ? FINDING_BASE : { ...FINDING_BASE, analysis: ANALYSES[state] };
}

function fixtureResponse(data: unknown): Response {
  // eslint-disable-next-line unicorn/prefer-response-static-json -- React Native's fetch polyfill has no static Response.json.
  return new Response(JSON.stringify({ result: { data } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function createFixtureClient(state: FixtureState) {
  return createTRPCClient<MobileRouter>({
    links: [
      httpLink({
        url: 'http://security-agent-dismiss-fixture.invalid/api/trpc',
        fetch: async input => {
          await Promise.resolve();
          const url = input instanceof Request ? input.url : input.toString();
          if (url.includes('/user.getMe')) {
            return fixtureResponse(null);
          }
          if (url.includes('/securityAgent.getFinding')) {
            return fixtureResponse(findingForState(state));
          }
          throw new Error('Read not provided by the security agent dismiss fixture');
        },
      }),
    ],
  });
}

/**
 * Development-only renderer for the Security Agent dismiss-finding sheet. Each
 * design-gate link selects one still state (`prefilled`, `triage`, `empty`)
 * through an isolated cache and fake read boundary, without an account or
 * stored draft.
 */
export function DismissFindingFixture({ state }: Readonly<{ state?: string }>) {
  const active = normalizeState(state);
  return <DismissFindingFixtureBody key={active} state={active} />;
}

function DismissFindingFixtureBody({ state }: Readonly<{ state: FixtureState }>) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity, networkMode: 'always' } },
      })
  );
  const [client] = useState(() => createFixtureClient(state));

  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={client} queryClient={queryClient}>
        <TabBarLabelContext value={null}>
          <View className="flex-1 bg-background">
            <DismissFindingScreen scope="personal" findingId={FINDING_ID} />
          </View>
        </TabBarLabelContext>
      </TRPCProvider>
    </QueryClientProvider>
  );
}
