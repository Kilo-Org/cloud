import { type MobileRouter } from '@kilocode/trpc/mobile';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, httpLink } from '@trpc/client';
import { useState } from 'react';

import { AccountSettingsScreen } from '@/components/account-settings-screen';
import { TRPCProvider } from '@/lib/trpc';

// In a development build, open dev/account-settings-fixture/<state> through the
// app's native link scheme, where <state> is `happy`, `loading` or `error`. The
// app's selected language applies.
//
// The Account settings screen reads the signed-in account through
// `user.getMe`, which a signed-out local stack cannot answer. This fixture
// answers that one read with the real tRPC client and the production screen:
// `happy` serves a resolved account, `loading` leaves the request in flight,
// and `error` rejects the read so the screen shows its retryable error state.
// Reads never touch the network.

export type AccountSettingsFixtureState = 'happy' | 'loading' | 'error';

const FIXTURE_STATES: readonly AccountSettingsFixtureState[] = ['happy', 'loading', 'error'];

/** The fixture state a `?state=` value names; anything else opens `happy`. */
export function isAccountSettingsFixtureState(
  value: string | undefined
): value is AccountSettingsFixtureState {
  return FIXTURE_STATES.some(state => state === value);
}

const FIXTURE_ACCOUNT = {
  id: '00000000-0000-4000-8000-000000000001',
  email: 'ada@example.com',
  isAdmin: false,
  success: true,
} as const;

function fixtureResponse(data: typeof FIXTURE_ACCOUNT): Response {
  // eslint-disable-next-line unicorn/prefer-response-static-json -- React Native's fetch polyfill has no static Response.json.
  return new Response(JSON.stringify({ result: { data } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function createFixtureClient(state: AccountSettingsFixtureState) {
  return createTRPCClient<MobileRouter>({
    links: [
      httpLink({
        url: 'http://account-settings-fixture.invalid/api/trpc',
        fetch: async (input, init) => {
          const url = input instanceof Request ? input.url : input.toString();
          if (!url.includes('/user.getMe')) {
            throw new Error('Read not provided by the account settings fixture');
          }
          if (state === 'loading') {
            return new Promise<Response>(() => undefined);
          }
          if (init?.method !== 'GET') {
            throw new Error('Account settings fixture does not allow writes');
          }
          if (state === 'error') {
            throw new Error('Read failed');
          }
          await Promise.resolve();
          return fixtureResponse(FIXTURE_ACCOUNT);
        },
      }),
    ],
  });
}

export function AccountSettingsView({ state }: Readonly<{ state: AccountSettingsFixtureState }>) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity } },
      })
  );
  const [client] = useState(() => createFixtureClient(state));

  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={client} queryClient={queryClient}>
        <AccountSettingsScreen />
      </TRPCProvider>
    </QueryClientProvider>
  );
}
