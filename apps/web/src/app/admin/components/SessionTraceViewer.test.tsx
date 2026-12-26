import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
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
type MockDynamicOptions = { ssr?: boolean; loading?: () => React.ReactNode };
type MockTelemetryLoader = () => Promise<unknown>;
const mockDynamicCalls: Array<{
  loader: MockTelemetryLoader;
  options?: MockDynamicOptions;
}> = [];
let mockResolveDataByAgent: Record<string, { session_id: string } | undefined> = {};
let mockSessionCalls: Array<{ sessionId: string | null; enabled: boolean }> = [];
let mockResolveCalls: Array<{ agentId: string | null; enabled: boolean }> = [];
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
    return function MockDynamicTelemetry({ info }: { info: { intervals: unknown[] } }) {
      return createElement('div', { 'data-dynamic-telemetry': String(info.intervals.length) });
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
  useAdminSessionContainerTelemetry: () => ({
    data: mockContainerTelemetryData,
    isLoading: false,
    isError: false,
    error: null,
  }),
  useAdminSessionMessages: () => ({
    data: undefined,
    isLoading: false,
    isError: false,
    error: null,
  }),
  useAdminApiConversationHistory: () => ({
    data: undefined,
    isLoading: false,
    isError: false,
    error: null,
  }),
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
  MessageBubble: () => null,
}));

jest.mock('@/components/cloud-agent/MessageErrorBoundary', () => ({
  MessageErrorBoundary: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
}));

jest.mock('@/components/cloud-agent-next/legacy-session-types', () => ({
  convertToCloudMessages: () => [],
}));

jest.mock('@/components/cloud-agent-next/assistant-ui/CloudThread', () => ({
  CloudReadOnlyThread: () => null,
}));

jest.mock('@/components/cloud-agent-next/assistant-ui/CloudMessage', () => ({
  CloudMessage: () => null,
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
  isNewSession: () => false,
}));

jest.mock('./SessionContainerTelemetry', () => {
  mockTelemetryModuleInvoked = true;
  return {
    SessionContainerTelemetryContent: () => null,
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
    mockSessionCalls = [];
    mockResolveCalls = [];
    mockReplace.mockClear();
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

    await renderAt(`?sessionId=${UUID_TWO}`);
    expect(dom.container.textContent).toContain('Direct Trace');
    expect(dom.container.textContent).not.toContain('Resolved from cloud agent session');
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
    expect(mockDynamicCalls).toHaveLength(1);
    expect(mockDynamicCalls[0]?.options).toEqual({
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
    expect(dom.container.querySelector('[data-dynamic-telemetry="1"]')).not.toBeNull();
    expect(mockTelemetryModuleInvoked).toBe(false);

    const loader = mockDynamicCalls[0]?.loader;
    if (!loader) throw new Error('Dynamic loader missing');
    const Content = await loader();
    expect(typeof Content).toBe('function');
    expect(mockTelemetryModuleInvoked).toBe(true);
  });
});
