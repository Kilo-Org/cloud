import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PersonalSubscriptions } from './PersonalSubscriptions';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type SubscriptionTab = 'kilo-pass' | 'kiloclaw' | 'coding-plans';

type QueryOptions = {
  fixture: string;
  enabled?: boolean;
};

let mockSelectedTab: SubscriptionTab = 'kilo-pass';
const mockQueryOptions: QueryOptions[] = [];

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
  kiloPass: createQueryResult({ subscription: null }),
  kiloclaw: createQueryResult({ subscriptions: [] }),
  codingPlans: createQueryResult([]),
};

jest.mock('react', () => {
  const actual = jest.requireActual('react') as typeof React;
  return {
    ...actual,
    useSyncExternalStore: (
      _subscribe: (onChange: () => void) => () => void,
      _getSnapshot: () => SubscriptionTab,
      _getServerSnapshot: () => SubscriptionTab
    ) => mockSelectedTab,
  };
});

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    kiloPass: {
      getState: { queryOptions: () => ({ fixture: 'kiloPass' }) },
    },
    kiloclaw: {
      listPersonalSubscriptions: { queryOptions: () => ({ fixture: 'kiloclaw' }) },
    },
    codingPlans: {
      listSubscriptions: { queryOptions: () => ({ fixture: 'codingPlans' }) },
    },
  }),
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
      headerActions,
      children,
    }: {
      headerActions?: React.ReactNode;
      children?: React.ReactNode;
    }) => ActualReact.createElement('div', null, headerActions, children),
  };
});

jest.mock('@/components/ui/tabs', () => {
  const ActualReact = jest.requireActual('react') as typeof React;
  return {
    Tabs: ({ children }: { children?: React.ReactNode }) =>
      ActualReact.createElement('div', null, children),
    TabsList: ({ children }: { children?: React.ReactNode }) =>
      ActualReact.createElement('div', null, children),
    TabsTrigger: ({ children }: { children?: React.ReactNode }) =>
      ActualReact.createElement('button', null, children),
    TabsContent: ({ children }: { children?: React.ReactNode }) =>
      ActualReact.createElement('div', null, children),
  };
});

jest.mock('@/components/KiloCrabIcon', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/icons/KiloPassIcon', () => ({ KiloPassIcon: () => null }));
jest.mock('lucide-react', () => ({ Code2: () => null }));
jest.mock('./TerminalToggle', () => {
  const ActualReact = jest.requireActual('react') as typeof React;
  return {
    TerminalToggle: () => ActualReact.createElement('div', { 'data-testid': 'terminal-toggle' }),
  };
});
jest.mock('./kilo-pass/KiloPassGroup', () => ({ KiloPassGroup: () => null }));
jest.mock('./kiloclaw/KiloClawGroup', () => ({ KiloClawGroup: () => null }));
jest.mock('./coding-plans/CodingPlansGroup', () => ({ CodingPlansGroup: () => null }));

function render() {
  mockQueryOptions.length = 0;
  return renderToStaticMarkup(React.createElement(PersonalSubscriptions));
}

function enabledFor(fixture: string): boolean | undefined {
  const options = mockQueryOptions.find(option => option.fixture === fixture);
  expect(options).toBeDefined();
  return options?.enabled;
}

function expectEnabledTabs(expected: Record<string, boolean>) {
  expect(enabledFor('kiloPass')).toBe(expected.kiloPass);
  expect(enabledFor('kiloclaw')).toBe(expected.kiloclaw);
  expect(enabledFor('codingPlans')).toBe(expected.codingPlans);
}

beforeEach(() => {
  mockSelectedTab = 'kilo-pass';
  mockQueryOptions.length = 0;
  mockResults.kiloPass = createQueryResult({ subscription: null });
  mockResults.kiloclaw = createQueryResult({ subscriptions: [] });
  mockResults.codingPlans = createQueryResult([]);
});

describe('PersonalSubscriptions', () => {
  it('enables only the active tab query for the default kilo-pass tab', () => {
    mockResults.kiloPass = createQueryResult({
      subscription: { status: 'active' },
    });

    const html = render();

    expectEnabledTabs({ kiloPass: true, kiloclaw: false, codingPlans: false });
    expect(html).not.toContain('terminal-toggle');
  });

  it('enables only the kiloclaw query when loaded with the kiloclaw tab', () => {
    mockSelectedTab = 'kiloclaw';
    mockResults.kiloclaw = createQueryResult({
      subscriptions: [{ status: 'canceled' }],
    });

    const html = render();

    expectEnabledTabs({ kiloPass: false, kiloclaw: true, codingPlans: false });
    expect(html).toContain('terminal-toggle');
  });

  it('enables only the coding-plans query when loaded with the coding-plans tab', () => {
    mockSelectedTab = 'coding-plans';
    mockResults.codingPlans = createQueryResult([{ status: 'canceled' }]);

    const html = render();

    expectEnabledTabs({ kiloPass: false, kiloclaw: false, codingPlans: true });
    expect(html).toContain('terminal-toggle');
  });

  it('computes the Show ended toggle from the active tab only', () => {
    mockSelectedTab = 'kiloclaw';
    mockResults.kiloPass = createQueryResult({
      subscription: { status: 'canceled' },
    });
    mockResults.kiloclaw = createQueryResult({
      subscriptions: [{ status: 'active' }],
    });

    expect(render()).not.toContain('terminal-toggle');
  });

  it('updates the active query gate when switching tabs', () => {
    mockResults.kiloPass = createQueryResult({ subscription: null });
    mockResults.kiloclaw = createQueryResult({
      subscriptions: [{ status: 'canceled' }],
    });

    mockSelectedTab = 'kilo-pass';
    expect(render()).not.toContain('terminal-toggle');
    expect(enabledFor('kiloPass')).toBe(true);
    expect(enabledFor('kiloclaw')).toBe(false);

    mockSelectedTab = 'kiloclaw';
    const html = render();
    expect(enabledFor('kiloPass')).toBe(false);
    expect(enabledFor('kiloclaw')).toBe(true);
    expect(html).toContain('terminal-toggle');
  });
});
