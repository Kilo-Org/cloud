/* eslint-disable no-literal-copy/no-literal-copy -- Development-only GitHub identity fixture; its states never ship. */
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { MutationCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, httpLink } from '@trpc/client';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';

import { GitHubIdentityScreen } from '@/components/integrations/github-identity-screen';
import { type GitHubIdentityAuthorization } from '@/lib/integrations/github-identity';
import { TRPCProvider } from '@/lib/trpc';

const FIXTURE_STATES = ['connected', 'empty', 'token-form', 'revoked', 'loading', 'error'] as const;

type FixtureState = (typeof FIXTURE_STATES)[number];

function fixtureState(value: string | undefined): FixtureState {
  return FIXTURE_STATES.find(state => state === value) ?? 'connected';
}

const CONNECTED: GitHubIdentityAuthorization = {
  authorizationId: 'auth-1',
  credentialVersion: 4,
  githubLogin: 'octocat',
  revokedAt: null,
  credentialSource: 'github_app',
  expiresAt: null,
  connected: true,
  revoked: false,
  grantBound: true,
  grantReconnectRequired: false,
  reconnectRequired: false,
  signingKeyVersion: 0,
  signingKeyEnabled: false,
  signingKeySource: null,
  signingKey: null,
  commitEmail: '42+octocat@users.noreply.github.com',
};

const EMPTY: GitHubIdentityAuthorization = {
  authorizationId: null,
  credentialVersion: null,
  githubLogin: null,
  revokedAt: null,
  credentialSource: null,
  expiresAt: null,
  connected: false,
  revoked: false,
  grantBound: false,
  grantReconnectRequired: false,
  reconnectRequired: false,
  signingKeyVersion: 0,
  signingKeyEnabled: false,
  signingKeySource: null,
  signingKey: null,
  commitEmail: null,
};

const REVOKED: GitHubIdentityAuthorization = {
  ...CONNECTED,
  revokedAt: '2026-06-01T12:00:00.000Z',
  credentialSource: 'provided_token',
  expiresAt: '2026-06-15T12:00:00.000Z',
  connected: false,
  revoked: true,
  grantBound: false,
};

function fixtureAuthorization(state: FixtureState): GitHubIdentityAuthorization {
  switch (state) {
    case 'empty': {
      return EMPTY;
    }
    case 'revoked': {
      return REVOKED;
    }
    case 'connected':
    case 'token-form':
    case 'loading':
    case 'error': {
      return CONNECTED;
    }
    default: {
      return CONNECTED;
    }
  }
}

function fixtureResponse(data: GitHubIdentityAuthorization): Response {
  // eslint-disable-next-line unicorn/prefer-response-static-json -- React Native's fetch polyfill has no static Response.json.
  return new Response(JSON.stringify({ result: { data } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function createFixtureClient(state: { readonly value: FixtureState }) {
  return createTRPCClient<MobileRouter>({
    links: [
      httpLink({
        url: 'http://github-identity-fixture.invalid/api/trpc',
        fetch: async (input, init) => {
          await Promise.resolve();
          const url = input instanceof Request ? input.url : input.toString();
          if (init?.method !== 'GET') {
            throw new Error('GitHub identity fixture does not allow writes');
          }
          if (url.includes('/githubApps.getUserAuthorization')) {
            if (state.value === 'error') {
              throw new Error('Read failed');
            }
            if (state.value === 'loading') {
              return new Promise<Response>(() => {
                // The loading state stays pending while the fixture is open.
              });
            }
            return fixtureResponse(fixtureAuthorization(state.value));
          }
          throw new Error('Read not provided by the GitHub identity fixture');
        },
      }),
    ],
  });
}

function GitHubIdentityFixture({ state }: Readonly<{ state: FixtureState }>) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity } },
        mutationCache: new MutationCache({
          onMutate: () => {
            throw new Error('GitHub identity fixture does not allow writes');
          },
        }),
      })
  );
  const [client] = useState(() => createFixtureClient({ value: state }));

  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={client} queryClient={queryClient}>
        <GitHubIdentityScreen initialTokenFormOpen={state === 'token-form'} />
      </TRPCProvider>
    </QueryClientProvider>
  );
}

export default function GitHubIdentityFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const fixture = fixtureState(state);
  return __DEV__ ? (
    <GitHubIdentityFixture key={fixture} state={fixture} />
  ) : (
    <Redirect href="/(auth)/login" />
  );
}
