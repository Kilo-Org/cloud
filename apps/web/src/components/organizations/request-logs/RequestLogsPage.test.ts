import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';
import type { EnkryptUsageTab as EnkryptUsageTabComponent } from './EnkryptUsageTab';
import type { RequestLogsPage as RequestLogsPageComponent } from './RequestLogsPage';

let mockSearchParams = new URLSearchParams();
let mockQueryData: unknown[] = [];
let RequestLogsPage: typeof RequestLogsPageComponent;
let EnkryptUsageTab: typeof EnkryptUsageTabComponent;
const mockListQueryOptions = jest.fn<(input: object) => object>(() => ({}));
const mockPersonalListQueryOptions = jest.fn<(input: object) => object>(() => ({}));
type MockQueryOptions = {
  staleTime?: number;
  enabled?: boolean;
  [key: string]: unknown;
};
const mockUseQuery = jest.fn((_options: MockQueryOptions) => ({
  data: mockQueryData,
  dataUpdatedAt: 0,
  isPending: false,
  isFetching: false,
  error: null,
  refetch: jest.fn(),
}));
const mockReplaceState = jest.fn();
const mockRequestLogDetailsSheet = jest.fn<
  (props: { row: { id: string; model: string | null } | null }) => null
>(() => null);
const { window: testWindow, document: testDocument } = parseHTML(
  '<html><body><div id="root"></div></body></html>'
);

jest.mock('next/navigation', () => ({
  useSearchParams: () => mockSearchParams,
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: MockQueryOptions) => mockUseQuery(options),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: { requestLogs: { list: { queryOptions: mockListQueryOptions } } },
    requestLogs: { list: { queryOptions: mockPersonalListQueryOptions } },
  }),
}));

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationPublicMembers: () => ({ data: [] }),
}));

jest.mock('@/components/organizations/OrganizationPageHeader', () => ({
  OrganizationPageHeader: () => null,
}));

jest.mock('@/components/SetPageTitle', () => ({
  SetPageTitle: () => null,
}));

jest.mock('./RequestLogDetailsSheet', () => ({
  RequestLogDetailsSheet: (props: { row: { id: string; model: string | null } | null }) =>
    mockRequestLogDetailsSheet(props),
  userLabel: (user: { name: string; email: string; id: string }) =>
    user.name || user.email || user.id,
}));

jest.mock('./detail-primitives', () => ({ ABSENT_CELL: '-' }));

jest.mock('./EnkryptUsageTab', () => ({
  EnkryptUsageTab: jest.fn(() => createElement('div', null, 'Enkrypt usage content')),
  parseEnkryptFilters: () => ({
    startTime: null,
    userId: null,
    outcome: null,
    guardrail: null,
  }),
}));

const browserGlobals = {
  React,
  window: testWindow,
  document: testDocument,
  HTMLElement: testWindow.HTMLElement,
  DocumentFragment: function () {
    return testDocument.createDocumentFragment();
  },
  Node: testWindow.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (callback: FrameRequestCallback) =>
    Number(setTimeout(() => callback(performance.now()), 16)),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
};
const previousGlobals = new Map(
  Object.keys(browserGlobals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
);

beforeAll(async () => {
  Object.assign(globalThis, browserGlobals);
  Object.defineProperty(testWindow, 'history', {
    configurable: true,
    value: { replaceState: mockReplaceState },
  });
  Object.defineProperty(testWindow, 'location', {
    configurable: true,
    value: new URL('https://example.test/organizations/org-1/request-logs?task=implementation'),
  });
  ({ RequestLogsPage } = await import('./RequestLogsPage'));
  ({ EnkryptUsageTab } = await import('./EnkryptUsageTab'));
});

afterAll(() => {
  Reflect.deleteProperty(testWindow, 'history');
  Reflect.deleteProperty(testWindow, 'location');
  for (const [key, descriptor] of previousGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

beforeEach(() => {
  mockSearchParams = new URLSearchParams();
  mockQueryData = [];
  jest.clearAllMocks();
  mockUseQuery.mockImplementation(() => ({
    data: mockQueryData,
    dataUpdatedAt: 0,
    isPending: false,
    isFetching: false,
    error: null,
    refetch: jest.fn(),
  }));
});

function render(enkryptEnabled: boolean) {
  const markup = renderToStaticMarkup(
    createElement(RequestLogsPage, {
      scope: { kind: 'organization', organizationId: 'org-1', enkryptEnabled },
    })
  );
  return parseHTML(markup).document;
}

function renderPersonal() {
  const markup = renderToStaticMarkup(
    createElement(RequestLogsPage, { scope: { kind: 'personal' } })
  );
  return parseHTML(markup).document;
}

describe('RequestLogsPage filters', () => {
  it('passes supported filters from a deep link and keeps project IDs out of URL state', () => {
    mockSearchParams = new URLSearchParams({
      user: 'user-1',
      model: 'anthropic/',
      project: 'Team/Repo_% ',
      auto: 'kilo-auto/frontier',
      task: 'implementation',
      subtask: 'feature_development',
    });

    const document = render(false);

    expect(mockListQueryOptions).toHaveBeenCalledWith({
      organizationId: 'org-1',
      startTime: undefined,
      userId: 'user-1',
      modelPrefix: 'anthropic/',
      projectId: undefined,
      autoModel: 'kilo-auto/frontier',
      taskType: 'implementation',
      subtask: 'feature_development',
    });
    expect(document.querySelector('#request-logs-project')?.getAttribute('value')).toBe('');
    expect(document.querySelector('[role="tabpanel"]')?.textContent).toContain(
      'No requests match these filters in the hour before the start time.'
    );
    expect(Array.from(document.querySelectorAll('th'), th => th.textContent)).toEqual(
      expect.arrayContaining(['Project ID', 'Cost'])
    );
  });

  it('syncs the model input from external URL changes without writing the stale value back', async () => {
    mockSearchParams = new URLSearchParams({ model: 'anthropic/' });
    const container = testDocument.getElementById('root');
    if (!container) throw new Error('Test root missing');
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container);
    const page = () =>
      createElement(RequestLogsPage, {
        scope: { kind: 'organization', organizationId: 'org-1', enkryptEnabled: false },
      });
    const input = () => container.querySelector<HTMLInputElement>('#request-logs-model');

    jest.useFakeTimers();
    try {
      act(() => root.render(page()));
      expect(input()?.value).toBe('anthropic/');

      mockSearchParams = new URLSearchParams({ model: 'openai/' });
      act(() => root.render(page()));
      act(() => {
        jest.advanceTimersByTime(300);
      });

      expect(input()?.value).toBe('openai/');
      expect(mockReplaceState).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      jest.useRealTimers();
    }
  });

  it('combines an exact project ID with URL filters and preserves a clear across a tab switch', async () => {
    mockSearchParams = new URLSearchParams('task=implementation');
    const container = testDocument.getElementById('root');
    if (!container) throw new Error('Test root missing');
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container);
    const page = () =>
      createElement(RequestLogsPage, {
        scope: { kind: 'organization', organizationId: 'org-1', enkryptEnabled: true },
      });
    const editProject = (value: string) => {
      const input = container.querySelector('#request-logs-project');
      if (!(input instanceof testWindow.HTMLInputElement))
        throw new Error('Project filter missing');
      act(() => {
        input.value = value;
        input.dispatchEvent(new testWindow.Event('input', { bubbles: true }));
      });
    };

    jest.useFakeTimers();
    try {
      act(() => root.render(page()));
      expect(mockRequestLogDetailsSheet).toHaveBeenCalledTimes(1);
      editProject('Team/Repo_% ');
      expect(mockRequestLogDetailsSheet).toHaveBeenCalledTimes(1);
      act(() => {
        jest.advanceTimersByTime(300);
      });
      expect(mockRequestLogDetailsSheet).toHaveBeenCalledTimes(2);

      expect(mockListQueryOptions).toHaveBeenLastCalledWith(
        expect.objectContaining({ projectId: 'Team/Repo_% ', taskType: 'implementation' })
      );

      editProject('');
      act(() => {
        jest.advanceTimersByTime(300);
      });
      expect(mockListQueryOptions).toHaveBeenLastCalledWith(
        expect.objectContaining({ projectId: undefined, taskType: 'implementation' })
      );
      mockSearchParams = new URLSearchParams('tab=enkrypt&task=implementation');
      act(() => root.render(page()));
      expect(container.textContent).toContain('Enkrypt usage content');
      const hiddenRequestsPanel = container.querySelector('[role="tabpanel"][hidden]');
      expect(hiddenRequestsPanel?.hasAttribute('hidden')).toBe(true);
      expect(hiddenRequestsPanel?.getAttribute('data-state')).toBe('inactive');
      expect(container.querySelector('#request-logs-project')).not.toBeNull();

      mockSearchParams = new URLSearchParams('task=implementation');
      act(() => root.render(page()));
      expect(mockListQueryOptions).toHaveBeenLastCalledWith(
        expect.objectContaining({ projectId: undefined, taskType: 'implementation' })
      );
      expect(container.querySelector<HTMLInputElement>('#request-logs-project')?.value).toBe('');
      expect(mockReplaceState).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      jest.useRealTimers();
    }
  });

  it('resets the project ID input and query when the scope changes', async () => {
    const container = testDocument.getElementById('root');
    if (!container) throw new Error('Test root missing');
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container);
    const page = (organizationId: string) =>
      createElement(RequestLogsPage, {
        scope: { kind: 'organization', organizationId, enkryptEnabled: false },
      });
    const editProject = (value: string) => {
      const input = container.querySelector('#request-logs-project');
      if (!(input instanceof testWindow.HTMLInputElement))
        throw new Error('Project filter missing');
      act(() => {
        input.value = value;
        input.dispatchEvent(new testWindow.Event('input', { bubbles: true }));
      });
    };

    jest.useFakeTimers();
    try {
      act(() => root.render(page('org-1')));
      editProject('Team/PrivateRepo');
      act(() => {
        jest.advanceTimersByTime(300);
      });
      expect(mockListQueryOptions).toHaveBeenLastCalledWith(
        expect.objectContaining({ organizationId: 'org-1', projectId: 'Team/PrivateRepo' })
      );

      mockListQueryOptions.mockClear();
      act(() => root.render(page('org-2')));
      act(() => {
        jest.advanceTimersByTime(300);
      });

      expect(container.querySelector<HTMLInputElement>('#request-logs-project')?.value).toBe('');
      expect(mockListQueryOptions).toHaveBeenLastCalledWith(
        expect.objectContaining({ organizationId: 'org-2', projectId: undefined })
      );
      for (const [input] of mockListQueryOptions.mock.calls) {
        expect(input).not.toHaveProperty('projectId', 'Team/PrivateRepo');
      }

      mockListQueryOptions.mockClear();
      act(() => root.render(page('org-1')));
      act(() => {
        jest.advanceTimersByTime(300);
      });

      expect(container.querySelector<HTMLInputElement>('#request-logs-project')?.value).toBe('');
      expect(mockListQueryOptions).toHaveBeenLastCalledWith(
        expect.objectContaining({ organizationId: 'org-1', projectId: undefined })
      );
    } finally {
      act(() => root.unmount());
      jest.useRealTimers();
    }
  });

  it('omits missing filters and unrecognized taxonomy URL values', () => {
    mockSearchParams = new URLSearchParams('project=&auto=unknown&task=unknown&subtask=unknown');

    const document = render(false);

    expect(mockListQueryOptions).toHaveBeenCalledWith({
      organizationId: 'org-1',
      startTime: undefined,
      userId: undefined,
      modelPrefix: undefined,
      projectId: undefined,
      autoModel: undefined,
      taskType: undefined,
      subtask: undefined,
    });
    expect(document.querySelector('[role="tabpanel"]')?.textContent).toContain(
      'No requests in the hour before the start time.'
    );
  });
});

describe('RequestLogsPage personal scope', () => {
  it('queries the personal list without organization or user filters and ignores the user param', () => {
    mockSearchParams = new URLSearchParams({
      user: 'user-1',
      tab: 'enkrypt',
      model: 'anthropic/',
      project: 'Team/Repo',
      auto: 'kilo-auto/frontier',
      task: 'implementation',
      subtask: 'feature_development',
    });

    renderPersonal();

    expect(mockPersonalListQueryOptions).toHaveBeenCalledWith({
      startTime: undefined,
      modelPrefix: 'anthropic/',
      projectId: undefined,
      autoModel: 'kilo-auto/frontier',
      taskType: 'implementation',
      subtask: 'feature_development',
    });
    for (const call of mockPersonalListQueryOptions.mock.calls) {
      expect(call[0]).not.toHaveProperty('organizationId');
      expect(call[0]).not.toHaveProperty('userId');
    }
    expect(EnkryptUsageTab).not.toHaveBeenCalled();
  });

  it('has no User filter, User column, or tabs', () => {
    mockSearchParams = new URLSearchParams('user=user-1&tab=enkrypt');

    const document = renderPersonal();

    expect(document.querySelector('#request-logs-user')).toBeNull();
    expect(document.querySelector('#request-logs-project')).not.toBeNull();
    expect(document.querySelectorAll('[role="tab"]')).toHaveLength(0);
    expect(document.querySelectorAll('[role="tablist"]')).toHaveLength(0);
    const headers = Array.from(document.querySelectorAll('th'), th => th.textContent);
    expect(headers).not.toContain('User');
    expect(headers).toEqual(expect.arrayContaining(['Time', 'Project ID', 'Cost']));
    expect(document.documentElement.textContent).toContain(
      'No requests in the hour before the start time.'
    );
    expect(document.documentElement.textContent).not.toContain('Enkrypt');
  });

  it('does not treat the ignored user param as an active filter', () => {
    mockSearchParams = new URLSearchParams('user=user-1');

    const document = renderPersonal();

    expect(document.documentElement.textContent).toContain(
      'No requests in the hour before the start time.'
    );
    expect(document.documentElement.textContent).not.toContain('match these filters');
  });
});

describe('RequestLogsPage selected row derivation', () => {
  it('passes refreshed query rows to the open sheet and closes it when the row disappears', async () => {
    const row = {
      id: '00000000-0000-4000-8000-000000000001',
      created_at: '2026-01-01T00:00:00.000Z',
      user: { id: 'user-1', name: 'Example', email: 'user@example.com' },
      model: 'example/model-old',
      provider: 'Example',
      user_agent_name: 'Kilo Code',
      cost_microdollars: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_hit_tokens: 0,
      is_user_byok: false,
      has_error: false,
      project_id: null,
      feature: null,
      latency_ms: null,
      generation_time_ms: null,
    };
    mockQueryData = [row];
    const container = testDocument.getElementById('root');
    if (!container) throw new Error('Test root missing');
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container);
    const page = () =>
      createElement(RequestLogsPage, {
        scope: { kind: 'organization', organizationId: 'org-1', enkryptEnabled: false },
      });

    try {
      act(() => root.render(page()));
      const tableRow = container.querySelector('tbody tr[tabindex="0"]');
      if (!tableRow) throw new Error('Request row missing');
      act(() => {
        tableRow.dispatchEvent(new testWindow.Event('click', { bubbles: true }));
      });
      expect(mockRequestLogDetailsSheet).toHaveBeenLastCalledWith(
        expect.objectContaining({ row: expect.objectContaining({ model: 'example/model-old' }) })
      );

      mockQueryData = [{ ...row, model: 'example/model-refreshed' }];
      act(() => root.render(page()));
      expect(mockRequestLogDetailsSheet).toHaveBeenLastCalledWith(
        expect.objectContaining({
          row: expect.objectContaining({ model: 'example/model-refreshed' }),
        })
      );

      mockQueryData = [];
      act(() => root.render(page()));
      expect(mockRequestLogDetailsSheet).toHaveBeenLastCalledWith(
        expect.objectContaining({ row: null })
      );

      mockQueryData = [row];
      act(() => root.render(page()));
      expect(mockRequestLogDetailsSheet).toHaveBeenLastCalledWith(
        expect.objectContaining({ row: null })
      );
    } finally {
      act(() => root.unmount());
    }
  });
});

describe('RequestLogsPage tab retention', () => {
  it('retains activated tabs hidden and preserves their state across repeated tab switches', async () => {
    mockSearchParams = new URLSearchParams();
    const container = testDocument.getElementById('root');
    if (!container) throw new Error('Test root missing');
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container);
    const page = () =>
      createElement(RequestLogsPage, {
        scope: { kind: 'organization', organizationId: 'org-1', enkryptEnabled: true },
      });
    const setActiveTab = (tab: 'requests' | 'enkrypt') => {
      mockSearchParams =
        tab === 'requests' ? new URLSearchParams() : new URLSearchParams('tab=enkrypt');
      act(() => root.render(page()));
    };

    jest.useFakeTimers();
    try {
      act(() => root.render(page()));
      expect(EnkryptUsageTab).not.toHaveBeenCalled();
      const requestsInput = container.querySelector('#request-logs-project');
      if (!(requestsInput instanceof testWindow.HTMLInputElement)) {
        throw new Error('Project filter missing');
      }
      act(() => {
        requestsInput.value = 'Team/Repo';
        requestsInput.dispatchEvent(new testWindow.Event('input', { bubbles: true }));
      });

      // Activating Enkrypt mounts it while keeping Requests mounted but hidden.
      setActiveTab('enkrypt');
      expect(EnkryptUsageTab).toHaveBeenCalled();
      expect(container.querySelector('[role="tabpanel"][hidden] #request-logs-project')).toBe(
        requestsInput
      );
      const hiddenRequestsPanel = container.querySelector('[role="tabpanel"][hidden]');
      expect(hiddenRequestsPanel?.getAttribute('data-state')).toBe('inactive');
      expect(requestsInput.value).toBe('Team/Repo');
      const enkryptPanel = container.querySelector('[role="tabpanel"][data-state="active"]');
      expect(enkryptPanel?.textContent).toBe('Enkrypt usage content');
      if (!enkryptPanel) throw new Error('Enkrypt panel missing');

      // Returning to Requests preserves both mounted panes without remounting Enkrypt.
      setActiveTab('requests');
      expect(container.querySelector('#request-logs-project')).toBe(requestsInput);
      expect(
        container.querySelector('[role="tabpanel"][data-state="active"] #request-logs-project')
      ).toBe(requestsInput);
      expect(container.querySelector('[role="tabpanel"][hidden] #request-logs-project')).toBeNull();
      expect(container.querySelectorAll('[role="tabpanel"]')).toHaveLength(2);
      expect(container.querySelector('[role="tabpanel"][hidden]')).toBe(enkryptPanel);

      // Repeated switches keep the structural mount work bounded.
      setActiveTab('enkrypt');
      setActiveTab('requests');
      setActiveTab('enkrypt');
      expect(container.querySelector('#request-logs-project')).toBe(requestsInput);
      expect(container.querySelectorAll('[role="tabpanel"]')).toHaveLength(2);
      expect(container.querySelector('[role="tabpanel"][data-state="active"]')).toBe(enkryptPanel);
    } finally {
      act(() => root.unmount());
      jest.useRealTimers();
    }
  });

  it('resets retained tabs and remounts Enkrypt when the scope changes', async () => {
    mockSearchParams = new URLSearchParams();
    const container = testDocument.getElementById('root');
    if (!container) throw new Error('Test root missing');
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container);
    const page = (organizationId: string) =>
      createElement(RequestLogsPage, {
        scope: { kind: 'organization', organizationId, enkryptEnabled: true },
      });

    try {
      act(() => root.render(page('org-1')));
      expect(EnkryptUsageTab).not.toHaveBeenCalled();

      mockSearchParams = new URLSearchParams('tab=enkrypt');
      act(() => root.render(page('org-1')));
      expect(EnkryptUsageTab).toHaveBeenCalled();
      expect(container.querySelectorAll('[role="tabpanel"]')).toHaveLength(2);

      // Switching organizations while Enkrypt is active remounts the tab content.
      const firstOrgEnkryptContent = container.querySelector(
        '[role="tabpanel"][data-state="active"] > div'
      );
      act(() => root.render(page('org-2')));
      const secondOrgEnkryptContent = container.querySelector(
        '[role="tabpanel"][data-state="active"] > div'
      );
      expect(firstOrgEnkryptContent).not.toBeNull();
      expect(secondOrgEnkryptContent).not.toBe(firstOrgEnkryptContent);

      // Another organization defaults to Requests and must not mount hidden Enkrypt.
      jest.mocked(EnkryptUsageTab).mockClear();
      mockSearchParams = new URLSearchParams();
      act(() => root.render(page('org-3')));
      expect(container.querySelectorAll('[role="tabpanel"]')).toHaveLength(1);
      expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(
        'Requests'
      );
      expect(container.textContent).not.toContain('Enkrypt usage content');
      expect(EnkryptUsageTab).not.toHaveBeenCalled();

      // Returning to the first organization also starts fresh with only Requests mounted.
      act(() => root.render(page('org-1')));
      expect(container.querySelectorAll('[role="tabpanel"]')).toHaveLength(1);
      expect(container.textContent).not.toContain('Enkrypt usage content');
      expect(EnkryptUsageTab).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
    }
  });

  it('sets a finite positive staleTime on organization and personal list queries', () => {
    render(true);
    const organizationQuery = mockUseQuery.mock.calls
      .map(([options]) => options)
      .find(options => options.enabled === true);
    expect(organizationQuery).toBeDefined();
    expect(Number.isFinite(organizationQuery?.staleTime)).toBe(true);
    expect(organizationQuery?.staleTime).toBeGreaterThan(0);
    expect(organizationQuery?.staleTime).toBeLessThanOrEqual(5 * 60_000);

    mockUseQuery.mockClear();
    renderPersonal();
    const personalQuery = mockUseQuery.mock.calls
      .map(([options]) => options)
      .find(options => options.enabled === true);
    expect(personalQuery).toBeDefined();
    expect(Number.isFinite(personalQuery?.staleTime)).toBe(true);
    expect(personalQuery?.staleTime).toBeGreaterThan(0);
    expect(personalQuery?.staleTime).toBeLessThanOrEqual(5 * 60_000);
  });
});

describe('RequestLogsPage Enkrypt entitlement', () => {
  it.each(['', 'tab=enkrypt'])(
    'hides Enkrypt and keeps Requests active without entitlement for query "%s"',
    query => {
      mockSearchParams = new URLSearchParams(query);

      const document = render(false);

      expect(Array.from(document.querySelectorAll('[role="tab"]'), tab => tab.textContent)).toEqual(
        ['Requests']
      );
      expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(
        'Requests'
      );
      expect(document.querySelectorAll('[role="tabpanel"]')).toHaveLength(1);
      expect(
        document.querySelector('[role="tabpanel"][data-state="active"]')?.textContent
      ).toContain('No requests in the hour before the start time.');
      expect(document.documentElement.textContent).not.toContain('Enkrypt usage content');
      expect(EnkryptUsageTab).not.toHaveBeenCalled();
    }
  );

  it('shows Enkrypt with entitlement while keeping Requests active by default', () => {
    const document = render(true);

    expect(Array.from(document.querySelectorAll('[role="tab"]'), tab => tab.textContent)).toEqual([
      'Requests',
      'Enkrypt',
    ]);
    expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(
      'Requests'
    );
    expect(document.querySelector('[role="tabpanel"][data-state="active"]')?.textContent).toContain(
      'No requests in the hour before the start time.'
    );
    expect(document.documentElement.textContent).not.toContain('Enkrypt usage content');
    expect(EnkryptUsageTab).not.toHaveBeenCalled();
  });

  it('selects and mounts Enkrypt for its deep link with entitlement', () => {
    mockSearchParams = new URLSearchParams('tab=enkrypt');

    const document = render(true);

    expect(Array.from(document.querySelectorAll('[role="tab"]'), tab => tab.textContent)).toEqual([
      'Requests',
      'Enkrypt',
    ]);
    expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(
      'Enkrypt'
    );
    expect(document.querySelector('[role="tabpanel"][data-state="active"]')?.textContent).toBe(
      'Enkrypt usage content'
    );
    expect(document.documentElement.textContent).not.toContain(
      'No requests in the hour before the start time.'
    );
    expect(EnkryptUsageTab).toHaveBeenCalledTimes(1);
    expect(jest.mocked(EnkryptUsageTab).mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ organizationId: 'org-1' })
    );
  });
});
