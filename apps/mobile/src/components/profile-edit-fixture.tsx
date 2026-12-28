/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, httpLink } from '@trpc/client';
import { useMemo, useState } from 'react';

import { ProfileEditScreen } from '@/components/account/profile-edit-screen';
import { TRPCProvider } from '@/lib/trpc';

const STATES = ['loading', 'error', 'happy'] as const;
type FixtureState = (typeof STATES)[number];

const FIXTURE_LINKS = {
  linkedinUrl: 'https://www.linkedin.com/in/ada',
  githubUrl: 'https://github.com/ada',
};

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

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
        url: 'http://profile-edit-fixture.invalid/api/trpc',
        fetch: async (input, init) => {
          await Promise.resolve();
          if (state === 'loading') {
            return new Promise<Response>(() => undefined);
          }
          if (state === 'error') {
            throw new Error('Could not load profile');
          }
          const url = input instanceof Request ? input.url : input.toString();
          if (url.includes('/user.getProfileLinks')) {
            return fixtureResponse(FIXTURE_LINKS);
          }
          if (init?.method !== 'GET' && url.includes('/user.uploadAvatar')) {
            return fixtureResponse({
              success: true,
              image_url: 'https://example.test/avatar.webp',
            });
          }
          if (init?.method !== 'GET') {
            return fixtureResponse({ success: true });
          }
          throw new Error(`Read not provided by profile edit fixture: ${url}`);
        },
      }),
    ],
  });
}

/**
 * Development-only renderer for the Edit profile screen in its loading, error,
 * and happy states, so the design gate can verify every state without a backend.
 */
export function ProfileEditFixture({ state }: Readonly<{ state?: string }>) {
  const active = normalizeState(state);
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
  );
  const trpcClient = useMemo(() => createFixtureClient(active), [active]);
  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <ProfileEditScreen />
      </TRPCProvider>
    </QueryClientProvider>
  );
}
