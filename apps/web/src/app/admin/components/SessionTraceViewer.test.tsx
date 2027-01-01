import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, useEffect, useState } from 'react';
import type { Root } from 'react-dom/client';
import type { SessionTraceViewer as SessionTraceViewerComponent } from './SessionTraceViewer';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const requireFromHere = createRequire(__filename);
const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));

function installDom() {
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<html><body><div id="root"></div></body></html>'
  );
  Object.assign(globalThis as unknown as Record<string, unknown>, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return { container: container as HTMLElement, window };
}

const dom = installDom();

const UUID_ONE = '00000000-0000-4000-8000-000000000001';
const UUID_TWO = '00000000-0000-4000-8000-000000000002';
const UUID_RACE = '00000000-0000-4000-8000-000000000003';

function traceData(title: string) {
  return {
    title,
    user: { name: 'Test User', email: 'user@example.test' },
    kilo_user_id: 'user-1',
    created_on_platform: 'web',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    last_mode: null,
    last_model: null,
    total_cost_microdollars: null,
  };
}

let mockSearchParams = new URLSearchParams();
let mockTracesById: Record<string, ReturnType<typeof traceData> | undefined> = {};
let mockContainerTelemetryData:
  | {
      info: {
        cloudAgentSessionId: string;
        sandboxId: string;
        scope: 'isolated';
        windowStartAt: string;
        windowEndAt: string;
        runs: [];
        intervals: Array<{
          id: string;
          cloudflareInstanceId: string;
          sku: { id: string; name: string };
        }>;
      };
      metrics: unknown;
    }
  | undefined;
let mockTelemetryModuleInvoked = false;
let mockTelemetryRenderProps: Array<{ metricsQuery: unknown }> = [];
type MockDynamicOptions = { ssr?: boolean; loading?: () => React.ReactNode };
type MockTelemetryLoader = () => Promise<unknown>;
const mockDynamicCalls: Array<{
  loader: MockTelemetryLoader;
  options?: MockDynamicOptions;
}> = [];
let mockResolveDataByAgent: Record<string, { session_id: string } | undefined> = {};
let mockMessagesBySession: Record<string, unknown> = {};
let mockIsV2Sessions = new Set<string>();
let mockDynamicModuleKeys: string[] = [];
let mockSessionCalls: Array<{ sessionId: string | null; enabled: boolean }> = [];
let mockContainerTelemetryCalls: Array<{ sessionId: string | null; enabled: boolean }> = [];
let mockMessagesCalls: Array<{ sessionId: string | null }> = [];
let mockHistoryCalls: Array<{ sessionId: string | null; enabled: boolean }> = [];
let mockResolveCalls: Array<{ agentId: string | null; enabled: boolean }> = [];
type MockApiHistoryState = {
  data?: { history?: unknown };
  isLoading?: boolean;
  isFetching?: boolean;
  isFetched?: boolean;
  isError?: boolean;
  error?: { message?: string } | null;
};
type MockApiHistoryResult = { data?: { history?: unknown } };
let mockApiHistoryBySession: Record<string, MockApiHistoryState | undefined> = {};
const mockHistoryRefetch = jest.fn<(sessionId: string | null) => Promise<MockApiHistoryResult>>(
  async () => ({ data: undefined })
);
let mockDownloadedFilenames: string[] = [];
const mockReplace = jest.fn<(url: string) => void>();
const mockRouter = { replace: mockReplace };

jest.mock('next/navigation', () => ({
  useRouter: () => mockRouter,
  useSearchParams: () => mockSearchParams,
}));

jest.mock('next/dynamic', () => ({
  __esModule: true,
  default: (loader: MockTelemetryLoader, options?: MockDynamicOptions) => {
    mockDynamicCalls.push({ loader, options });
    return function MockDynamic(props: Record<string, unknown>) {
      const [Component, setComponent] = useState<React.ComponentType<
        Record<string, unknown>
      > | null>(null);
      useEffect(() => {
        let cancelled = false;
        void loader().then(resolved => {
          if (cancelled) return;
          mockDynamicModuleKeys.push((resolved as { name?: string }).name || 'unknown');
          setComponent(() => resolved as React.ComponentType<Record<string, unknown>>);
        });
        return () => {
          cancelled = true;
        };
      }, []);
      if (!Component) {
        const Loading = options?.loading;
        return Loading ? createElement(Loading) : null;
      }
      return createElement(Component, props);
    };
  },
}));

jest.mock('@/components/ui/skeleton', () => ({
  Skeleton: () => createElement('div', { 'data-skeleton': true }),
}));

jest.mock('@/app/admin/api/session-traces/hooks', () => ({
  useAdminSessionTrace: (sessionId: string | null, enabled = true) => {
    mockSessionCalls.push({ sessionId, enabled });
    return {
      data: enabled && sessionId ? mockTracesById[sessionId] : undefined,
      isLoading: false,
      isError: false,
      error: null,
    };
  },
  useAdminSessionContainerTelemetry: (sessionId: string | null, enabled = true) => {
    mockContainerTelemetryCalls.push({ sessionId, enabled });
    return {
      data: mockContainerTelemetryData,
      isLoading: false,
      isError: false,
      error: null,
    };
  },
  useAdminSessionMessages: (sessionId: string | null) => {
    mockMessagesCalls.push({ sessionId });
    return {
      data: sessionId ? mockMessagesBySession[sessionId] : undefined,
      isLoading: false,
      isError: false,
      error: null,
    };
  },
  useAdminApiConversationHistory: (sessionId: string | null, enabled = true) => {
    mockHistoryCalls.push({ sessionId, enabled });
    const state = sessionId ? mockApiHistoryBySession[sessionId] : undefined;
    return {
      data: state?.data,
      isLoading: state?.isLoading ?? false,
      isFetching: state?.isFetching ?? false,
      isFetched: state?.isFetched ?? state?.data !== undefined,
      isError: state?.isError ?? false,
      error: state?.error ?? null,
      refetch: () => mockHistoryRefetch(sessionId),
    };
  },
  useAdminResolveCloudAgentSession: (agentId: string | null, enabled = true) => {
    mockResolveCalls.push({ agentId, enabled });
    return {
      data: enabled && agentId ? mockResolveDataByAgent[agentId] : undefined,
      isLoading: false,
      isError: false,
      error: null,
    };
  },
}));

jest.mock('@/app/admin/useAdminPermissions', () => ({
  useAdminPermissions: () => ({
    canViewSessions: true,
    isPermissionResolved: true,
    isError: false,
  }),
}));

jest.mock('@/app/admin/components/AdminPage', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
}));

jest.mock('@/components/ui/breadcrumb', () => ({
  BreadcrumbItem: ({ children }: { children?: React.ReactNode }) =>
    createElement('span', null, children),
  BreadcrumbPage: ({ children }: { children?: React.ReactNode }) =>
    createElement('span', null, children),
}));

jest.mock('@/components/ui/input', () => ({
  Input: ({ onChange, ...props }: React.InputHTMLAttributes<HTMLInputElement>) =>
    createElement('input', { ...props, onInput: onChange }),
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    createElement('button', props, children),
}));

jest.mock('@/components/ui/card', () => {
  const Container = ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children);
  return {
    Card: Container,
    CardContent: Container,
    CardHeader: Container,
    CardTitle: Container,
    CardDescription: Container,
  };
});

jest.mock('@/components/ui/alert', () => ({
  Alert: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  AlertDescription: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
}));

jest.mock('lucide-react', () => ({
  Search: () => null,
  User: () => null,
  Calendar: () => null,
  Globe: () => null,
  GitBranch: () => null,
  Loader2: () => null,
  Download: () => null,
  Server: () => null,
  Tag: () => null,
  DollarSign: () => null,
}));

jest.mock('@/components/cloud-agent/MessageBubble', () => ({
  MessageBubble: () => createElement('div', { 'data-testid': 'v1-message' }),
}));

jest.mock('@/components/cloud-agent-next/legacy-session-types', () => ({
  convertToCloudMessages: (messages: unknown) => messages ?? [],
}));

jest.mock('@/components/cloud-agent-next/assistant-ui/CloudThread', () => ({
  CloudReadOnlyThread: ({
    messageComponent: MessageComponent,
  }: {
    messageComponent?: React.ComponentType;
  }) =>
    createElement(
      'div',
      { 'data-testid': 'v2-thread' },
      MessageComponent ? createElement(MessageComponent) : null
    ),
}));

jest.mock('@/components/cloud-agent-next/assistant-ui/CloudMessage', () => ({
  CloudMessage: () => createElement('div', { 'data-testid': 'v2-message' }),
}));

jest.mock('@/components/cloud-agent-next/assistant-ui/cloud-presentation-context', () => ({
  useCloudMessagePresentation: () => ({ sources: [] }),
}));

jest.mock('@/components/cloud-agent-next/MessageErrorBoundary', () => ({
  MessageErrorBoundary: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
}));

jest.mock('@/components/cloud-agent-next/session-cost-breakdown', () => ({
  formatSessionCost: (value: number) => `$${value}`,
  isRenderableSessionCost: () => false,
}));

jest.mock('@/lib/cloud-agent/session-type', () => ({
  isNewSession: (sessionId: string) => mockIsV2Sessions.has(sessionId),
}));

jest.mock('./SessionContainerTelemetry', () => {
  mockTelemetryModuleInvoked = true;
  return {
    SessionContainerTelemetryContent: ({
      info,
      metricsQuery,
    }: {
      info: { intervals: unknown[] };
      metricsQuery: unknown;
    }) => {
      mockTelemetryRenderProps.push({ metricsQuery });
      return createElement('div', { 'data-dynamic-telemetry': String(info.intervals.length) });
    },
  };
});

describe('SessionTraceViewer', () => {
  let Viewer: typeof SessionTraceViewerComponent;
  let root: Root;

  async function rerender() {
    await act(async () => {
      root.render(createElement(Viewer));
      await Promise.resolve();
    });
  }

  async function renderAt(search: string) {
    mockSearchParams = new URLSearchParams(search);
    await rerender();
  }

  async function flushDynamicImports() {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  }

  function getRawHistoryHeader(): HTMLElement {
    const title = [...dom.container.querySelectorAll('*')].find(
      element =>
        element.children.length === 0 && element.textContent === 'Raw API Conversation History'
    );
    const header = title?.parentElement;
    if (!header) throw new Error('Raw API conversation history header missing');
    return header as HTMLElement;
  }

  async function setInputAndSearch(value: string) {
    const input = dom.container.querySelector<HTMLInputElement>('input');
    if (!input) throw new Error('Session ID input missing');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
      if (!setter) throw new Error('Input value setter missing');
      setter.call(input, value);
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    const button = [...dom.container.querySelectorAll('button')].find(candidate =>
      candidate.textContent?.includes('Search')
    );
    if (!button) throw new Error('Search button missing');
    await act(async () => {
      button.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
      await Promise.resolve();
    });
  }

  beforeEach(async () => {
    mockSearchParams = new URLSearchParams();
    mockTracesById = {};
    mockResolveDataByAgent = {};
    mockContainerTelemetryData = undefined;
    mockTelemetryModuleInvoked = false;
    mockTelemetryRenderProps = [];
    mockMessagesBySession = {};
    mockIsV2Sessions = new Set();
    mockDynamicModuleKeys = [];
    mockSessionCalls = [];
    mockContainerTelemetryCalls = [];
    mockMessagesCalls = [];
    mockHistoryCalls = [];
    mockResolveCalls = [];
    mockApiHistoryBySession = {};
    mockHistoryRefetch.mockReset();
    mockHistoryRefetch.mockResolvedValue({ data: undefined });
    mockDownloadedFilenames = [];
    mockReplace.mockClear();
    const anchorProto = Object.getPrototypeOf(
      dom.window.document.createElement('a')
    ) as HTMLAnchorElement;
    Object.defineProperty(anchorProto, 'click', {
      configurable: true,
      value(this: HTMLAnchorElement) {
        mockDownloadedFilenames.push(this.download);
      },
    });
    Object.defineProperty(globalThis.URL, 'createObjectURL', {
      configurable: true,
      value: () => 'blob:mock',
    });
    Object.defineProperty(globalThis.URL, 'revokeObjectURL', {
      configurable: true,
      value: () => {},
    });
    const { createRoot } = await import('react-dom/client');
    const { SessionTraceViewer } = await import('./SessionTraceViewer');
    Viewer = SessionTraceViewer;
    root = createRoot(dom.container);
    await renderAt('');
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  it('derives the trace from the URL and clears it for empty or invalid params', async () => {
    mockTracesById[UUID_ONE] = traceData('Trace One');

    await renderAt(`?sessionId=${UUID_ONE}`);
    expect(dom.container.textContent).toContain('Trace One');

    await renderAt('');
    expect(dom.container.textContent).not.toContain('Trace One');
    expect(mockSessionCalls.at(-1)).toEqual({ sessionId: null, enabled: true });

    await renderAt('?sessionId=not-a-session-id');
    expect(dom.container.textContent).not.toContain('Trace One');
    expect(dom.container.textContent).toContain('Invalid session ID');
    expect(mockSessionCalls.at(-1)).toEqual({ sessionId: null, enabled: true });
  });

  it('resolves cloud agent sessions from the URL and scopes the banner', async () => {
    mockResolveDataByAgent['agent_resolve'] = { session_id: UUID_ONE };
    mockTracesById[UUID_ONE] = traceData('Resolved Trace');
    mockTracesById[UUID_TWO] = traceData('Other Trace');

    await renderAt('?sessionId=agent_resolve');
    expect(mockReplace).toHaveBeenCalledWith(`/admin/session-traces?sessionId=${UUID_ONE}`);

    await renderAt(`?sessionId=${UUID_ONE}`);
    expect(dom.container.textContent).toContain('Resolved Trace');
    expect(dom.container.textContent).toContain('Resolved from cloud agent session');
    expect(dom.container.textContent).toContain('agent_resolve');
    expect(mockResolveCalls.at(-1)).toEqual({ agentId: null, enabled: true });

    await renderAt(`?sessionId=${UUID_TWO}`);
    expect(dom.container.textContent).toContain('Other Trace');
    expect(dom.container.textContent).not.toContain('Resolved from cloud agent session');

    await renderAt(`?sessionId=${UUID_ONE}`);
    expect(dom.container.textContent).toContain('Resolved Trace');
    expect(dom.container.textContent).not.toContain('Resolved from cloud agent session');
  });

  it('does not show a stale resolution banner or query when revisiting an agent without resolve data', async () => {
    mockResolveDataByAgent['agent_resolve'] = { session_id: UUID_ONE };
    mockTracesById[UUID_ONE] = traceData('Resolved Trace');

    await renderAt('?sessionId=agent_resolve');
    await renderAt(`?sessionId=${UUID_ONE}`);
    expect(dom.container.textContent).toContain('Resolved from cloud agent session');

    mockResolveDataByAgent = {};
    await renderAt('?sessionId=agent_resolve');
    expect(dom.container.textContent).not.toContain('Resolved Trace');
    expect(dom.container.textContent).not.toContain('Resolved from cloud agent session');
    expect(mockSessionCalls.at(-1)).toEqual({ sessionId: null, enabled: true });
  });

  it('clears the resolution banner when searching the resolved session directly', async () => {
    mockResolveDataByAgent['agent_resolve'] = { session_id: UUID_ONE };
    mockTracesById[UUID_ONE] = traceData('Resolved Trace');

    await renderAt('?sessionId=agent_resolve');
    await renderAt(`?sessionId=${UUID_ONE}`);
    expect(dom.container.textContent).toContain('Resolved from cloud agent session');

    await setInputAndSearch(UUID_ONE);
    expect(mockReplace).toHaveBeenCalledWith(
      `/admin/session-traces?sessionId=${encodeURIComponent(UUID_ONE)}`
    );
    await renderAt(`?sessionId=${UUID_ONE}`);
    expect(dom.container.textContent).not.toContain('Resolved from cloud agent session');
  });

  it('keeps the resolved session when searching the same pending agent ID', async () => {
    mockResolveDataByAgent['agent_resolve'] = { session_id: UUID_ONE };
    mockTracesById[UUID_ONE] = traceData('Resolved Trace');

    await renderAt('?sessionId=agent_resolve');
    expect(dom.container.textContent).toContain('Resolved Trace');
    expect(dom.container.textContent).toContain('Resolved from cloud agent session');

    await setInputAndSearch('agent_resolve');
    expect(dom.container.textContent).toContain('Resolved Trace');
    expect(dom.container.textContent).toContain('Resolved from cloud agent session');
    expect(dom.container.textContent).not.toContain('Invalid session ID');
  });

  it('ignores an in-flight cloud agent resolution when the user searches another session', async () => {
    mockTracesById[UUID_TWO] = traceData('Direct Trace');
    await renderAt('?sessionId=agent_race');
    expect(mockReplace).not.toHaveBeenCalled();

    await setInputAndSearch(UUID_TWO);
    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(mockReplace).toHaveBeenCalledWith(
      `/admin/session-traces?sessionId=${encodeURIComponent(UUID_TWO)}`
    );

    // Resolution for agent_race finishes before the URL navigation commits.
    mockResolveDataByAgent['agent_race'] = { session_id: UUID_RACE };
    await rerender();

    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(mockReplace).not.toHaveBeenCalledWith(`/admin/session-traces?sessionId=${UUID_RACE}`);
    expect(mockSessionCalls.some(call => call.sessionId === UUID_RACE)).toBe(false);
    expect(mockContainerTelemetryCalls.some(call => call.sessionId === UUID_RACE)).toBe(false);
    expect(mockMessagesCalls.some(call => call.sessionId === UUID_RACE)).toBe(false);
    expect(mockHistoryCalls.some(call => call.sessionId === UUID_RACE)).toBe(false);
    expect(dom.container.textContent).not.toContain('Resolved from cloud agent session');

    await renderAt(`?sessionId=${UUID_TWO}`);
    expect(dom.container.textContent).toContain('Direct Trace');
    expect(dom.container.textContent).not.toContain('Resolved from cloud agent session');
  });

  it('starts all trace queries immediately when a cloud agent session resolves before navigation commits', async () => {
    mockResolveDataByAgent['agent_immediate'] = { session_id: UUID_ONE };
    mockTracesById[UUID_ONE] = traceData('Immediate Trace');
    mockIsV2Sessions.add(UUID_ONE);
    mockMessagesBySession[UUID_ONE] = {
      messages: [
        {
          info: {
            role: 'assistant',
            providerID: 'provider',
            modelID: 'model',
          },
          parts: [],
        },
      ],
      format: 'v2',
    };

    await renderAt('?sessionId=agent_immediate');

    expect(mockReplace).toHaveBeenCalledWith(`/admin/session-traces?sessionId=${UUID_ONE}`);
    expect(dom.container.textContent).toContain('Immediate Trace');
    expect(dom.container.textContent).toContain('Resolved from cloud agent session');
    expect(mockSessionCalls.at(-1)).toEqual({ sessionId: UUID_ONE, enabled: true });
    expect(mockContainerTelemetryCalls.at(-1)).toEqual({ sessionId: UUID_ONE, enabled: true });
    expect(mockMessagesCalls.at(-1)?.sessionId).toBe(UUID_ONE);
    expect(mockHistoryCalls.at(-1)).toEqual({ sessionId: UUID_ONE, enabled: false });

    await flushDynamicImports();
    expect(mockDynamicModuleKeys).toEqual(['SessionTraceV2Messages']);
    expect(dom.container.querySelector('[data-testid="v2-message"]')).not.toBeNull();
  });

  it('starts container telemetry while session metadata is still loading', async () => {
    await renderAt(`?sessionId=${UUID_ONE}`);

    expect(mockSessionCalls.at(-1)).toEqual({ sessionId: UUID_ONE, enabled: true });
    expect(mockContainerTelemetryCalls.at(-1)).toEqual({ sessionId: UUID_ONE, enabled: true });
    expect(mockMessagesCalls.at(-1)?.sessionId).toBe(UUID_ONE);
  });

  it('does not leak a resolved session from a different cloud agent search', async () => {
    mockResolveDataByAgent['agent_first'] = { session_id: UUID_ONE };
    mockTracesById[UUID_ONE] = traceData('First Trace');
    mockTracesById[UUID_TWO] = traceData('Second Trace');

    await renderAt('?sessionId=agent_first');
    expect(dom.container.textContent).toContain('First Trace');

    await renderAt('?sessionId=agent_second');
    expect(dom.container.textContent).not.toContain('First Trace');
    expect(dom.container.textContent).not.toContain('Resolved from cloud agent session');
    expect(mockSessionCalls.at(-1)).toEqual({ sessionId: null, enabled: true });
    expect(mockContainerTelemetryCalls.at(-1)?.sessionId).toBeNull();
    expect(mockMessagesCalls.at(-1)?.sessionId).toBeNull();
    expect(mockHistoryCalls.at(-1)?.sessionId).toBeNull();

    mockResolveDataByAgent['agent_second'] = { session_id: UUID_TWO };
    await rerender();
    expect(dom.container.textContent).toContain('Second Trace');
    expect(mockSessionCalls.at(-1)).toEqual({ sessionId: UUID_TWO, enabled: true });
  });

  it('writes direct session searches to the URL and loads them from there', async () => {
    mockTracesById[UUID_ONE] = traceData('Searched Trace');

    await renderAt('');
    await setInputAndSearch(UUID_ONE);

    expect(mockReplace).toHaveBeenCalledTimes(1);
    const replaced = mockReplace.mock.calls.at(0)?.[0];
    if (!replaced) throw new Error('No replace recorded');
    const replacedUrl = new URL(replaced, 'https://example.test');
    expect(replacedUrl.pathname).toBe('/admin/session-traces');
    expect(replacedUrl.searchParams.get('sessionId')).toBe(UUID_ONE);

    await renderAt(`?sessionId=${UUID_ONE}`);
    expect(dom.container.textContent).toContain('Searched Trace');
  });

  it('gives the session ID input a programmatic accessible name and submits on Enter', async () => {
    mockTracesById[UUID_ONE] = traceData('Keyboard Trace');

    await renderAt('');
    const input = dom.container.querySelector<HTMLInputElement>('input');
    if (!input) throw new Error('Session ID input missing');

    const ariaLabel = input.getAttribute('aria-label')?.trim();
    const labelledBy = input.getAttribute('aria-labelledby');
    const labelledByText = labelledBy
      ? labelledBy
          .split(/\s+/)
          .map(id => dom.window.document.getElementById(id)?.textContent?.trim())
          .filter(Boolean)
          .join(' ')
      : '';
    const labelForText = input.id
      ? [...dom.window.document.querySelectorAll('label')]
          .filter(label => label.getAttribute('for') === input.id)
          .map(label => label.textContent?.trim())
          .filter(Boolean)
          .join(' ')
      : '';
    const wrappingLabelText = input.closest('label')?.textContent?.trim() ?? '';
    expect(
      [ariaLabel, labelledByText, labelForText, wrappingLabelText].some(
        value => value && value.length > 0
      )
    ).toBe(true);

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
      if (!setter) throw new Error('Input value setter missing');
      setter.call(input, UUID_ONE);
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    await act(async () => {
      const event = new dom.window.Event('keydown', { bubbles: true });
      Object.defineProperty(event, 'key', { value: 'Enter' });
      input.dispatchEvent(event);
      await Promise.resolve();
    });

    expect(mockReplace).toHaveBeenCalledWith(`/admin/session-traces?sessionId=${UUID_ONE}`);
  });

  it('writes encoded cloud agent session searches to the URL instead of local state', async () => {
    await renderAt('');
    await setInputAndSearch('workspace_team/id');

    expect(mockReplace).toHaveBeenCalledTimes(1);
    const rawUrl = mockReplace.mock.calls.at(0)?.[0];
    expect(rawUrl).toBe('/admin/session-traces?sessionId=workspace_team%2Fid');

    await renderAt('?sessionId=workspace_team%2Fid');
    expect(mockResolveCalls.at(-1)).toEqual({ agentId: 'workspace_team/id', enabled: true });
  });

  it('resolves current and retired cloud agent prefixes from the shared contract', async () => {
    for (const id of ['agent_resolve', 'workspace_team/id', 'sess_retired']) {
      await renderAt(`?sessionId=${encodeURIComponent(id)}`);
      expect(mockResolveCalls.at(-1)).toEqual({ agentId: id, enabled: true });
    }
  });

  it('lazy-loads container telemetry only when intervals are available', async () => {
    expect(mockTelemetryModuleInvoked).toBe(false);
    expect(mockDynamicCalls).toHaveLength(3);
    const telemetryCall = mockDynamicCalls[0];
    if (!telemetryCall) throw new Error('Dynamic loader missing');
    expect(telemetryCall.options).toEqual({
      ssr: false,
      loading: expect.any(Function),
    });
    expect(dom.container.querySelector('[data-dynamic-telemetry]')).toBeNull();

    mockContainerTelemetryData = {
      info: {
        cloudAgentSessionId: 'agent_1',
        sandboxId: 'ses-1',
        scope: 'isolated',
        windowStartAt: '2026-01-01T00:00:00.000Z',
        windowEndAt: '2026-01-01T00:10:00.000Z',
        runs: [],
        intervals: [
          {
            id: 'interval-1',
            cloudflareInstanceId: 'durable-object-id',
            sku: { id: 'sku-1', name: 'Small' },
          },
        ],
      },
      metrics: { available: false, reason: 'no_container_intervals' },
    };

    await renderAt(`?sessionId=${UUID_ONE}`);
    await flushDynamicImports();
    expect(dom.container.querySelector('[data-dynamic-telemetry="1"]')).not.toBeNull();
    expect(mockTelemetryModuleInvoked).toBe(true);

    const loader = telemetryCall.loader;
    const Content = await loader();
    expect(typeof Content).toBe('function');
  });

  it('stabilizes the telemetry metricsQuery across unrelated rerenders and updates with new metrics', async () => {
    mockTracesById[UUID_ONE] = traceData('Telemetry Trace');
    const metrics = { available: false as const, reason: 'no_container_intervals' as const };
    mockContainerTelemetryData = {
      info: {
        cloudAgentSessionId: 'agent_1',
        sandboxId: 'ses-1',
        scope: 'isolated',
        windowStartAt: '2026-01-01T00:00:00.000Z',
        windowEndAt: '2026-01-01T00:10:00.000Z',
        runs: [],
        intervals: [
          {
            id: 'interval-1',
            cloudflareInstanceId: 'durable-object-id',
            sku: { id: 'sku-1', name: 'Small' },
          },
        ],
      },
      metrics,
    };

    await renderAt(`?sessionId=${UUID_ONE}`);
    await flushDynamicImports();
    const initialProps = mockTelemetryRenderProps.at(-1);
    if (!initialProps) throw new Error('Telemetry render props missing');

    await rerender();
    expect(mockTelemetryRenderProps.length).toBeGreaterThan(1);
    expect(
      mockTelemetryRenderProps
        .slice(1)
        .every(props => props.metricsQuery === initialProps.metricsQuery)
    ).toBe(true);

    const nextMetrics = { ...metrics };
    mockContainerTelemetryData = { ...mockContainerTelemetryData, metrics: nextMetrics };
    await rerender();
    const updatedProps = mockTelemetryRenderProps.at(-1);
    expect(updatedProps?.metricsQuery).not.toBe(initialProps.metricsQuery);
    expect((updatedProps?.metricsQuery as { data?: unknown } | undefined)?.data).toBe(nextMetrics);
  });

  it('does not load transcript stacks until a session with messages is rendered', async () => {
    expect(mockDynamicModuleKeys).toEqual([]);

    mockTracesById[UUID_ONE] = traceData('Empty Trace');
    mockMessagesBySession[UUID_ONE] = { messages: [], format: 'v1' };
    await renderAt(`?sessionId=${UUID_ONE}`);
    await flushDynamicImports();

    expect(dom.container.textContent).toContain('No messages in this session');
    expect(mockDynamicModuleKeys).toEqual([]);
  });

  it('loads and renders only the V1 transcript stack for V1 sessions', async () => {
    mockTracesById[UUID_ONE] = traceData('V1 Trace');
    mockMessagesBySession[UUID_ONE] = {
      messages: [
        {
          type: 'assistant',
          text: 'hello from v1',
          ts: '2026-01-01T00:00:00.000Z',
        },
      ],
      format: 'v1',
    };

    await renderAt(`?sessionId=${UUID_ONE}`);
    await flushDynamicImports();

    expect(mockDynamicModuleKeys).toEqual(['SessionTraceV1Messages']);
    expect(dom.container.querySelector('[data-testid="v1-message"]')).not.toBeNull();
    expect(dom.container.querySelector('[data-testid="v2-message"]')).toBeNull();
  });

  it('loads and renders only the V2 transcript stack for V2 sessions', async () => {
    mockIsV2Sessions.add(UUID_TWO);
    mockTracesById[UUID_TWO] = traceData('V2 Trace');
    mockMessagesBySession[UUID_TWO] = {
      messages: [
        {
          info: {
            role: 'assistant',
            providerID: 'provider',
            modelID: 'model',
          },
          parts: [],
        },
      ],
      format: 'v2',
    };

    await renderAt(`?sessionId=${UUID_TWO}`);
    await flushDynamicImports();

    expect(mockDynamicModuleKeys).toEqual(['SessionTraceV2Messages']);
    expect(dom.container.querySelector('[data-testid="v2-message"]')).not.toBeNull();
    expect(dom.container.querySelector('[data-testid="v1-message"]')).toBeNull();
  });

  it('keeps raw API conversation history disabled until the download is requested', async () => {
    mockTracesById[UUID_ONE] = traceData('V1 Trace');

    await renderAt(`?sessionId=${UUID_ONE}`);
    expect(mockHistoryCalls.at(-1)).toEqual({ sessionId: UUID_ONE, enabled: false });
    expect(mockHistoryRefetch).not.toHaveBeenCalled();

    mockHistoryRefetch.mockResolvedValue({ data: { history: { messages: ['raw'] } } });
    const button = getRawHistoryHeader().querySelector('button');
    if (!button) throw new Error('Raw history download button missing');
    expect(button.textContent).toContain('Download JSON');

    await act(async () => {
      button.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockHistoryRefetch).toHaveBeenCalledWith(UUID_ONE);
    expect(mockDownloadedFilenames).toEqual([`api-conversation-history-${UUID_ONE}.json`]);
  });

  it('reuses cached raw API conversation history without refetching', async () => {
    mockTracesById[UUID_ONE] = traceData('V1 Trace');
    mockApiHistoryBySession[UUID_ONE] = {
      data: { history: { messages: ['cached'] } },
      isFetched: true,
    };

    await renderAt(`?sessionId=${UUID_ONE}`);
    const button = getRawHistoryHeader().querySelector('button');
    if (!button) throw new Error('Raw history download button missing');

    await act(async () => {
      button.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(mockHistoryRefetch).not.toHaveBeenCalled();
    expect(mockDownloadedFilenames).toEqual([`api-conversation-history-${UUID_ONE}.json`]);
  });

  it('does not download raw API conversation history after switching sessions mid-refetch', async () => {
    let resolveRefetch: (result: MockApiHistoryResult) => void = () => {};
    mockHistoryRefetch.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveRefetch = resolve;
        })
    );
    mockTracesById[UUID_ONE] = traceData('First Trace');
    mockTracesById[UUID_TWO] = traceData('Second Trace');

    await renderAt(`?sessionId=${UUID_ONE}`);
    const button = getRawHistoryHeader().querySelector('button');
    if (!button) throw new Error('Raw history download button missing');
    await act(async () => {
      button.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(mockHistoryRefetch).toHaveBeenCalledTimes(1);

    await renderAt(`?sessionId=${UUID_TWO}`);
    await act(async () => {
      resolveRefetch({ data: { history: { messages: ['stale'] } } });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockDownloadedFilenames).toEqual([]);
  });

  it('shows no raw API conversation history download button for V2 sessions', async () => {
    mockIsV2Sessions.add(UUID_TWO);
    mockTracesById[UUID_TWO] = traceData('V2 Trace');

    await renderAt(`?sessionId=${UUID_TWO}`);

    expect(mockHistoryCalls.at(-1)).toEqual({ sessionId: UUID_TWO, enabled: false });
    expect(dom.container.textContent).toContain('No API conversation history available');
    expect(getRawHistoryHeader().querySelector('button')).toBeNull();
  });

  it('surfaces raw API conversation history errors and empty results after a lazy download attempt', async () => {
    mockTracesById[UUID_ONE] = traceData('V1 Trace');
    mockHistoryRefetch.mockRejectedValueOnce(new Error('History read failed'));

    await renderAt(`?sessionId=${UUID_ONE}`);
    const button = getRawHistoryHeader().querySelector('button');
    if (!button) throw new Error('Raw history download button missing');
    await act(async () => {
      button.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockDownloadedFilenames).toEqual([]);

    mockApiHistoryBySession[UUID_ONE] = {
      isFetched: true,
      isError: true,
      error: { message: 'History read failed' },
    };
    await renderAt(`?sessionId=${UUID_ONE}`);
    expect(dom.container.textContent).toContain('History read failed');

    mockApiHistoryBySession[UUID_ONE] = { data: { history: null }, isFetched: true };
    await renderAt(`?sessionId=${UUID_ONE}`);
    expect(dom.container.textContent).toContain('No API conversation history available');
    expect(mockDownloadedFilenames).toEqual([]);
  });
});
