import React from 'react';
import { createRequire } from 'node:module';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import dynamic from 'next/dynamic';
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
const mockOwnerSummariesOptions = jest.fn(() => ({ queryKey: ['owner-summaries'] }));
const mockOwnerDetailsOptions = jest.fn(() => ({ queryKey: ['owner-details'] }));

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
      listRequestSummaries: { queryOptions: mockOwnerSummariesOptions },
      getRequestDetails: { queryOptions: mockOwnerDetailsOptions },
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

jest.mock('next/dynamic', () => {
  const ReactModule = jest.requireActual<typeof React>('react');
  return {
    __esModule: true,
    default: jest.fn(
      (
        loader: () => Promise<React.ComponentType<Record<string, unknown>>>,
        options?: { ssr?: boolean }
      ) => {
        void options;
        return function DynamicStub(props: Record<string, unknown>) {
          const [Loaded, setLoaded] = ReactModule.useState<React.ComponentType<
            Record<string, unknown>
          > | null>(null);
          ReactModule.useEffect(() => {
            let active = true;
            void loader().then(component => {
              if (active) setLoaded(() => component);
            });
            return () => {
              active = false;
            };
          }, []);
          return Loaded ? ReactModule.createElement(Loaded, props) : null;
        };
      }
    ),
  };
});

const mockDynamic = dynamic as unknown as jest.Mock;
const dynamicLoader = mockDynamic.mock.calls[0]?.[0] as
  | (() => Promise<React.ComponentType<Record<string, unknown>>>)
  | undefined;
const dynamicLoadOptions = mockDynamic.mock.calls[0]?.[1] as { ssr?: boolean } | undefined;

jest.mock('./WebhookRequestLogs', () => ({
  WebhookRequestLogs: () =>
    React.createElement('div', { 'data-eager-logs': 'true' }, 'eager logs loaded'),
}));

const mockDialogExit = { finish: () => {} };

jest.mock('@/components/ui/dialog', () => {
  const ReactModule = jest.requireActual<typeof React>('react');
  const DialogStateContext = ReactModule.createContext<{
    open: boolean;
    setOpen: (open: boolean) => void;
  }>({ open: false, setOpen: () => {} });
  return {
    Dialog: ({
      children,
      open = false,
      onOpenChange,
    }: {
      children: React.ReactNode;
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
    }) =>
      ReactModule.createElement(
        DialogStateContext.Provider,
        { value: { open, setOpen: next => onOpenChange?.(next) } },
        ReactModule.createElement('div', { 'data-dialog': 'true' }, children)
      ),
    DialogTrigger: ({ children }: { children: React.ReactNode }) => {
      const { setOpen } = ReactModule.useContext(DialogStateContext);
      if (!ReactModule.isValidElement(children)) return children;
      return ReactModule.cloneElement(children as React.ReactElement<{ onClick?: () => void }>, {
        onClick: () => setOpen(true),
      });
    },
    DialogContent: ({ children }: { children: React.ReactNode }) => {
      const { open } = ReactModule.useContext(DialogStateContext);
      const [present, setPresent] = ReactModule.useState(open);
      ReactModule.useEffect(() => {
        if (open) {
          setPresent(true);
          return;
        }
        mockDialogExit.finish = () => setPresent(false);
        return () => {
          mockDialogExit.finish = () => {};
        };
      }, [open]);
      if (!open && !present) return null;
      return ReactModule.createElement('div', { 'data-dialog-content': 'true' }, children);
    },
    DialogTitle: ({ children }: { children: React.ReactNode }) =>
      ReactModule.createElement('h2', null, children),
    DialogDescription: ({ children }: { children: React.ReactNode }) =>
      ReactModule.createElement('p', null, children),
  };
});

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
  refetchOnMount?: boolean | 'always' | ((query: RefetchIntervalQuery) => boolean | 'always');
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

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const requireFromHere = createRequire(__filename);
  const linkedom = requireFromHere('linkedom') as LinkedomModule;
  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const installed = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  Object.assign(globalThis, installed);
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

function getListQueryOptions() {
  const options = mockUseQuery.mock.calls.map(call => call[0] as ListQueryOptions);
  const admin = options.find(option => option.queryKey[0] === 'admin-list');
  const owner = options.find(option => option.queryKey[0] === 'owner-summaries');
  expect(admin).toBeDefined();
  expect(owner).toBeDefined();
  return [admin!, owner!];
}

beforeEach(() => {
  jest.clearAllMocks();
  mockDialogExit.finish = () => {};
  mockDynamic.mockClear();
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
    expect(typeof options.refetchOnMount).toBe('function');
    const refetchInterval = options.refetchInterval as (
      query: RefetchIntervalQuery
    ) => number | false;
    const refetchOnMount = options.refetchOnMount as (
      query: RefetchIntervalQuery
    ) => boolean | 'always';
    const queryWith = (
      statuses: Array<'captured' | 'inprogress' | 'success' | 'failed'>
    ): RefetchIntervalQuery => ({
      state: { data: statuses.map(processStatus => ({ processStatus })), error: null },
    });

    expect(refetchInterval(queryWith(['captured']))).toBe(10_000);
    expect(refetchInterval(queryWith(['inprogress']))).toBe(10_000);
    expect(refetchInterval(queryWith(['success', 'inprogress']))).toBe(10_000);
    expect(refetchOnMount(queryWith(['captured']))).toBe('always');
    expect(refetchOnMount(queryWith(['inprogress']))).toBe('always');
    expect(refetchOnMount(queryWith(['success', 'inprogress']))).toBe('always');
  }
});

it('queries owner summaries without loading closed request details', () => {
  const summary = {
    id: 'request-12345678',
    timestamp: '2026-01-01T12:00:00.000Z',
    method: 'POST',
    path: '/hook',
    startedAt: null,
    completedAt: null,
    processStatus: 'success' as const,
    cloudAgentSessionId: null,
    errorMessage: null,
    triggerSource: 'webhook' as const,
    kiloSessionId: null,
  };
  mockUseQuery.mockImplementation((options: { queryKey: string[] }) => {
    if (options.queryKey[0] === 'owner-summaries') {
      return {
        data: [summary],
        isLoading: false,
        isError: false,
        error: null,
        refetch: jest.fn(),
      };
    }
    if (options.queryKey[0] === 'owner-details') {
      return {
        data: undefined,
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

  const markup = render({ organizationId: 'org' });
  expect(markup).toContain('request-');
  expect(mockOwnerListOptions).not.toHaveBeenCalled();
  expect(mockOwnerSummariesOptions).toHaveBeenCalledWith(
    {
      triggerId: 'trigger',
      organizationId: 'org',
      limit: 50,
      includeLegacySessionIds: true,
    },
    { enabled: true }
  );
  expect(mockOwnerDetailsOptions).toHaveBeenCalledWith(
    {
      triggerId: 'trigger',
      requestId: '00000000-0000-4000-8000-000000000001',
      organizationId: 'org',
      includeLegacySessionIds: true,
    },
    { enabled: false }
  );
});

it('lazy-loads execution logs and mounts dialog content only for the active row', async () => {
  const summary = {
    id: 'request-12345678',
    timestamp: '2026-01-01T12:00:00.000Z',
    method: 'POST',
    path: '/hook',
    startedAt: null,
    completedAt: null,
    processStatus: 'success' as const,
    cloudAgentSessionId: null,
    errorMessage: null,
    triggerSource: 'webhook' as const,
    kiloSessionId: null,
  };
  mockUseQuery.mockImplementation((options: { queryKey: string[] }) => {
    if (options.queryKey[0] === 'owner-summaries') {
      return {
        data: [summary],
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

  const markup = render({ organizationId: 'org' });

  expect(dynamicLoadOptions).toEqual(expect.objectContaining({ ssr: false }));
  expect(markup).not.toContain('eager logs loaded');
  expect(markup).not.toContain('data-dialog-content');
  expect(markup).toContain('View logs');

  expect(dynamicLoader).toBeDefined();
  const LoadedLogs = await dynamicLoader!();
  expect(renderToStaticMarkup(React.createElement(LoadedLogs))).toContain('eager logs loaded');

  const dom = installDom();
  const root: Root = createRoot(dom.container);
  try {
    await React.act(async () => {
      root.render(
        React.createElement(WebhookRequestsContent, {
          params: Promise.resolve({ triggerId: 'trigger' }),
          organizationId: 'org',
        })
      );
    });
    expect(dom.container.innerHTML).not.toContain('data-dialog-content');
    expect(dom.container.innerHTML).not.toContain('eager logs loaded');

    const viewLogs = Array.from(dom.container.querySelectorAll('button')).find(
      button => button.textContent?.trim() === 'View logs'
    ) as HTMLButtonElement | undefined;
    expect(viewLogs).toBeDefined();
    await React.act(async () => {
      viewLogs!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(dom.container.innerHTML).toContain('data-dialog-content');
    expect(dom.container.innerHTML).toContain('eager logs loaded');

    const closeLogs = Array.from(dom.container.querySelectorAll('button')).find(
      button => button.getAttribute('aria-label') === 'Close execution logs'
    ) as HTMLButtonElement | undefined;
    expect(closeLogs).toBeDefined();
    await React.act(async () => {
      closeLogs!.click();
    });
    // Closing keeps DialogContent mounted so Radix can finish its exit animation.
    expect(dom.container.innerHTML).toContain('data-dialog-content');
    expect(dom.container.innerHTML).toContain('eager logs loaded');
    await React.act(async () => {
      mockDialogExit.finish();
    });
    expect(dom.container.innerHTML).not.toContain('data-dialog-content');
    expect(dom.container.innerHTML).not.toContain('eager logs loaded');
  } finally {
    await React.act(async () => root.unmount());
    dom.cleanup();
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

  const summaryRequest = {
    id: baseRequest.id,
    timestamp: baseRequest.timestamp,
    method: baseRequest.method,
    path: baseRequest.path,
    startedAt: baseRequest.startedAt,
    completedAt: baseRequest.completedAt,
    processStatus: baseRequest.processStatus,
    cloudAgentSessionId: baseRequest.cloudAgentSessionId,
    errorMessage: baseRequest.errorMessage,
    triggerSource: 'webhook' as const,
    kiloSessionId: baseRequest.kiloSessionId,
  };
  const summaryLoadingMarkup = renderToStaticMarkup(
    React.createElement(WebhookRequestDetails, {
      defaultOpen: true,
      request: summaryRequest,
    })
  );
  expect(summaryLoadingMarkup).toContain('Loading request details...');

  const summaryLoadedMarkup = renderToStaticMarkup(
    React.createElement(WebhookRequestDetails, {
      defaultOpen: true,
      request: summaryRequest,
      loadedDetails: {
        ...baseRequest,
        triggerSource: 'webhook',
        queryString: null,
        headers: { 'x-test': 'value' },
        body: '{"hello":"world"}',
        contentType: 'application/json',
        sourceIp: null,
      },
    })
  )
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'");
  expect(summaryLoadedMarkup).toContain('"x-test": "value"');
  expect(summaryLoadedMarkup).toContain('"hello": "world"');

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

it('hides the inbound URL in admin mode while keeping it for the owner view', () => {
  const triggerData = {
    activationMode: 'webhook',
    inboundUrl: 'https://example.com/inbound/trigger',
  };
  mockUseQuery.mockImplementation((options: { queryKey: string[] }) => {
    if (options.queryKey[0] === 'trigger') {
      return {
        data: triggerData,
        isLoading: false,
        isError: false,
        error: null,
        refetch: jest.fn(),
      };
    }
    return {
      data: [],
      isLoading: false,
      isError: false,
      error: null,
      refetch: jest.fn(),
    };
  });

  const adminMarkup = render({
    organizationId: 'org',
    adminPathBase: '/admin/organizations/org/webhooks',
  });
  expect(mockAdminGetOptions).toHaveBeenCalledWith(
    { scope: 'organization', organizationId: 'org', triggerId: 'trigger' },
    { enabled: true }
  );
  expect(adminMarkup).not.toContain(triggerData.inboundUrl);
  expect(adminMarkup).not.toContain('Copy webhook URL');

  const ownerMarkup = render({ organizationId: 'org' });
  expect(mockOwnerGetOptions).toHaveBeenCalledWith(
    { triggerId: 'trigger', organizationId: 'org' },
    { enabled: true }
  );
  expect(ownerMarkup).toContain(triggerData.inboundUrl);
  expect(ownerMarkup).toContain('Copy webhook URL');
});

it('stops polling both request queries when no request is active or the query failed', () => {
  render({ organizationId: 'org', adminPathBase: '/admin/webhooks' });

  for (const options of getListQueryOptions()) {
    expect(typeof options.refetchOnMount).toBe('function');
    const refetchInterval = options.refetchInterval as (
      query: RefetchIntervalQuery
    ) => number | false;
    const refetchOnMount = options.refetchOnMount as (
      query: RefetchIntervalQuery
    ) => boolean | 'always';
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

    expect(refetchOnMount(queryWith(['success']))).toBe(true);
    expect(refetchOnMount(queryWith(['failed']))).toBe(true);
    expect(refetchOnMount(queryWith(['success', 'failed']))).toBe(true);
    expect(refetchOnMount(queryWith([]))).toBe(true);
    expect(refetchOnMount(queryWith(undefined))).toBe(true);
    expect(refetchOnMount(queryWith(['inprogress'], new Error('boom')))).toBe(true);
  }
});
