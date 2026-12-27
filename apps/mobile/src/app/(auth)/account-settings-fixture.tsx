import { type MobileRouter } from '@kilocode/trpc/mobile';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, httpLink } from '@trpc/client';
import { Redirect } from 'expo-router';
import { useState } from 'react';

import { AccountSettingsScreen } from '@/components/account-settings-screen';
import { TRPCProvider } from '@/lib/trpc';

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
        url: 'http://account-settings-fixture.invalid/api/trpc',
        fetch: async (input, init) => {
          await Promise.resolve();
          const url = input instanceof Request ? input.url : input.toString();
          if (init?.method !== 'GET') {
            throw new Error('Account settings fixture does not allow writes');
          }
          if (url.includes('/user.getMe')) {
            return fixtureResponse({
              success: true,
              id: 'account-settings-fixture',
              email: 'account-settings-fixture@example.com',
              isAdmin: false,
            });
          }
          throw new Error('Read not provided by the account settings fixture');
        },
      }),
    ],
  });
}

function AccountSettingsFixtureSession() {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
  );
  const [client] = useState(createFixtureClient);
  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={client} queryClient={queryClient}>
        <AccountSettingsScreen />
      </TRPCProvider>
    </QueryClientProvider>
  );
}

/**
 * Development-only route for the design gate: Account settings against a fixed
 * signed-in account, so the Personal access tokens handoff row can be measured
 * without a backend. A release build refuses the path outright so the fixture
 * is never reachable while signed out.
 */
export default function AccountSettingsFixtureRoute() {
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <AccountSettingsFixtureSession />;
}
