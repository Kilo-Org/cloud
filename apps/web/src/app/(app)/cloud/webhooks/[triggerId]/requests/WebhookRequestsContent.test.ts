import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  WebhookRequestsContent,
  WebhookRequestDetails,
  formatRequestBody,
} from './WebhookRequestsContent';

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
  mockUseQuery.mockReset();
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

it('does not parse or stringify closed request payloads during table render', () => {
  const request = {
    id: 'request-12345678',
    timestamp: '2026-01-01T12:00:00.000Z',
    method: 'POST',
    path: '/hook',
    queryString: null,
    headers: { 'content-type': 'application/json' },
    body: '{"hello":"world"}',
    contentType: 'application/json',
    sourceIp: null,
    startedAt: null,
    completedAt: null,
    processStatus: 'success' as const,
    cloudAgentSessionId: null,
    errorMessage: null,
    triggerSource: 'webhook' as const,
    kiloSessionId: null,
  };
  mockUseQuery.mockImplementation((options: { queryKey: string[] }) => {
    if (options.queryKey[0] === 'owner-list') {
      return {
        data: [request],
        isLoading: false,
        isError: false,
        error: null,
        refetch: jest.fn(),
      };
    }
    return {
      data: { activationMode: 'webhook', inboundUrl: 'https://example.com/hook' },
      isLoading: false,
      isError: false,
      error: null,
      refetch: jest.fn(),
    };
  });

  const parseSpy = jest.spyOn(JSON, 'parse');
  const stringifySpy = jest.spyOn(JSON, 'stringify');
  try {
    const markup = render({ organizationId: 'org' });
    expect(markup).toContain('request-');
    expect(parseSpy).not.toHaveBeenCalledWith(request.body);
    expect(stringifySpy).not.toHaveBeenCalledWith(request.headers, null, 2);
  } finally {
    parseSpy.mockRestore();
    stringifySpy.mockRestore();
  }
});

it('formats JSON, non-JSON, and empty request bodies', () => {
  expect(formatRequestBody('{"hello":"world"}')).toBe('{\n  "hello": "world"\n}');
  expect(formatRequestBody('plain text')).toBe('plain text');
  expect(formatRequestBody('')).toBe('(empty)');
});

it('renders expanded details for JSON, admin summaries, and scheduled triggers', () => {
  const baseRequest = {
    id: 'request-12345678',
    timestamp: '2026-01-01T12:00:00.000Z',
    method: 'POST',
    path: '/hook',
    queryString: null,
    contentType: 'application/json',
    sourceIp: null,
    startedAt: null,
    completedAt: null,
    processStatus: 'success' as const,
    cloudAgentSessionId: null,
    errorMessage: null,
    kiloSessionId: null,
  };

  const jsonMarkup = renderToStaticMarkup(
    React.createElement(WebhookRequestDetails, {
      defaultOpen: true,
      request: {
        ...baseRequest,
        triggerSource: 'webhook',
        headers: { 'x-test': 'value' },
        body: '{"hello":"world"}',
      },
    })
  )
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'");
  expect(jsonMarkup).toContain('<details open=""');
  expect(jsonMarkup).toContain('"x-test": "value"');
  expect(jsonMarkup).toContain('"hello": "world"');

  const plainMarkup = renderToStaticMarkup(
    React.createElement(WebhookRequestDetails, {
      defaultOpen: true,
      request: {
        ...baseRequest,
        triggerSource: 'webhook',
        headers: {},
        body: 'plain text',
      },
    })
  );
  expect(plainMarkup).toContain('plain text');

  const emptyMarkup = renderToStaticMarkup(
    React.createElement(WebhookRequestDetails, {
      defaultOpen: true,
      request: {
        ...baseRequest,
        triggerSource: 'webhook',
        headers: {},
        body: '',
      },
    })
  );
  expect(emptyMarkup).toContain('(empty)');

  const adminMarkup = renderToStaticMarkup(
    React.createElement(WebhookRequestDetails, {
      defaultOpen: true,
      request: {
        ...baseRequest,
        triggerSource: 'webhook',
        headers: [{ name: 'x-test', valueMask: '****' }],
        bodyByteLength: 1234,
      },
    })
  );
  expect(adminMarkup).toContain('Payload body length: 1234 bytes');

  const scheduledMarkup = renderToStaticMarkup(
    React.createElement(WebhookRequestDetails, {
      defaultOpen: true,
      request: {
        ...baseRequest,
        triggerSource: 'scheduled',
        headers: {},
        body: '',
      },
    })
  );
  expect(scheduledMarkup).toContain('Scheduled trigger fired at');
  expect(scheduledMarkup).not.toContain('Headers');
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
