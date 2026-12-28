/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, httpLink } from '@trpc/client';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useMemo, useState } from 'react';

import { EnvironmentsListScreen } from '@/components/cloud-environments/environments-list-screen';
import { TRPCProvider } from '@/lib/trpc';

// In a development build, open dev/cloud-environments-fixture/<state> through
// the app's link scheme, where <state> is `loading`, `empty`, `error` or
// `happy`. The production screen answers every state without a backend: the
// fixture serves v1 and v2 environment rows from `listAll`, keeps a pending
// response for the skeleton state, and rejects for the retryable error state.

type RouterOutputs = inferRouterOutputs<MobileRouter>;
type CloudEnvironmentRows = RouterOutputs['cloudEnvironments']['listAll'];

const FIXTURE_STATES = ['loading', 'empty', 'error', 'happy'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const ENVIRONMENTS: CloudEnvironmentRows = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'Primary workspace',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    plainVarCount: 2,
    secretCount: 1,
    commandCount: 1,
    configurationRevision: 3,
    sandboxAllocation: null,
    platform: 'github',
    repoFullName: 'acme/widgets',
    gitlabCloneUrl: null,
    bitbucketWorkspaceUuid: null,
    bitbucketRepositoryUuid: null,
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    name: 'Multi-repository workspace',
    createdAt: '2026-02-01T00:00:00.000Z',
    updatedAt: '2026-02-02T00:00:00.000Z',
    plainVarCount: 1,
    secretCount: 2,
    commandCount: 0,
    configurationRevision: 1,
    sandboxAllocation: null,
    repositories: [
      { platform: 'github', repoFullName: 'acme/api' },
      {
        platform: 'gitlab',
        repoFullName: 'acme/web',
        gitlabCloneUrl: 'https://gitlab.example.com/acme/web.git',
      },
    ],
  },
];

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
        url: 'http://cloud-environments-fixture.invalid/api/trpc',
        fetch: async (input, init) => {
          await Promise.resolve();
          const url = input instanceof Request ? input.url : input.toString();
          if (init?.method !== 'GET') {
            throw new Error('Cloud environments fixture does not allow writes');
          }
          if (url.includes('/organizations.list')) {
            return fixtureResponse([]);
          }
          if (!url.includes('/cloudEnvironments.listAll')) {
            throw new Error(`Read not provided by cloud environments fixture: ${url}`);
          }
          if (state === 'loading') {
            return new Promise<Response>(() => {
              // The loading state stays pending while the design gate records the skeleton rows.
            });
          }
          if (state === 'error') {
            throw new Error('Read failed');
          }
          return fixtureResponse(state === 'happy' ? ENVIRONMENTS : []);
        },
      }),
    ],
  });
}

function CloudEnvironmentsFixture({ state }: { state: FixtureState }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity } },
      })
  );
  const trpcClient = useMemo(() => createFixtureClient(state), [state]);
  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <EnvironmentsListScreen />
      </TRPCProvider>
    </QueryClientProvider>
  );
}

export default function CloudEnvironmentsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: FixtureState = isFixtureState(state) ? state : 'happy';
  return <CloudEnvironmentsFixture key={fixtureState} state={fixtureState} />;
}
