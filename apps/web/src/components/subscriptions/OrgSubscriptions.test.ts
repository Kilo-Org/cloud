import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { OrgSubscriptions } from './OrgSubscriptions';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type QueryOptions = { fixture: string; enabled?: boolean };

type SeatsGroupProps = {
  organizationId: string;
  organizationPlan: string;
  showTerminal: boolean;
};

const mockQueryOptions: QueryOptions[] = [];
const mockSeatsGroupProps: SeatsGroupProps[] = [];
const mockUseOrganizationWithMembers = jest.fn((..._args: unknown[]) => {
  throw new Error('useOrganizationWithMembers must not be called');
});

function createQueryResult<T>(data: T) {
  return {
    data,
    isPending: false,
    isFetched: true,
    isFetching: false,
    isSuccess: true,
    isError: false,
    error: null,
    refetch: jest.fn(),
  };
}

const mockResults: Record<string, ReturnType<typeof createQueryResult>> = {
  subscription: createQueryResult({ subscription: null }),
  kiloPassSummary: createQueryResult(null),
};

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      subscription: {
        get: { queryOptions: () => ({ fixture: 'subscription' }) },
      },
      kiloPass: {
        summary: { queryOptions: () => ({ fixture: 'kiloPassSummary' }) },
      },
    },
  }),
}));

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: (...args: unknown[]) => mockUseOrganizationWithMembers(...args),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: QueryOptions) => {
    mockQueryOptions.push(options);
    return mockResults[options.fixture];
  },
}));

jest.mock('@/components/PageLayout', () => {
  const ActualReact = jest.requireActual('react') as typeof React;
  return {
    PageLayout: ({
      title,
      subtitle,
      headerActions,
      children,
    }: {
      title: string;
      subtitle: string;
      headerActions?: React.ReactNode;
      children?: React.ReactNode;
    }) =>
      ActualReact.createElement(
        'div',
        null,
        ActualReact.createElement('h1', null, title),
        ActualReact.createElement('p', null, subtitle),
        headerActions,
        children
      ),
  };
});

jest.mock('./TerminalToggle', () => {
  const ActualReact = jest.requireActual('react') as typeof React;
  return {
    TerminalToggle: () => ActualReact.createElement('div', { 'data-testid': 'terminal-toggle' }),
  };
});

jest.mock('./seats/SeatsGroup', () => {
  const ActualReact = jest.requireActual('react') as typeof React;
  return {
    SeatsGroup: (props: SeatsGroupProps) => {
      mockSeatsGroupProps.push(props);
      return ActualReact.createElement('div', { 'data-testid': 'seats-group' });
    },
  };
});

jest.mock('./org-kilo-pass/OrgKiloPassGroup', () => ({ OrgKiloPassGroup: () => null }));

function render(props: Partial<React.ComponentProps<typeof OrgSubscriptions>> = {}) {
  mockQueryOptions.length = 0;
  mockSeatsGroupProps.length = 0;
  return renderToStaticMarkup(
    React.createElement(OrgSubscriptions, {
      organizationId: 'org-1',
      organizationName: 'Acme',
      organizationPlan: 'teams',
      ...props,
    })
  );
}

beforeEach(() => {
  mockUseOrganizationWithMembers.mockClear();
  mockResults.subscription = createQueryResult({ subscription: null });
  mockResults.kiloPassSummary = createQueryResult(null);
});

describe('OrgSubscriptions', () => {
  it('renders the server-known organization name and plan without refetching members', () => {
    const html = render({ organizationName: 'Acme', organizationPlan: 'enterprise' });

    expect(html).toContain('Manage subscriptions for Acme.');
    expect(mockSeatsGroupProps).toHaveLength(1);
    expect(mockSeatsGroupProps[0]).toMatchObject({
      organizationId: 'org-1',
      organizationPlan: 'enterprise',
      showTerminal: false,
    });
    expect(mockUseOrganizationWithMembers).not.toHaveBeenCalled();
    expect(mockQueryOptions.map(option => option.fixture).sort()).toEqual([
      'kiloPassSummary',
      'subscription',
    ]);
  });

  it('falls back to "your organization" when the name is empty', () => {
    const html = render({ organizationName: '' });

    expect(html).toContain('Manage subscriptions for your organization.');
    expect(mockUseOrganizationWithMembers).not.toHaveBeenCalled();
  });

  it('shows the Show ended toggle for a terminal seat subscription', () => {
    mockResults.subscription = createQueryResult({
      subscription: { status: 'canceled' },
    });

    const html = render();

    expect(html).toContain('terminal-toggle');
  });

  it('shows the Show ended toggle for an ended Kilo Pass agreement', () => {
    mockResults.kiloPassSummary = createQueryResult({ commercialState: 'ended' });

    const html = render();

    expect(html).toContain('terminal-toggle');
  });

  it('hides the Show ended toggle when nothing is terminal or ended', () => {
    mockResults.subscription = createQueryResult({
      subscription: { status: 'active' },
    });
    mockResults.kiloPassSummary = createQueryResult({ commercialState: 'active' });

    const html = render();

    expect(html).not.toContain('terminal-toggle');
  });
});
