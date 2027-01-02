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
import type {
  GetWorktreeChangesOutput,
  WorktreeFileRecord,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import type { WorktreeFileViewMode } from './workspace-tabs';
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
const mockFilePaneRenders: Array<{ path: string; mode: string }> = [];

jest.mock('jotai', () => ({
  useAtomValue: () => mockRefreshSignal,
}));

jest.mock(
  '@pierre/diffs',
  () => ({
    getFiletypeFromFileName: () => 'text',
    getHighlighterOptions: () => ({}),
    preloadHighlighter: async () => {},
  }),
  { virtual: true }
);

jest.mock(
  '@pierre/diffs/react',
  () => ({
    File: () => null,
    FileDiff: () => null,
  }),
  { virtual: true }
);

jest.mock('react-markdown', () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock('remark-gfm', () => ({
  __esModule: true,
  default: () => {},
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

jest.mock('./WorktreeFilePane', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    WorktreeFilePane: ({
      path,
      mode,
      onModeChange,
    }: {
      path: string;
      mode: string;
      onModeChange?: (mode: string) => void;
    }) => {
      mockFilePaneRenders.push({ path, mode });
      return react.createElement(
        'div',
        { 'data-file-pane-path': path, 'data-file-pane-mode': mode },
        react.createElement(
          'button',
          {
            type: 'button',
            'data-file-pane-preview': '',
            onClick: () => onModeChange?.('preview'),
          },
          'Set preview'
        )
      );
    },
  };
});

jest.mock('@/hooks/useLocalStorage', () => ({
  useLocalStorage: () => ['flat', jest.fn()],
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
    document,
    window,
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

function savedFiles(
  paths: string[],
  revision: number,
  capturedAt = '2020-01-01T00:00:00.000Z'
): GetWorktreeChangesOutput {
  const output = saved(revision, capturedAt);
  const file = output.snapshot?.files[0];
  if (!output.snapshot || !file) throw new Error('saved snapshot fixture missing');
  return {
    ...output,
    snapshot: {
      ...output.snapshot,
      files: paths.map(path => ({ ...file, path })),
    },
  };
}

const userId = 'user-1';
const cloudAgentSessionId = 'workspace_00000000-0000-0000-0000-000000000000';

describe('WorktreeChangesButton', () => {
  let root: Root;
  let dom: ReturnType<typeof installDom>;
  let queryClient: QueryClient;
  let restoreMatchMedia: (() => void) | null = null;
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
    restoreMatchMedia = null;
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
    restoreMatchMedia?.();
    restoreMatchMedia = null;
    dom.cleanup();
  });

  function installMatchMedia(initialMatches: boolean) {
    let matches = initialMatches;
    const listeners = new Set<(event: MediaQueryListEvent) => void>();
    const mediaQueryList = {
      media: '(min-width: 640px)',
      get matches() {
        return matches;
      },
      onchange: null,
      addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
        listeners.add(listener);
      },
      removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
        listeners.delete(listener);
      },
      addListener: (listener: (event: MediaQueryListEvent) => void) => {
        listeners.add(listener);
      },
      removeListener: (listener: (event: MediaQueryListEvent) => void) => {
        listeners.delete(listener);
      },
      dispatchEvent: () => true,
    };
    const previousMatchMedia = Object.getOwnPropertyDescriptor(dom.window, 'matchMedia');
    Object.defineProperty(dom.window, 'matchMedia', {
      value: () => mediaQueryList,
      configurable: true,
      writable: true,
    });
    restoreMatchMedia = () => {
      if (previousMatchMedia) {
        Object.defineProperty(dom.window, 'matchMedia', previousMatchMedia);
      } else {
        Reflect.deleteProperty(dom.window, 'matchMedia');
      }
    };
    return {
      listenerCount: () => listeners.size,
      setMatches: (next: boolean) => {
        matches = next;
        act(() => {
          for (const listener of listeners) {
            listener({ matches: next } as MediaQueryListEvent);
          }
        });
      },
    };
  }

  it('does not mount the hidden diff pane on a mobile list until a file is selected', async () => {
    const media = installMatchMedia(false);
    mockReadChanges.mockResolvedValue(
      savedFiles(['src/a.ts', 'src/b.ts'], 1, new Date().toISOString())
    );
    renderView(true);
    await settle();

    expect(dom.container.querySelector('[data-file-pane-path]')).toBeNull();
    expect(mockFilePaneRenders).toHaveLength(0);

    const fileButton = Array.from(dom.container.querySelectorAll<HTMLButtonElement>('button')).find(
      button => button.textContent?.includes('src/b.ts')
    );
    act(() => fileButton?.click());

    expect(
      dom.container.querySelector('[data-file-pane-path]')?.getAttribute('data-file-pane-path')
    ).toBe('src/b.ts');
    expect(mockFilePaneRenders.map(render => render.path)).toContain('src/b.ts');

    const rendersBeforeBack = mockFilePaneRenders.length;
    const backButton = dom.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Back to changed files"]'
    );
    act(() => backButton?.click());

    expect(dom.container.querySelector('[data-file-pane-path]')).toBeNull();
    expect(mockFilePaneRenders).toHaveLength(rendersBeforeBack);
    expect(media.listenerCount()).toBe(1);
  });

  it('mounts the diff pane immediately on desktop without selecting a file', async () => {
    installMatchMedia(true);
    mockReadChanges.mockResolvedValue(savedFiles(['src/a.ts'], 1, new Date().toISOString()));
    renderView(true);
    await settle();

    expect(
      dom.container.querySelector('[data-file-pane-path]')?.getAttribute('data-file-pane-path')
    ).toBe('src/a.ts');
    expect(mockFilePaneRenders.map(render => render.path)).toEqual(['src/a.ts']);
  });

  it('mounts and unmounts the diff pane when crossing the desktop breakpoint', async () => {
    const media = installMatchMedia(false);
    mockReadChanges.mockResolvedValue(savedFiles(['src/a.ts'], 1, new Date().toISOString()));
    renderView(true);
    await settle();

    expect(dom.container.querySelector('[data-file-pane-path]')).toBeNull();

    media.setMatches(true);
    expect(
      dom.container.querySelector('[data-file-pane-path]')?.getAttribute('data-file-pane-path')
    ).toBe('src/a.ts');

    media.setMatches(false);
    expect(dom.container.querySelector('[data-file-pane-path]')).toBeNull();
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

  it('resolves a newly selected file to Diff immediately and scopes preview toggles to it', async () => {
    mockReadChanges.mockResolvedValue(
      savedFiles(['src/a.ts', 'src/b.ts'], 1, new Date().toISOString())
    );
    renderView(true);
    await settle();

    const pane = () => dom.container.querySelector<HTMLElement>('[data-file-pane-path]');
    const mode = () => pane()?.getAttribute('data-file-pane-mode');
    const fileButton = (path: string) =>
      Array.from(dom.container.querySelectorAll<HTMLButtonElement>('button')).find(button =>
        button.textContent?.includes(path)
      );

    expect(pane()?.getAttribute('data-file-pane-path')).toBe('src/a.ts');
    expect(mode()).toBe('diff');

    const preview = dom.container.querySelector<HTMLButtonElement>('[data-file-pane-preview]');
    act(() => preview?.click());
    expect(mode()).toBe('preview');

    act(() => fileButton('src/b.ts')?.click());
    expect(pane()?.getAttribute('data-file-pane-path')).toBe('src/b.ts');
    expect(mode()).toBe('diff');
    const bRenders = mockFilePaneRenders.filter(render => render.path === 'src/b.ts');
    expect(bRenders.length).toBeGreaterThan(0);
    expect(bRenders.map(render => render.mode)).toEqual(bRenders.map(() => 'diff'));

    act(() => fileButton('src/a.ts')?.click());
    expect(pane()?.getAttribute('data-file-pane-path')).toBe('src/a.ts');
    expect(mode()).toBe('diff');
    const returnedARenders = mockFilePaneRenders
      .slice(mockFilePaneRenders.findIndex(render => render.path === 'src/b.ts'))
      .filter(render => render.path === 'src/a.ts');
    expect(returnedARenders.length).toBeGreaterThan(0);
    expect(returnedARenders.map(render => render.mode)).toEqual(returnedARenders.map(() => 'diff'));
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

  it('renders the no-changes message when the desktop pane has no files', async () => {
    installMatchMedia(true);
    mockReadChanges.mockResolvedValue(savedFiles([], 1));
    renderView(true);
    await settle();

    expect(dom.container.querySelector('[data-file-pane-path]')).toBeNull();
    expect(dom.container.textContent).toContain('No changed files.');
  });

  it('previews sidebar drag width via CSS variable without re-rendering memoized subtrees', async () => {
    mockReadChanges.mockResolvedValue(
      savedFiles(['src/a.ts', 'src/b.ts'], 1, new Date().toISOString())
    );
    let commits = 0;
    act(() =>
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(
            React.Profiler,
            { id: 'worktree-changes-view', onRender: () => commits++ },
            createElement(WorktreeChangesView, {
              userId,
              cloudAgentSessionId,
              open: true,
            })
          )
        )
      )
    );
    await settle();

    const separator = dom.container.querySelector<HTMLElement>('[role="separator"]');
    const sidebar = separator?.previousElementSibling as HTMLElement;
    expect(separator?.getAttribute('aria-orientation')).toBe('vertical');
    expect(separator?.getAttribute('aria-label')).toBe('Resize file list');
    expect(sidebar.style.getPropertyValue('--worktree-list-width')).toBe('448px');

    const commitsBeforeDrag = commits;
    const paneRendersBeforeDrag = mockFilePaneRenders.length;
    const dispatch = (target: EventTarget, type: string, clientX: number) => {
      const event = new dom.window.Event(type, { bubbles: true });
      Object.defineProperty(event, 'clientX', { value: clientX });
      act(() => {
        target.dispatchEvent(event);
      });
    };

    dispatch(separator!, 'mousedown', 200);
    dispatch(dom.document, 'mousemove', 260);
    dispatch(dom.document, 'mousemove', 320);

    expect(sidebar.style.getPropertyValue('--worktree-list-width')).toBe('568px');
    expect(commits).toBe(commitsBeforeDrag);
    expect(mockFilePaneRenders.length).toBe(paneRendersBeforeDrag);

    dispatch(dom.document, 'mouseup', 320);

    expect(commits).toBeGreaterThan(commitsBeforeDrag);
    expect(sidebar.style.getPropertyValue('--worktree-list-width')).toBe('568px');
    expect(mockFilePaneRenders.length).toBe(paneRendersBeforeDrag);
  });

  it('updates memoized file list when comment counts change', async () => {
    mockReadChanges.mockResolvedValue(
      savedFiles(['src/a.ts', 'src/b.ts'], 1, new Date().toISOString())
    );
    renderView(true);
    await settle();
    expect(dom.container.querySelector('[aria-label="2 comments"]')).toBeNull();

    act(() =>
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(WorktreeChangesView, {
            userId,
            cloudAgentSessionId,
            open: true,
            commentCounts: new Map([['src/a.ts', 2]]),
          })
        )
      )
    );

    expect(dom.container.querySelector('[aria-label="2 comments"]')).not.toBeNull();
  });

  it('renders resolved fallbacks without writing the clamped mode back on mount', async () => {
    const { default: WorktreeFileRenderer } = await import('./WorktreeFileRenderer');
    const modeChanges: string[] = [];
    const renderFile = (file: WorktreeFileRecord, mode: WorktreeFileViewMode) =>
      act(() =>
        root.render(
          createElement(WorktreeFileRenderer, {
            file,
            mode,
            onModeChange: next => modeChanges.push(next),
          })
        )
      );

    const expandable: WorktreeFileRecord = {
      schemaVersion: 1,
      revision: 3,
      path: 'src/example.ts',
      diff: { status: 'omitted', reason: 'binary' },
      content: { status: 'available', source: 'current', text: 'first\n' },
    };
    renderFile(expandable, 'expanded');
    const expand = dom.container.querySelector('button[aria-label="Show all lines"]');
    expect(expand?.getAttribute('aria-disabled')).toBe('true');
    expect(expand?.getAttribute('aria-pressed')).toBe('false');
    expect(dom.container.querySelector('button[aria-label="Hide unchanged lines"]')).toBeNull();
    expect(modeChanges).toEqual([]);

    const omitted: WorktreeFileRecord = {
      ...expandable,
      revision: 4,
      path: 'README.md',
      content: { status: 'unavailable', reason: 'budget_exhausted' },
    };
    renderFile(omitted, 'preview');
    const preview = dom.container.querySelector('button[aria-label="Preview Markdown"]');
    expect(preview?.getAttribute('aria-disabled')).toBe('true');
    expect(preview?.getAttribute('aria-pressed')).toBe('false');
    expect(modeChanges).toEqual([]);

    renderFile({ ...expandable, path: 'README.md' }, 'diff');
    const enabledPreview = dom.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Preview Markdown"]'
    );
    expect(enabledPreview?.getAttribute('aria-disabled')).toBe('false');
    act(() => enabledPreview?.click());
    expect(modeChanges).toEqual(['preview']);
  });
});
