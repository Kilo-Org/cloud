import { PERSONAL_SECURITY_SCOPE } from '@kilocode/app-shared/security-agent';
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactElement, type ReactNode } from 'react';

import { describe, expect, it, vi } from 'vitest';

import { useInvalidateSecurityAgentRepositoryCount } from '@/lib/hooks/use-invalidate-security-agent-repository-count';
import { trpcClient, TRPCProvider } from '@/lib/trpc';
import { act } from '@/test/renderer';
import { createTestQueryClient, renderWithProviders } from '@/test/render-with-providers';

vi.mock('@/lib/trpc', async () => {
  const { createTRPCContext } = await import('@trpc/tanstack-react-query');
  const { createTRPCClient, httpLink } = await import('@trpc/client');
  return {
    ...createTRPCContext<MobileRouter>(),
    trpcClient: createTRPCClient<MobileRouter>({
      links: [
        httpLink({
          url: 'https://repository-count.test/api/trpc',
          fetch: () => Promise.reject(new Error('unexpected request')),
        }),
      ],
    }),
  };
});

const ORG_ONE = 'org-1';
const ORG_TWO = 'org-2';

// Query keys mirror the reads in useSecurityAgentRepositoryCount so the test
// pins the exact cache entries the invalidator must (and must not) touch.
const PERSONAL_COUNT_KEY = [['securityAgent', 'getRepositoryCount'], { type: 'query' }];
const ORG_ONE_COUNT_KEY = [
  ['organizations', 'securityAgent', 'getRepositoryCount'],
  { input: { organizationId: ORG_ONE }, type: 'query' },
];
const ORG_TWO_COUNT_KEY = [
  ['organizations', 'securityAgent', 'getRepositoryCount'],
  { input: { organizationId: ORG_TWO }, type: 'query' },
];
const PERSONAL_REPOSITORIES_KEY = [['securityAgent', 'getRepositories'], { type: 'query' }];
const ORG_ONE_REPOSITORIES_KEY = [
  ['organizations', 'securityAgent', 'getRepositories'],
  { input: { organizationId: ORG_ONE }, type: 'query' },
];

const ALL_KEYS = [
  PERSONAL_COUNT_KEY,
  ORG_ONE_COUNT_KEY,
  ORG_TWO_COUNT_KEY,
  PERSONAL_REPOSITORIES_KEY,
  ORG_ONE_REPOSITORIES_KEY,
];

type InvalidatorHolder = { invalidate: (() => Promise<void>) | undefined };

function Probe({ scope, holder }: { scope: string; holder: InvalidatorHolder }) {
  holder.invalidate = useInvalidateSecurityAgentRepositoryCount(scope);
  return null;
}

function wrapper({ children }: { children: ReactNode }) {
  const queryClient = queryClientRef.current;
  if (!queryClient) {
    throw new Error('wrapper rendered before the test client was installed');
  }
  return (
    <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
      {children}
    </TRPCProvider>
  );
}

const queryClientRef: { current: QueryClient | null } = { current: null };

async function mount(scope: string) {
  const queryClient = createTestQueryClient();
  queryClientRef.current = queryClient;
  const holder: InvalidatorHolder = { invalidate: undefined };
  const ui: ReactElement = createElement(Probe, { scope, holder });
  const view = await renderWithProviders(ui, { queryClient, wrapper });
  return { view, queryClient, holder };
}

function seed(queryClient: QueryClient): void {
  for (const key of ALL_KEYS) {
    queryClient.setQueryData(key, { count: 1 });
  }
}

function isInvalidated(queryClient: QueryClient, key: (typeof ALL_KEYS)[number]): boolean {
  const entry = queryClient.getQueryCache().find({ queryKey: key, exact: true });
  if (!entry) {
    throw new Error(`expected a seeded cache entry for ${JSON.stringify(key)}`);
  }
  return entry.state.isInvalidated;
}

async function invalidate(holder: InvalidatorHolder): Promise<void> {
  const invalidateRepositoryCount = holder.invalidate;
  if (!invalidateRepositoryCount) {
    throw new Error('invalidator was not captured');
  }
  await act(async () => {
    await invalidateRepositoryCount();
  });
}

describe('useInvalidateSecurityAgentRepositoryCount', () => {
  it('invalidates only the personal repository count for the personal scope', async () => {
    const { view, queryClient, holder } = await mount(PERSONAL_SECURITY_SCOPE);
    seed(queryClient);

    await invalidate(holder);

    expect(isInvalidated(queryClient, PERSONAL_COUNT_KEY)).toBe(true);
    expect(isInvalidated(queryClient, ORG_ONE_COUNT_KEY)).toBe(false);
    expect(isInvalidated(queryClient, ORG_TWO_COUNT_KEY)).toBe(false);
    expect(isInvalidated(queryClient, PERSONAL_REPOSITORIES_KEY)).toBe(false);
    expect(isInvalidated(queryClient, ORG_ONE_REPOSITORIES_KEY)).toBe(false);
    view.unmount();
  });

  it('invalidates only the matching organization repository count', async () => {
    const { view, queryClient, holder } = await mount(ORG_ONE);
    seed(queryClient);

    await invalidate(holder);

    expect(isInvalidated(queryClient, ORG_ONE_COUNT_KEY)).toBe(true);
    expect(isInvalidated(queryClient, PERSONAL_COUNT_KEY)).toBe(false);
    expect(isInvalidated(queryClient, ORG_TWO_COUNT_KEY)).toBe(false);
    expect(isInvalidated(queryClient, PERSONAL_REPOSITORIES_KEY)).toBe(false);
    expect(isInvalidated(queryClient, ORG_ONE_REPOSITORIES_KEY)).toBe(false);
    view.unmount();
  });

  it('updates the invalidated key when rerendered with a new scope', async () => {
    const { view, queryClient, holder } = await mount(PERSONAL_SECURITY_SCOPE);

    act(() => {
      view.renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(wrapper, null, createElement(Probe, { scope: ORG_ONE, holder }))
        )
      );
    });
    seed(queryClient);

    await invalidate(holder);

    expect(isInvalidated(queryClient, ORG_ONE_COUNT_KEY)).toBe(true);
    expect(isInvalidated(queryClient, PERSONAL_COUNT_KEY)).toBe(false);
    expect(isInvalidated(queryClient, ORG_TWO_COUNT_KEY)).toBe(false);
    expect(isInvalidated(queryClient, ORG_ONE_REPOSITORIES_KEY)).toBe(false);
    view.unmount();
  });
});
