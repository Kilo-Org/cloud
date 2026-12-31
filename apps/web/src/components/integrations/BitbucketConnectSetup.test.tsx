import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BitbucketConnectSetup } from '@/components/integrations/BitbucketConnectSetup';

// The Jest SWC transform compiles JSX to the classic runtime, while production
// modules rely on Next.js's automatic JSX runtime.
(globalThis as { React?: typeof React }).React = React;

jest.mock('@/components/auth/BitbucketLogo', () => ({
  BitbucketLogo: () => null,
}));

// Tabs are presentation; keeping every panel mounted lets SSR markup include
// the OAuth link regardless of the default active tab.
jest.mock('@/components/ui/tabs', () => ({
  Tabs: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  TabsList: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  TabsTrigger: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('button', { type: 'button' }, children),
  TabsContent: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      bitbucket: {
        getStatus: { queryKey: () => ['status'] },
        listCachedRepositories: { queryKey: () => ['cachedRepositories'] },
        connect: { mutationOptions: (options: unknown) => options },
      },
      cloudAgentNext: {
        listBitbucketRepositories: { queryKey: () => ['repositories'] },
      },
      reviewAgent: {
        getBitbucketReadiness: { queryKey: () => ['readiness'] },
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual('@tanstack/react-query'),
  useMutation: () => ({ mutate: jest.fn(), reset: jest.fn(), isPending: false }),
  useQueryClient: () => ({ setQueryData: jest.fn(), invalidateQueries: jest.fn() }),
}));

function renderSetup(organizationId: string) {
  return renderToStaticMarkup(
    React.createElement(BitbucketConnectSetup, {
      organizationId,
      canManage: true,
      statusRefetchFailed: false,
    })
  );
}

describe('BitbucketConnectSetup OAuth link', () => {
  it('builds the connect href from the shared route helpers', () => {
    const organizationId = '00000000-0000-4000-8000-000000000001';
    const html = renderSetup(organizationId);

    expect(html).toContain(
      'href="/api/integrations/bitbucket/connect?organizationId=00000000-0000-4000-8000-000000000001&amp;returnTo=%2Forganizations%2F00000000-0000-4000-8000-000000000001%2Fintegrations%2Fbitbucket"'
    );
  });

  it('encodes the organization id in the connect href', () => {
    const html = renderSetup('org/with space');

    expect(html).toContain(
      'organizationId=org%2Fwith+space&amp;returnTo=%2Forganizations%2Forg%2Fwith+space'
    );
  });
});
