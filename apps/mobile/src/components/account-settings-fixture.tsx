/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, httpLink } from '@trpc/client';
import { useMemo, useState } from 'react';

import { AccountSettingsScreen } from '@/components/account-settings-screen';
import { TRPCProvider } from '@/lib/trpc';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

const FIXTURE_USER_ID = '00000000-0000-4000-8000-000000000001';

const CURRENT_USER: RouterOutputs['user']['getMe'] = {
  id: FIXTURE_USER_ID,
  email: 'account-settings-fixture@example.test',
  isAdmin: false,
  success: true,
};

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
            return fixtureResponse(CURRENT_USER);
          }
          throw new Error(`Read not provided by account settings fixture: ${url}`);
        },
      }),
    ],
  });
}

/**
 * Development-only renderer for the Account settings screen against a fixed
 * signed-in account, so the design gate can verify every row without a backend.
 */
export function AccountSettingsFixture({
  settingsTarget = 'account.personal-access-tokens',
}: Readonly<{ settingsTarget?: string }>) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
  );
  const trpcClient = useMemo(() => createFixtureClient(), []);
  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <AccountSettingsScreen settingsTarget={settingsTarget} />
      </TRPCProvider>
    </QueryClientProvider>
  );
}
