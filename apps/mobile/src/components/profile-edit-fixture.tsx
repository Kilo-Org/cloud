/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, httpLink } from '@trpc/client';
import { useMemo, useState } from 'react';

import { ProfileEditScreen } from '@/components/account/profile-edit-screen';
import { TRPCProvider } from '@/lib/trpc';

const FIXTURE_STATES = ['happy', 'empty', 'loading', 'error'] as const;
type ProfileEditFixtureState = (typeof FIXTURE_STATES)[number];

function normalizeFixtureState(state: string | undefined): ProfileEditFixtureState {
  return FIXTURE_STATES.find(candidate => candidate === state) ?? 'happy';
}

/**
 * Development-only renderer for the Edit profile screen in each fixed photo and
 * link state, so the design gate can inspect every state without a backend.
 */
export function ProfileEditFixture({ state }: Readonly<{ state?: string }>) {
  const fixtureState = normalizeFixtureState(state);
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
  );
  const trpcClient = useMemo(
    () =>
      createTRPCClient<MobileRouter>({
        links: [
          httpLink({
            url: 'http://profile-edit-fixture.invalid/api/trpc',
            fetch: async () => {
              await Promise.resolve();
              throw new Error('Profile edit fixture does not call the backend');
            },
          }),
        ],
      }),
    []
  );
  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <ProfileEditScreen fixtureState={fixtureState} />
      </TRPCProvider>
    </QueryClientProvider>
  );
}
