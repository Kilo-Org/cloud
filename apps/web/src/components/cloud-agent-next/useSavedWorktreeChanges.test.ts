import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  getWorktreeChangesOutputSchema,
  type GetWorktreeChangesOutput,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import { validateWorktreeChangesOutput } from './worktree-changes';
import type { useSavedWorktreeChanges as UseSavedWorktreeChanges } from './useSavedWorktreeChanges';

type ReadOptions = { signal?: AbortSignal | null; context?: Record<string, unknown> };
const readChanges =
  jest.fn<
    (
      input: { cloudAgentSessionId: string; organizationId?: string },
      options: ReadOptions
    ) => Promise<GetWorktreeChangesOutput>
  >();

jest.mock('@/lib/trpc/utils', () => ({
  useRawTRPCClient: () => ({
    cloudAgentNext: {
      getWorktreeChanges: { query: readChanges },
    },
    organizations: {
      cloudAgentNext: {
        getWorktreeChanges: { query: readChanges },
      },
    },
  }),
}));

let useSavedWorktreeChanges: typeof UseSavedWorktreeChanges;

beforeAll(async () => {
  ({ useSavedWorktreeChanges } = await import('./useSavedWorktreeChanges'));
});

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { parseHTML } = requireFromNext('linkedom') as {
    parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
  };
  const { window, document } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  const replacements = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [name, value] of Object.entries(replacements)) {
    previous.set(name, globals[name]);
    globals[name] = value;
  }
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return { container, cleanup: () => previous.forEach((value, name) => (globals[name] = value)) };
}

function saved(): GetWorktreeChangesOutput {
  return {
    snapshot: {
      schemaVersion: 2,
      revision: 1,
      capturedAt: '2026-12-04T12:00:00.000Z',
      comparison: {
        baseRef: 'origin/main',
        mergeBase: 'a'.repeat(40),
        head: 'b'.repeat(40),
      },
      files: [],
      truncated: false,
    },
  };
}

describe('useSavedWorktreeChanges', () => {
  let root: Root;
  let dom: ReturnType<typeof installDom>;
  let queryClient: QueryClient;
  let latest: ReturnType<typeof useSavedWorktreeChanges> | undefined;

  function Probe({
    cloudAgentSessionId,
    enabled,
    worktreeId,
    refreshToken,
  }: {
    cloudAgentSessionId: string;
    enabled: boolean;
    worktreeId?: string;
    refreshToken?: number;
  }) {
    latest = useSavedWorktreeChanges({
      userId: 'user-1',
      cloudAgentSessionId,
      worktreeId,
      enabled,
      refreshToken,
    });
    return null;
  }

  function render(
    cloudAgentSessionId: string,
    enabled = true,
    options: { worktreeId?: string; refreshToken?: number } = {}
  ) {
    act(() =>
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(Probe, { cloudAgentSessionId, enabled, ...options })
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
    latest = undefined;
    readChanges.mockReset().mockImplementation(async () => saved());
  });

  afterEach(() => {
    act(() => root.unmount());
    queryClient.clear();
    dom.cleanup();
  });

  it('does not read saved changes for a legacy agent session id', async () => {
    render('agent_12345678-1234-4234-9234-123456789abc');
    await settle();

    expect(readChanges).not.toHaveBeenCalled();
    expect(latest?.saved.data).toBeUndefined();
  });

  it('reads saved changes for a control-plane workspace session id', async () => {
    const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
    render(cloudAgentSessionId);
    await settle();

    expect(readChanges).toHaveBeenCalledWith(
      { cloudAgentSessionId },
      { signal: expect.any(AbortSignal), context: { skipBatch: true } }
    );
    expect(latest?.saved.data).toEqual(saved());
  });

  it('does not read saved changes when the caller disables the query', async () => {
    render('workspace_12345678-1234-4234-9234-123456789abc', false);
    await settle();

    expect(readChanges).not.toHaveBeenCalled();
  });

  it('validates each network response once before structural sharing', async () => {
    const parse = jest.spyOn(getWorktreeChangesOutputSchema, 'parse');
    const safeParse = jest.spyOn(getWorktreeChangesOutputSchema, 'safeParse');
    try {
      render('workspace_12345678-1234-4234-9234-123456789abc');
      await settle();
      expect(safeParse).toHaveBeenCalledTimes(1);
      expect(parse).not.toHaveBeenCalled();

      if (!latest) throw new Error('missing hook result');
      const query = queryClient.getQueryCache().find({ queryKey: latest.queryKey });
      const queryFn = query?.options.queryFn as unknown as
        | ((context: { signal?: AbortSignal }) => Promise<GetWorktreeChangesOutput>)
        | undefined;
      if (typeof queryFn !== 'function') throw new Error('missing worktree query function');
      const incoming = saved();
      readChanges.mockResolvedValueOnce(incoming);
      const result = await queryFn({ signal: undefined });
      expect(result).toEqual(incoming);
      expect(safeParse).toHaveBeenCalledTimes(2);
      expect(parse).not.toHaveBeenCalled();

      expect(validateWorktreeChangesOutput(result)).toBe(result);
      expect(safeParse).toHaveBeenCalledTimes(2);
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
      safeParse.mockRestore();
    }
  });

  it('shares one canonical worktree entry across sibling chats and invalidates it on refreshToken', async () => {
    const worktreeId = 'worktree_12345678-1234-4234-9234-123456789abc';
    render('workspace_12345678-1234-4234-9234-123456789aaa', true, {
      worktreeId,
      refreshToken: 0,
    });
    await settle();
    expect(readChanges).toHaveBeenCalledTimes(1);
    const canonicalKey = latest?.queryKey;
    expect(canonicalKey).toEqual(['worktree-changes', 'user-1', null, ['worktree', worktreeId]]);

    render('workspace_12345678-1234-4234-9234-123456789bbb', true, {
      worktreeId,
      refreshToken: 1,
    });
    await settle();

    expect(latest?.queryKey).toBe(canonicalKey);
    expect(readChanges).toHaveBeenCalledTimes(2);
    expect(queryClient.getQueryCache().getAll()).toHaveLength(1);
  });
});
