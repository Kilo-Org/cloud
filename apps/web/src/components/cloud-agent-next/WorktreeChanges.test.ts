import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  focusManager,
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query';
import type { GetWorktreeChangesOutput } from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import type {
  WorktreeChangesButton as WorktreeChangesButtonComponent,
  WorktreeChangesView as WorktreeChangesViewComponent,
} from './WorktreeChanges';
import { getWorktreeChangesQueryKey } from './worktree-changes';

type ReadOptions = { signal?: AbortSignal | null; context?: Record<string, unknown> };
const mockReadChanges =
  jest.fn<
    (
      input: { cloudAgentSessionId: string; organizationId?: string },
      options: ReadOptions
    ) => Promise<GetWorktreeChangesOutput>
  >();
const mockRefreshChanges = jest.fn<
  (input: { cloudAgentSessionId: string; organizationId?: string }) => Promise<{
    snapshot: GetWorktreeChangesOutput['snapshot'];
  }>
>();
let mockRefreshSignal: {
  cloudSessionId: string;
  revision?: number;
  connectionVersion?: number;
} | null = null;

jest.mock('jotai', () => ({
  useAtomValue: () => mockRefreshSignal,
}));

jest.mock('./CloudAgentProvider', () => ({
  useManager: () => ({ atoms: { worktreeChangesRefresh: null } }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useRawTRPCClient: () => ({
    cloudAgentNext: {
      getWorktreeChanges: { query: mockReadChanges },
      refreshWorktreeChanges: { mutate: mockRefreshChanges },
    },
    organizations: {
      cloudAgentNext: {
        getWorktreeChanges: { query: mockReadChanges },
        refreshWorktreeChanges: { mutate: mockRefreshChanges },
      },
    },
  }),
}));

type MockFilePaneProps = { path: string; mode?: string; onModeChange: (mode: string) => void };
const mockFilePaneRenders: MockFilePaneProps[] = [];

jest.mock('./WorktreeFilePane', () => ({
  WorktreeFilePane: (props: MockFilePaneProps) => {
    mockFilePaneRenders.push(props);
    return null;
  },
}));

jest.mock('@/hooks/useLocalStorage', () => ({
  useLocalStorage: () => ['flat', jest.fn()],
}));

jest.mock('@/hooks/useResizableSidebar', () => ({
  useResizableSidebar: () => ({ width: 448, startDrag: jest.fn() }),
}));

jest.mock('@/components/ui/button', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    Button: ({
      children,
      variant: _variant,
      size: _size,
      ...props
    }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
      variant?: string;
      size?: string;
      children?: React.ReactNode;
    }) => react.createElement('button', props, children),
  };
});

jest.mock('@/components/ui/tooltip', () => {
  const react = jest.requireActual<typeof React>('react');
  const wrap = (tag: string) => {
    return ({ children }: { children?: React.ReactNode }) =>
      react.createElement(tag, null, children);
  };
  return {
    Tooltip: wrap('div'),
    TooltipTrigger: wrap('span'),
    TooltipContent: wrap('div'),
  };
});

jest.mock('@/components/ui/tabs', () => {
  const react = jest.requireActual<typeof React>('react');
  const wrap = (tag: string) => {
    return ({ children }: { children?: React.ReactNode }) =>
      react.createElement(tag, null, children);
  };
  return {
    Tabs: wrap('div'),
    TabsList: wrap('div'),
    TabsTrigger: wrap('button'),
    TabsContent: wrap('div'),
  };
});

jest.mock('@/components/ui/collapsible', () => {
  const react = jest.requireActual<typeof React>('react');
  const wrap = (tag: string) => {
    return ({ children }: { children?: React.ReactNode }) =>
      react.createElement(tag, null, children);
  };
  return {
    Collapsible: wrap('div'),
    CollapsibleTrigger: wrap('div'),
    CollapsibleContent: wrap('div'),
  };
});

let WorktreeChangesButton: typeof WorktreeChangesButtonComponent;
let WorktreeChangesView: typeof WorktreeChangesViewComponent;

beforeAll(async () => {
  ({ WorktreeChangesButton, WorktreeChangesView } = await import('./WorktreeChanges'));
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
  for (const name of [
    'React',
    'IS_REACT_ACT_ENVIRONMENT',
    'window',
    'document',
    'HTMLElement',
    'Element',
    'Node',
    'Event',
    'self',
  ]) {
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
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globals, name, descriptor);
        else Reflect.deleteProperty(globals, name);
      }
    },
  };
}

function saved(
  revision: number,
  capturedAt = '2020-01-01T00:00:00.000Z'
): GetWorktreeChangesOutput {
  return {
    snapshot: {
      schemaVersion: 2,
      revision,
      capturedAt,
      comparison: {
        baseRef: 'origin/main',
        mergeBase: 'a'.repeat(40),
        head: 'b'.repeat(40),
      },
      files: [
        {
          path: 'src/a.ts',
          revision,
          status: 'modified',
          additions: 2,
          deletions: 1,
          tracked: true,
          binary: false,
          countsComplete: true,
        },
      ],
      truncated: false,
    },
  };
}

function freshSaved(revision: number): GetWorktreeChangesOutput {
  return saved(revision, new Date().toISOString());
}

const userId = 'user-1';
const cloudAgentSessionId = 'workspace_00000000-0000-0000-0000-000000000000';

describe('WorktreeChangesButton', () => {
  let root: Root;
  let dom: ReturnType<typeof installDom>;
  let queryClient: QueryClient;
  const queryKey = getWorktreeChangesQueryKey({ userId, cloudAgentSessionId });
  const baseButtonProps = {
    userId,
    cloudAgentSessionId,
    open: false,
    onToggle: jest.fn(),
  };

  function renderButton(open = false) {
    act(() =>
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(WorktreeChangesButton, { ...baseButtonProps, open })
        )
      )
    );
  }

  function renderView(open = true) {
    act(() =>
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(WorktreeChangesView, {
            userId,
            cloudAgentSessionId,
            open,
          })
        )
      )
    );
  }

  function renderBoth(open: boolean) {
    act(() =>
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(
            React.Fragment,
            null,
            createElement(WorktreeChangesButton, { ...baseButtonProps, open: false }),
            createElement(WorktreeChangesView, {
              userId,
              cloudAgentSessionId,
              open,
            })
          )
        )
      )
    );
  }

  async function settle() {
    for (let index = 0; index < 4; index++) {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }
  }

  beforeEach(() => {
    mockRefreshSignal = null;
    mockFilePaneRenders.length = 0;
    dom = installDom();
    root = createRoot(dom.container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: Infinity, retryDelay: 0 } },
    });
    mockReadChanges.mockReset().mockImplementation(async () => saved(1));
    mockRefreshChanges.mockReset().mockImplementation(async () => ({
      snapshot: saved(1).snapshot,
    }));
  });

  afterEach(() => {
    act(() => root.unmount());
    queryClient.clear();
    focusManager.setFocused(true);
    onlineManager.setOnline(true);
    dom.cleanup();
  });

  it('does not fetch when mounted closed without cached changes', async () => {
    renderButton(false);
    await settle();

    expect(mockReadChanges).not.toHaveBeenCalled();
  });

  it('does not fetch when closed on mount, focus, reconnect, or push and renders cached changes', async () => {
    queryClient.setQueryData(queryKey, saved(1));
    renderButton(false);
    await settle();

    expect(mockReadChanges).not.toHaveBeenCalled();
    const button = dom.container.querySelector('button');
    expect(button?.getAttribute('aria-description')).toBe(
      '1 changed file, 2 additions, 1 deletions'
    );
    expect(dom.container.textContent).toContain('Changes · 1 file');

    focusManager.setFocused(false);
    focusManager.setFocused(true);
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    await settle();
    expect(mockReadChanges).not.toHaveBeenCalled();

    mockRefreshSignal = {
      cloudSessionId: cloudAgentSessionId,
      revision: 2,
      connectionVersion: 1,
    };
    renderButton(false);
    await settle();

    expect(mockReadChanges).not.toHaveBeenCalled();
    expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
  });

  it('invalidates a cached snapshot superseded before mount without fetching while closed', async () => {
    queryClient.setQueryData(queryKey, saved(1));
    mockRefreshSignal = {
      cloudSessionId: cloudAgentSessionId,
      revision: 2,
      connectionVersion: 1,
    };

    renderButton(false);
    await settle();

    expect(mockReadChanges).not.toHaveBeenCalled();
    expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
  });

  it('fetches once when the panel opens and runs the opening refresh', async () => {
    renderView(true);
    await settle();

    expect(mockReadChanges).toHaveBeenCalledTimes(1);
    expect(mockRefreshChanges).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData<GetWorktreeChangesOutput>(queryKey)).toEqual(saved(1));
  });

  it('skips the opening refresh for a fresh snapshot and ignores another session revision', async () => {
    mockReadChanges.mockResolvedValue(freshSaved(1));
    mockRefreshSignal = {
      cloudSessionId: 'workspace_00000000-0000-0000-0000-000000000001',
      revision: 99,
      connectionVersion: 1,
    };
    renderView(true);
    await settle();

    expect(mockReadChanges).toHaveBeenCalledTimes(1);
    expect(mockRefreshChanges).not.toHaveBeenCalled();
  });

  it('runs the opening refresh when the same session announced a newer revision', async () => {
    mockReadChanges.mockResolvedValue(freshSaved(1));
    mockRefreshSignal = {
      cloudSessionId: cloudAgentSessionId,
      revision: 2,
      connectionVersion: 1,
    };
    renderView(true);
    await settle();

    expect(mockRefreshChanges).toHaveBeenCalledTimes(1);
  });

  it('runs the opening refresh for a stale snapshot', async () => {
    mockReadChanges.mockResolvedValue(saved(1, '2020-01-01T00:00:00.000Z'));
    renderView(true);
    await settle();

    expect(mockRefreshChanges).toHaveBeenCalledTimes(1);
  });

  it('runs the opening refresh when no snapshot exists', async () => {
    mockReadChanges.mockResolvedValue({ snapshot: null });
    renderView(true);
    await settle();

    expect(mockRefreshChanges).toHaveBeenCalledTimes(1);
  });

  it('runs the opening refresh when the saved read fails', async () => {
    mockReadChanges.mockRejectedValue(
      Object.assign(new Error('not found'), { data: { httpStatus: 404 } })
    );
    renderView(true);
    await settle();

    expect(mockReadChanges).toHaveBeenCalledTimes(1);
    expect(mockRefreshChanges).toHaveBeenCalledTimes(1);
  });

  it('keeps the manual refresh available for a fresh snapshot', async () => {
    mockReadChanges.mockResolvedValue(freshSaved(1));
    renderView(true);
    await settle();

    expect(mockRefreshChanges).not.toHaveBeenCalled();
    const button = dom.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh changes"]'
    );
    expect(button).not.toBeNull();
    act(() => {
      button?.click();
    });
    await settle();

    expect(mockRefreshChanges).toHaveBeenCalledTimes(1);
  });

  it('derives the selected file mode synchronously and resets it for a new selection', async () => {
    const data = saved(1);
    const first = data.snapshot!.files[0];
    data.snapshot!.files.push({ ...first, path: 'src/b.ts' });
    queryClient.setQueryData(queryKey, data);

    renderView(true);
    await settle();

    const latest = () => mockFilePaneRenders.at(-1);
    expect(latest()?.path).toBe('src/a.ts');
    expect(latest()?.mode).toBe('diff');

    act(() => latest()?.onModeChange('expanded'));
    expect(latest()?.path).toBe('src/a.ts');
    expect(latest()?.mode).toBe('expanded');

    act(() => latest()?.onModeChange('expanded'));
    expect(latest()?.mode).toBe('expanded');

    const nextFile = dom.container.querySelector<HTMLButtonElement>('button[title="src/b.ts"]');
    expect(nextFile).not.toBeNull();
    act(() => nextFile?.click());

    const nextFileRenders = mockFilePaneRenders.filter(props => props.path === 'src/b.ts');
    expect(nextFileRenders.length).toBeGreaterThan(0);
    expect(nextFileRenders.every(props => props.mode === 'diff')).toBe(true);
  });

  it('keeps refetching an active shared observer when the button stays closed', async () => {
    renderBoth(true);
    await settle();
    expect(mockReadChanges).toHaveBeenCalledTimes(1);

    mockReadChanges.mockResolvedValue(saved(2));
    mockRefreshSignal = {
      cloudSessionId: cloudAgentSessionId,
      revision: 2,
      connectionVersion: 1,
    };
    renderBoth(true);
    await settle();

    expect(mockReadChanges).toHaveBeenCalledTimes(2);
    expect(queryClient.getQueryData<GetWorktreeChangesOutput>(queryKey)).toEqual(saved(2));
  });
});
