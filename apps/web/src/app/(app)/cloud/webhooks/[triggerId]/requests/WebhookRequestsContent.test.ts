import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { WebhookRequestsContent } from './WebhookRequestsContent';

const mockUseQuery = jest.fn();
const mockAdminGetOptions = jest.fn(() => ({ queryKey: ['trigger'] }));
const mockOwnerGetOptions = jest.fn(() => ({ queryKey: ['trigger'] }));
const mockAdminListOptions = jest.fn(() => ({ queryKey: ['admin-list'] }));
const mockOwnerListOptions = jest.fn(() => ({ queryKey: ['owner-list'] }));

jest.mock('react', () => {
  const actual = jest.requireActual<typeof React>('react');
  return {
    ...actual,
    __esModule: true,
    default: actual,
    use: (value: { triggerId: string } | Promise<{ triggerId: string }>) =>
      value instanceof Promise ? { triggerId: 'trigger' } : value,
  };
});

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    webhookTriggers: {
      get: { queryOptions: mockOwnerGetOptions },
      listRequests: { queryOptions: mockOwnerListOptions },
    },
    admin: {
      webhookTriggers: {
        get: { queryOptions: mockAdminGetOptions },
        listRequests: { queryOptions: mockAdminListOptions },
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: unknown) => mockUseQuery(options),
}));

jest.mock('@/app/admin/useAdminPermissions', () => ({
  useAdminPermissions: () => ({ canViewSessions: true }),
}));

jest.mock('./WebhookRequestLogs', () => ({
  WebhookRequestLogs: () => null,
}));

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: React.ReactNode }) =>
    React.createElement('a', { href }, children),
}));

type RefetchIntervalQuery = {
  state: {
    data?: readonly { processStatus: 'captured' | 'inprogress' | 'success' | 'failed' }[];
    error: unknown;
  };
};

type ListQueryOptions = {
  queryKey: string[];
  refetchOnMount?: unknown;
  refetchInterval?: number | false | ((query: RefetchIntervalQuery) => number | false);
};

function render(props: Partial<React.ComponentProps<typeof WebhookRequestsContent>> = {}) {
  return renderToStaticMarkup(
    React.createElement(WebhookRequestsContent, {
      params: Promise.resolve({ triggerId: 'trigger' }),
      ...props,
    })
  );
}

function getListQueryOptions() {
  const options = mockUseQuery.mock.calls.map(call => call[0] as ListQueryOptions);
  const admin = options.find(option => option.queryKey[0] === 'admin-list');
  const owner = options.find(option => option.queryKey[0] === 'owner-list');
  expect(admin).toBeDefined();
  expect(owner).toBeDefined();
  return [admin!, owner!];
}

beforeEach(() => {
  jest.clearAllMocks();
  mockUseQuery.mockImplementation(() => ({
    data: undefined,
    isLoading: false,
    isError: false,
    error: null,
    refetch: jest.fn(),
  }));
});

it('polls both request queries while any request is still active', () => {
  render({ organizationId: 'org' });

  for (const options of getListQueryOptions()) {
    expect(typeof options.refetchInterval).toBe('function');
    expect(options.refetchOnMount).toBe('always');
    const refetchInterval = options.refetchInterval as (
      query: RefetchIntervalQuery
    ) => number | false;
    const interval = (statuses: Array<'captured' | 'inprogress' | 'success' | 'failed'>) =>
      refetchInterval({
        state: { data: statuses.map(processStatus => ({ processStatus })), error: null },
      });

    expect(interval(['captured'])).toBe(10_000);
    expect(interval(['inprogress'])).toBe(10_000);
    expect(interval(['success', 'inprogress'])).toBe(10_000);
  }
});

it('stops polling both request queries when no request is active or the query failed', () => {
  render({ organizationId: 'org', adminPathBase: '/admin/webhooks' });

  for (const options of getListQueryOptions()) {
    const refetchInterval = options.refetchInterval as (
      query: RefetchIntervalQuery
    ) => number | false;
    const queryWith = (
      statuses?: Array<'captured' | 'inprogress' | 'success' | 'failed'>,
      error: unknown = null
    ): RefetchIntervalQuery => ({
      state: {
        data: statuses?.map(processStatus => ({ processStatus })),
        error,
      },
    });

    expect(refetchInterval(queryWith(['success']))).toBe(false);
    expect(refetchInterval(queryWith(['failed']))).toBe(false);
    expect(refetchInterval(queryWith(['success', 'failed']))).toBe(false);
    expect(refetchInterval(queryWith([]))).toBe(false);
    expect(refetchInterval(queryWith(undefined))).toBe(false);
    expect(refetchInterval(queryWith(['inprogress'], new Error('boom')))).toBe(false);
  }
});
