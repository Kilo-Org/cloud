/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, httpLink } from '@trpc/client';
import { Redirect } from 'expo-router';
import { useMemo, useState } from 'react';

import { ProfileEditScreen } from '@/components/account/profile-edit-screen';
import { TRPCProvider } from '@/lib/trpc';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

const PROFILE_LINKS: RouterOutputs['user']['getProfileLinks'] = {
  linkedinUrl: 'https://www.linkedin.com/in/ada',
  githubUrl: 'https://github.com/ada',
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
        url: 'http://profile-edit-fixture.invalid/api/trpc',
        fetch: async (input, init) => {
          await Promise.resolve();
          const url = input instanceof Request ? input.url : input.toString();
          if (init?.method !== 'GET') {
            throw new Error('Profile edit fixture does not allow writes');
          }
          if (url.includes('/user.getProfileLinks')) {
            return fixtureResponse(PROFILE_LINKS);
          }
          throw new Error(`Read not provided by profile edit fixture: ${url}`);
        },
      }),
    ],
  });
}

/**
 * Development-only renderer for the Edit profile screen against fixed profile
 * links, so the design gate can verify the form without a backend.
 */
function ProfileEditFixture() {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
  );
  const trpcClient = useMemo(() => createFixtureClient(), []);
  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <ProfileEditScreen />
      </TRPCProvider>
    </QueryClientProvider>
  );
}

/**
 * Development-only route for the design gate: the Edit profile screen without
 * a signed-in account. A release build refuses the path outright so the
 * fixture is never reachable while signed out.
 */
export default function ProfileEditFixtureRoute() {
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <ProfileEditFixture />;
}
