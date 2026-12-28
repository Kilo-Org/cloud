/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, httpLink } from '@trpc/client';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useMemo, useState } from 'react';

import { EnvironmentBuildRecoveryView } from '@/components/agents/environment-build-recovery-view';
import { SessionPageSheet } from '@/components/agents/session-page-sheet';
import { TRPCProvider } from '@/lib/trpc';

const FIXTURE_STATES = ['happy', 'loading', 'empty', 'error'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

type RouterOutputs = inferRouterOutputs<MobileRouter>;
type EnvironmentSummary = RouterOutputs['cloudEnvironments']['list'][number];
type EnvironmentBuildStatus = RouterOutputs['cloudEnvironments']['buildStatus'];

const ENVIRONMENT_ID = '00000000-0000-4000-8000-000000000011';
const BUILD_ID = '00000000-0000-4000-8000-000000000012';
const REPOSITORY = { platform: 'github', fullName: 'example/mobile-parity' } as const;

const ENVIRONMENT: EnvironmentSummary = {
  id: ENVIRONMENT_ID,
  name: 'Mobile parity lab',
  createdAt: '2026-01-01 00:00:00+00',
  updatedAt: '2026-01-01 00:00:00+00',
  plainVarCount: 0,
  secretCount: 0,
  commandCount: 1,
  configurationRevision: 1,
  sandboxAllocation: null,
  repositories: [{ platform: 'github', repoFullName: 'example/mobile-parity' }],
};

const BUILD_STATUS: EnvironmentBuildStatus = {
  environmentId: ENVIRONMENT_ID,
  supported: true,
  unsupportedReason: null,
  configurationRevision: 1,
  activeBuild: null,
  latestBuild: {
    buildId: BUILD_ID,
    revision: 1,
    trigger: 'session',
    state: 'failed',
    outcome: null,
    step: 'setup',
    failureReason: 'setup_failed',
    failureDetail: 'The setup command exited with status 1.',
    sourceCommit: null,
    sourceBranch: 'main',
    setupDurationMs: 1200,
    createdAt: 1_767_225_600_000,
    finishedAt: 1_767_225_610_000,
    cleanup: 'confirmed',
    logTruncated: false,
  },
  published: null,
  automaticBackoff: null,
  sessionPreparationBudgetMs: 600_000,
};

function fixtureResponse(value: unknown): Response {
  // eslint-disable-next-line unicorn/prefer-response-static-json -- React Native's fetch polyfill has no static Response.json.
  return new Response(JSON.stringify({ result: { data: value } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function createFixtureClient(state: FixtureState) {
  return createTRPCClient<MobileRouter>({
    links: [
      httpLink({
        url: 'http://environment-build-recovery-fixture.invalid/api/trpc',
        fetch: async (input, init) => {
          await Promise.resolve();
          const url = input instanceof Request ? input.url : input.toString();
          if (url.includes('/cloudEnvironments.list')) {
            if (state === 'loading') {
              return new Promise<Response>(() => {
                // The loading state stays pending while the design gate records the skeleton.
              });
            }
            if (state === 'error') {
              throw new Error('Fixture failure');
            }
            return fixtureResponse(state === 'empty' ? [] : [ENVIRONMENT]);
          }
          if (init?.method !== 'GET') {
            throw new Error('Environment build recovery fixture does not allow writes');
          }
          if (url.includes('/cloudEnvironments.buildStatus')) {
            return fixtureResponse(BUILD_STATUS);
          }
          if (url.includes('/cloudAgentSettings.canManage')) {
            return fixtureResponse({ canManage: true });
          }
          throw new Error(`Read not provided by environment build recovery fixture: ${url}`);
        },
      }),
    ],
  });
}

const noop = () => undefined;

function EnvironmentBuildRecoveryFixtureSession({ state }: { state: FixtureState }) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
  );
  const trpcClient = useMemo(() => createFixtureClient(state), [state]);
  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <SessionPageSheet visible onClose={noop} dismissible>
          <EnvironmentBuildRecoveryView
            environmentId={ENVIRONMENT_ID}
            organizationId={undefined}
            repository={REPOSITORY}
            onBack={noop}
            onClose={noop}
          />
        </SessionPageSheet>
      </TRPCProvider>
    </QueryClientProvider>
  );
}

/**
 * Development-only route for the design gate: the environment build recovery
 * view in its loading, empty, error and happy states. The development fixture
 * path in `src/app/+native-intent.tsx` maps to it, and a release build refuses
 * the path outright.
 */
export default function EnvironmentBuildRecoveryFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: FixtureState = isFixtureState(state) ? state : 'happy';
  return <EnvironmentBuildRecoveryFixtureSession key={fixtureState} state={fixtureState} />;
}
