import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { WorkspaceArtifactEntry } from '@kilocode/worker-utils/cloud-agent-workspace-artifacts';
import type { SandboxStatusSnapshot } from '@/routers/cloud-agent-next-schemas';
import type * as ReactModule from 'react';
import type * as WorkspaceArtifactsModule from './workspace-artifacts';
import { publishSandboxStatusPush } from './sandbox-status-push';

type WorkspaceListQuery = (input: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>;
type SandboxStatusQuery = (input: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>;
const mockListWorkspaceArtifacts = jest.fn<WorkspaceListQuery>();
const mockGetSandboxStatus = jest.fn<SandboxStatusQuery>();

jest.mock('jotai', () => ({
  useAtomValue: () => undefined,
}));

jest.mock('./CloudAgentProvider', () => ({
  useManager: () => ({ atoms: { workspaceArtifactsRefresh: null } }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useRawTRPCClient: () => ({
    cloudAgentNext: {
      getSandboxStatus: { query: mockGetSandboxStatus },
      listWorkspaceArtifacts: { query: mockListWorkspaceArtifacts },
      getWorkspaceArtifactDownloadUrl: { query: jest.fn() },
      deleteWorkspaceArtifact: { mutate: jest.fn() },
    },
    organizations: {
      cloudAgentNext: {
        getSandboxStatus: { query: mockGetSandboxStatus },
        listWorkspaceArtifacts: { query: mockListWorkspaceArtifacts },
        getWorkspaceArtifactDownloadUrl: { query: jest.fn() },
        deleteWorkspaceArtifact: { mutate: jest.fn() },
      },
    },
  }),
}));

jest.mock('./workspace-artifacts', () => {
  const actual = jest.requireActual<typeof WorkspaceArtifactsModule>('./workspace-artifacts');
  return {
    ...actual,
    groupWorkspaceArtifactsByFolder: jest.fn(actual.groupWorkspaceArtifactsByFolder),
  };
});

jest.mock('@/components/ui/button', () => {
  const react = jest.requireActual<typeof ReactModule>('react');
  return {
    Button: ({
      children,
      variant: _variant,
      size: _size,
      asChild: _asChild,
      ...props
    }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
      children?: ReactNode;
      variant?: string;
      size?: string;
      asChild?: boolean;
    }) => react.createElement('button', props, children),
  };
});

jest.mock('@/components/ui/sheet', () => {
  const react = jest.requireActual<typeof ReactModule>('react');
  const SheetOpenContext = react.createContext(false);
  const block =
    (tag: string) =>
    ({ children }: { children?: ReactNode }) =>
      react.createElement(tag, null, children);
  return {
    Sheet: ({ children, open = false }: { children?: ReactNode; open?: boolean }) =>
      react.createElement(
        SheetOpenContext.Provider,
        { value: open },
        react.createElement('div', { 'data-sheet-open': String(open) }, children)
      ),
    SheetClose: ({ children }: { children?: ReactNode }) =>
      react.createElement(react.Fragment, null, children),
    SheetContent: ({
      children,
      portalContainer: _portalContainer,
      ...props
    }: React.HTMLAttributes<HTMLDivElement> & {
      children?: ReactNode;
      portalContainer?: unknown;
    }) => {
      const open = react.useContext(SheetOpenContext);
      return open
        ? react.createElement('div', props, children)
        : react.createElement('div', { 'data-sheet-content': 'closed' });
    },
    SheetHeader: block('header'),
    SheetTitle: block('h2'),
  };
});

jest.mock('@/components/ui/alert-dialog', () => ({
  AlertDialog: () => null,
  AlertDialogAction: () => null,
  AlertDialogCancel: () => null,
  AlertDialogContent: () => null,
  AlertDialogDescription: () => null,
  AlertDialogFooter: () => null,
  AlertDialogHeader: () => null,
  AlertDialogTitle: () => null,
}));

import type * as WorkspaceArtifactsComponentModule from './WorkspaceArtifacts';

let WorkspaceArtifactsButton: typeof WorkspaceArtifactsComponentModule.WorkspaceArtifactsButton;
let WorkspaceArtifactsView: typeof WorkspaceArtifactsComponentModule.WorkspaceArtifactsView;
let getWorkspaceArtifactsQueryKey: typeof WorkspaceArtifactsModule.getWorkspaceArtifactsQueryKey;
let groupWorkspaceArtifactsByFolder: typeof WorkspaceArtifactsModule.groupWorkspaceArtifactsByFolder;

beforeAll(async () => {
  ({ getWorkspaceArtifactsQueryKey, groupWorkspaceArtifactsByFolder } =
    await import('./workspace-artifacts'));
  ({ WorkspaceArtifactsButton, WorkspaceArtifactsView } = await import('./WorkspaceArtifacts'));
});

type LinkedomParseHtml = (html: string) => {
  document: Document;
  window: typeof globalThis & { Event: typeof Event };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { parseHTML } = requireFromNext('linkedom') as { parseHTML: LinkedomParseHtml };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const name of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'self']) {
    previous.set(name, Object.getOwnPropertyDescriptor(globals, name));
  }
  const replacements = {
    React,
    window,
    document,
    self: window,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [name, value] of Object.entries(replacements)) {
    Object.defineProperty(globals, name, { value, configurable: true, writable: true });
  }
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container,
    window,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globals, name, descriptor);
        else Reflect.deleteProperty(globals, name);
      }
    },
  };
}

const active: SandboxStatusSnapshot = {
  status: 'active',
  provider: 'Cloudflare',
  observedAt: 100,
  detailCode: 'sandbox_ready',
  inactivityTimeoutMs: 300_000,
  estimatedSleepAt: 300_001,
};

const sleeping: SandboxStatusSnapshot = {
  ...active,
  status: 'sleeping',
  detailCode: 'sandbox_stopped',
  estimatedSleepAt: null,
};

function entry(relativePath: string, sizeBytes = 1_024): WorkspaceArtifactEntry {
  return {
    relativePath,
    contentHash: 'a'.repeat(64),
    sizeBytes,
    contentType: 'application/octet-stream',
    updatedAt: 1_000,
  };
}

function uniqueId(prefix: string) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2)}`;
}

describe('WorkspaceArtifacts', () => {
  let root: Root;
  let dom: ReturnType<typeof installDom>;
  let queryClient: QueryClient;

  async function settle() {
    for (let index = 0; index < 6; index++) {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }
  }

  function render(element: React.ReactElement) {
    act(() => {
      root.render(createElement(QueryClientProvider, { client: queryClient }, element));
    });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: Infinity, retry: false } },
    });
    mockGetSandboxStatus.mockResolvedValue(active);
    mockListWorkspaceArtifacts.mockResolvedValue({ entries: [], revision: 0 });
    dom = installDom();
    root = createRoot(dom.container);
  });

  afterEach(() => {
    act(() => root.unmount());
    queryClient.clear();
    dom.cleanup();
    jest.restoreAllMocks();
  });

  it('reads the shared cache for the button summary without issuing a list request', async () => {
    const session = uniqueId('artifacts_button');
    queryClient.setQueryData(
      getWorkspaceArtifactsQueryKey({ userId: 'user_1', cloudAgentSessionId: session }),
      { entries: [entry('reports/weekly.pdf', 1_024)], revision: 1 }
    );
    render(
      createElement(WorkspaceArtifactsButton, {
        userId: 'user_1',
        cloudAgentSessionId: session,
        open: false,
        onToggle: jest.fn(),
      })
    );
    await settle();

    const button = dom.container.querySelector('button');
    expect(button?.getAttribute('title')).toBe('1 artifact, 1 KB saved');
    expect(button?.getAttribute('aria-description')).toBe('1 artifact, 1 KB saved');
    expect(mockListWorkspaceArtifacts).not.toHaveBeenCalled();
  });

  it('defaults the button title when the cache is empty and stays request-free', async () => {
    const session = uniqueId('artifacts_button_empty');
    render(
      createElement(WorkspaceArtifactsButton, {
        userId: 'user_1',
        cloudAgentSessionId: session,
        open: false,
        onToggle: jest.fn(),
      })
    );
    await settle();

    const button = dom.container.querySelector('button');
    expect(button?.getAttribute('title')).toBe('Saved artifacts');
    expect(button?.getAttribute('aria-description')).toBeNull();
    expect(mockListWorkspaceArtifacts).not.toHaveBeenCalled();
  });

  it('reuses fresh list data across panel open and close toggles', async () => {
    const session = uniqueId('artifacts_open');
    mockListWorkspaceArtifacts.mockResolvedValue({
      entries: [entry('reports/weekly.pdf')],
      revision: 1,
    });
    const viewProps = {
      userId: 'user_1',
      cloudAgentSessionId: session,
      open: false,
      readOnly: false,
      onOpenChange: jest.fn(),
    };
    render(createElement(WorkspaceArtifactsView, viewProps));
    await settle();
    expect(mockListWorkspaceArtifacts).not.toHaveBeenCalled();

    render(createElement(WorkspaceArtifactsView, { ...viewProps, open: true }));
    await settle();
    expect(mockListWorkspaceArtifacts).toHaveBeenCalledTimes(1);

    render(createElement(WorkspaceArtifactsView, { ...viewProps, open: false }));
    await settle();
    render(createElement(WorkspaceArtifactsView, { ...viewProps, open: true }));
    await settle();
    expect(mockListWorkspaceArtifacts).toHaveBeenCalledTimes(1);
  });

  it('refetches when the panel reopens after the 30s freshness window', async () => {
    const session = uniqueId('artifacts_stale');
    let now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    mockListWorkspaceArtifacts.mockResolvedValue({
      entries: [entry('reports/weekly.pdf')],
      revision: 1,
    });
    const viewProps = {
      userId: 'user_1',
      cloudAgentSessionId: session,
      open: true,
      readOnly: false,
      onOpenChange: jest.fn(),
    };
    render(createElement(WorkspaceArtifactsView, viewProps));
    await settle();
    expect(mockListWorkspaceArtifacts).toHaveBeenCalledTimes(1);

    render(createElement(WorkspaceArtifactsView, { ...viewProps, open: false }));
    await settle();
    now += 31_000;
    render(createElement(WorkspaceArtifactsView, { ...viewProps, open: true }));
    await settle();
    expect(mockListWorkspaceArtifacts).toHaveBeenCalledTimes(2);
    nowSpy.mockRestore();
  });

  it('does not subscribe to sandbox status or render panel content while closed', async () => {
    const session = uniqueId('artifacts_closed');
    let renderCount = 0;
    const viewProps = {
      userId: 'user_1',
      cloudAgentSessionId: session,
      open: false,
      readOnly: false,
      onOpenChange: jest.fn(),
    };
    act(() => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(
            React.Profiler,
            { id: 'workspace-artifacts', onRender: () => renderCount++ },
            createElement(WorkspaceArtifactsView, viewProps)
          )
        )
      );
    });
    await settle();

    expect(dom.container.querySelector('#workspace-artifacts-panel')).toBeNull();
    expect(dom.container.querySelector('[data-sheet-open="false"]')).not.toBeNull();
    const rendersAfterMount = renderCount;
    publishSandboxStatusPush({
      scopeId: session,
      sessionId: session,
      snapshot: sleeping,
    });
    await settle();

    expect(renderCount).toBe(rendersAfterMount);
    expect(dom.container.querySelector('#workspace-artifacts-panel')).toBeNull();
    expect(mockGetSandboxStatus).not.toHaveBeenCalled();
  });

  it('keeps the sheet content mounted on close so the exit animation can run', async () => {
    const session = uniqueId('artifacts_close_transition');
    const viewProps = {
      userId: 'user_1',
      cloudAgentSessionId: session,
      open: true,
      readOnly: false,
      onOpenChange: jest.fn(),
    };
    render(createElement(WorkspaceArtifactsView, viewProps));
    await settle();
    expect(dom.container.querySelector('#workspace-artifacts-panel')).not.toBeNull();

    render(createElement(WorkspaceArtifactsView, { ...viewProps, open: false }));
    await settle();

    expect(dom.container.querySelector('[data-sheet-open="false"]')).not.toBeNull();
    expect(dom.container.querySelector('[data-sheet-content="closed"]')).not.toBeNull();
    expect(dom.container.querySelector('#workspace-artifacts-panel')).toBeNull();
  });

  it('reads the shared sandbox snapshot and skips grouping while closed', async () => {
    const session = uniqueId('artifacts_shared_status');
    queryClient.setQueryData(
      getWorkspaceArtifactsQueryKey({ userId: 'user_1', cloudAgentSessionId: session }),
      { entries: [entry('reports/weekly.pdf')], revision: 1 }
    );
    const groupingMock = jest.mocked(groupWorkspaceArtifactsByFolder);
    const viewProps = {
      userId: 'user_1',
      cloudAgentSessionId: session,
      open: false,
      readOnly: false,
      onOpenChange: jest.fn(),
    };
    render(createElement(WorkspaceArtifactsView, viewProps));
    await settle();
    expect(groupingMock).not.toHaveBeenCalled();

    publishSandboxStatusPush({
      scopeId: session,
      sessionId: session,
      snapshot: sleeping,
    });
    render(createElement(WorkspaceArtifactsView, { ...viewProps, open: true }));
    await settle();

    expect(mockGetSandboxStatus).not.toHaveBeenCalled();
    expect(groupingMock).toHaveBeenCalled();
    expect(dom.container.querySelector('#workspace-artifacts-panel')).not.toBeNull();
    expect(dom.container.textContent).toContain('The sandbox is not running.');
  });

  it('refreshes only the artifact list from the Refresh action', async () => {
    const session = uniqueId('artifacts_refresh');
    mockListWorkspaceArtifacts.mockResolvedValue({ entries: [], revision: 0 });
    render(
      createElement(WorkspaceArtifactsView, {
        userId: 'user_1',
        cloudAgentSessionId: session,
        open: true,
        readOnly: false,
        onOpenChange: jest.fn(),
      })
    );
    await settle();
    expect(mockListWorkspaceArtifacts).toHaveBeenCalledTimes(1);

    const refreshButton = Array.from(dom.container.querySelectorAll('button')).find(button =>
      button.textContent?.includes('Refresh')
    );
    expect(refreshButton).toBeDefined();
    act(() => {
      refreshButton!.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    });
    await settle();

    expect(mockListWorkspaceArtifacts).toHaveBeenCalledTimes(2);
    expect(mockGetSandboxStatus).not.toHaveBeenCalled();
  });

  it('memoizes folder grouping across unrelated panel rerenders', async () => {
    const session = uniqueId('artifacts_grouping');
    mockListWorkspaceArtifacts.mockResolvedValue({
      entries: [entry('reports/z.pdf'), entry('reports/a.pdf')],
      revision: 1,
    });
    const viewProps = {
      userId: 'user_1',
      cloudAgentSessionId: session,
      open: true,
      readOnly: false,
      onOpenChange: jest.fn(),
    };
    render(createElement(WorkspaceArtifactsView, viewProps));
    await settle();

    const groupingMock = jest.mocked(groupWorkspaceArtifactsByFolder);
    const callsAfterLoad = groupingMock.mock.calls.length;
    expect(callsAfterLoad).toBeGreaterThan(0);

    render(createElement(WorkspaceArtifactsView, { ...viewProps, readOnly: true }));
    await settle();
    expect(groupingMock.mock.calls.length).toBe(callsAfterLoad);
  });
});
