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
import type { ComposerContextLine as ComposerContextLineComponent } from './ComposerContextLine';
import { getWorktreeChangesQueryKey } from './worktree-changes';

type ReadOptions = { signal?: AbortSignal | null; context?: Record<string, unknown> };
const mockReadChanges =
  jest.fn<
    (
      input: { cloudAgentSessionId: string; organizationId?: string },
      options: ReadOptions
    ) => Promise<GetWorktreeChangesOutput>
  >();

jest.mock('@/lib/trpc/utils', () => ({
  useRawTRPCClient: () => ({
    cloudAgentNext: {
      getWorktreeChanges: { query: mockReadChanges },
    },
    organizations: {
      cloudAgentNext: {
        getWorktreeChanges: { query: mockReadChanges },
      },
    },
  }),
}));

jest.mock('./ContextUsageIndicator', () => ({ ContextUsageIndicator: () => null }));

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

let ComposerContextLine: typeof ComposerContextLineComponent;

beforeAll(async () => {
  ({ ComposerContextLine } = await import('./ComposerContextLine'));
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

function savedWithRepositories(): GetWorktreeChangesOutput {
  const comparison = {
    baseRef: 'origin/main',
    mergeBase: 'a'.repeat(40),
    head: 'b'.repeat(40),
  };
  return {
    snapshot: {
      schemaVersion: 2,
      revision: 1,
      capturedAt: '2026-12-04T12:00:00.000Z',
      comparison,
      repositories: [
        {
          path: '',
          repoFullName: 'example/one',
          comparison,
          truncated: false,
        },
        {
          path: 'packages/two',
          repoFullName: 'example/two',
          comparison,
          truncated: false,
        },
      ],
      files: [],
      truncated: false,
    },
  };
}

const userId = 'user-1';
const cloudAgentSessionId = 'workspace_00000000-0000-0000-0000-000000000000';

describe('ComposerContextLine', () => {
  let root: Root;
  let dom: ReturnType<typeof installDom>;
  let queryClient: QueryClient;
  const queryKey = getWorktreeChangesQueryKey({ userId, cloudAgentSessionId });

  function render(worktreeChangesOpen?: boolean) {
    act(() =>
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(ComposerContextLine, {
            userId,
            reserve: false,
            repository: undefined,
            branch: undefined,
            contextTokens: undefined,
            contextWindow: undefined,
            cloudAgentSessionId,
            worktreeChangesOpen,
          })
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
    dom = installDom();
    root = createRoot(dom.container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: Infinity, retryDelay: 0 } },
    });
    mockReadChanges.mockReset().mockImplementation(async () => savedWithRepositories());
  });

  afterEach(() => {
    act(() => root.unmount());
    queryClient.clear();
    focusManager.setFocused(true);
    onlineManager.setOnline(true);
    dom.cleanup();
  });

  it('reads cached repositories without fetching while the Changes panel is closed', async () => {
    queryClient.setQueryData(queryKey, savedWithRepositories());
    render(false);
    await settle();

    expect(mockReadChanges).not.toHaveBeenCalled();
    expect(dom.container.textContent).toContain('example/one');
    expect(dom.container.textContent).toContain('+ 1 repo');

    focusManager.setFocused(false);
    focusManager.setFocused(true);
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    await settle();
    expect(mockReadChanges).not.toHaveBeenCalled();
  });

  it('fetches worktree changes while the Changes panel is open', async () => {
    render(true);
    await settle();

    expect(mockReadChanges).toHaveBeenCalledTimes(1);
    expect(dom.container.textContent).toContain('example/one');
    expect(dom.container.textContent).toContain('+ 1 repo');
  });
});
