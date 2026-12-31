import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  GetWorktreeChangesOutput,
  GetWorktreeFileOutput,
  WorktreeChangesSnapshot,
  WorktreeFileQuery,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import type { useWorktreeFile as UseWorktreeFile } from './useWorktreeFile';
import type { WorktreeFilePane as WorktreeFilePaneComponent } from './WorktreeFilePane';
import type { WorktreeReviewCapture } from './worktree-review';
import { getWorktreeChangesQueryKey, getWorktreeFileQueryKey } from './worktree-changes';

const mockRendererCaptures: Array<WorktreeReviewCapture | undefined> = [];

type Scope = Parameters<typeof UseWorktreeFile>[0];
type ReadOptions = { signal?: AbortSignal | null; context?: Record<string, unknown> };
const readChanges =
  jest.fn<
    (
      input: { cloudAgentSessionId: string; organizationId?: string },
      options: ReadOptions
    ) => Promise<GetWorktreeChangesOutput>
  >();
const readFile = jest.fn<
  (
    input: {
      cloudAgentSessionId: string;
      organizationId?: string;
      path: string;
      scope?: WorktreeFileQuery['scope'];
      expectedRevision?: number;
    },
    options: ReadOptions
  ) => Promise<GetWorktreeFileOutput>
>();

jest.mock('@/lib/trpc/utils', () => ({
  useRawTRPCClient: () => ({
    cloudAgentNext: {
      getWorktreeChanges: { query: readChanges },
      getWorktreeFile: { query: readFile },
    },
    organizations: {
      cloudAgentNext: {
        getWorktreeChanges: { query: readChanges },
        getWorktreeFile: { query: readFile },
      },
    },
  }),
}));

jest.mock('@/components/shared/CopyMessageButton', () => ({
  CopyMessageButton: () => null,
}));

jest.mock('./WorktreeFileRenderer', () => ({
  __esModule: true,
  default: ({ reviewCapture }: { reviewCapture?: WorktreeReviewCapture }) => {
    mockRendererCaptures.push(reviewCapture);
    return null;
  },
}));

let useWorktreeFile: typeof UseWorktreeFile;
let WorktreeFilePane: typeof WorktreeFilePaneComponent;

beforeAll(async () => {
  ({ useWorktreeFile } = await import('./useWorktreeFile'));
  ({ WorktreeFilePane } = await import('./WorktreeFilePane'));
});

const comparison = { baseRef: 'origin/main', mergeBase: 'a'.repeat(40), head: 'b'.repeat(40) };

function listEntry(
  path: string,
  revision: number,
  scope?: WorktreeFileQuery['scope']
): WorktreeChangesSnapshot['files'][number] {
  return {
    path,
    ...(scope === undefined ? {} : { scope }),
    revision,
    status: 'modified',
    additions: 1,
    deletions: 1,
    tracked: true,
    binary: false,
    countsComplete: true,
  };
}

function savedWith(
  files: WorktreeChangesSnapshot['files'],
  revision: number
): GetWorktreeChangesOutput {
  return {
    snapshot: {
      schemaVersion: 2,
      revision,
      capturedAt: '2026-10-14T12:00:00.000Z',
      comparison,
      files,
      truncated: false,
    },
  };
}

function saved(revision: number): GetWorktreeChangesOutput {
  return savedWith([listEntry('src/file.ts', revision)], revision);
}

function file(
  revision: number,
  path = 'src/file.ts',
  scope?: WorktreeFileQuery['scope']
): GetWorktreeFileOutput {
  return {
    status: 'available',
    capturedAt: '2026-10-14T12:00:00.000Z',
    comparison,
    file: {
      schemaVersion: 1,
      revision,
      path,
      ...(scope === undefined ? {} : { scope }),
      diff: { status: 'available', patch: '@@ -1 +1 @@\n-old\n+new' },
      content: {
        status: 'available',
        source: 'current',
        text: scope === undefined ? `revision ${revision}` : `revision ${revision} ${scope}`,
      },
    },
  };
}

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

describe('worktree-scoped saved changes and file hooks', () => {
  const scope: Scope = {
    userId: 'user-alice',
    cloudAgentSessionId: 'workspace_chat-a',
    worktreeId: 'worktree-a',
    path: 'src/file.ts',
  };
  let root: Root;
  let dom: ReturnType<typeof installDom>;
  let queryClient: QueryClient;
  const results = new Map<string, ReturnType<typeof useWorktreeFile>>();

  function Harness(props: Scope) {
    const result = useWorktreeFile(props);
    results.set(props.cloudAgentSessionId, result);
    return null;
  }

  function render(scopes: Scope[]) {
    act(() =>
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          scopes.map(props => createElement(Harness, { ...props, key: props.cloudAgentSessionId }))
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
    results.clear();
    readChanges.mockReset().mockResolvedValue(saved(3));
    readFile
      .mockReset()
      .mockImplementation(async input =>
        file(input.expectedRevision ?? 3, input.path, input.scope as WorktreeFileQuery['scope'])
      );
  });

  afterEach(() => {
    act(() => root.unmount());
    queryClient.clear();
    dom.cleanup();
  });

  it.each([undefined, 'organization-a'])(
    'reuses fresh sibling summaries without another read in scope %s',
    async organizationId => {
      const first = { ...scope, organizationId };
      const sibling = { ...first, cloudAgentSessionId: 'workspace_chat-b' };
      render([first]);
      await settle();
      render([first, sibling]);
      await settle();

      expect(results.get(sibling.cloudAgentSessionId)?.state).toEqual(file(3));
      expect(readChanges).toHaveBeenCalledTimes(1);
      expect(readFile).toHaveBeenCalledTimes(1);
    }
  );

  it.each([undefined, 'organization-a'])(
    'refreshes stale sibling summaries and propagates newer revisions in scope %s using the selected session for access',
    async organizationId => {
      const first = { ...scope, organizationId };
      const sibling = { ...first, cloudAgentSessionId: 'workspace_chat-b' };
      render([first]);
      await settle();
      expect(results.get(first.cloudAgentSessionId)?.state).toEqual(file(3));
      expect(readFile).toHaveBeenCalledTimes(1);

      const latest = Promise.withResolvers<GetWorktreeChangesOutput>();
      readChanges.mockReturnValueOnce(latest.promise);
      queryClient.setQueryData(getWorktreeChangesQueryKey(first), saved(3), {
        updatedAt: Date.now() - 5001,
      });
      render([first, sibling]);
      expect(results.get(sibling.cloudAgentSessionId)?.state).toEqual(file(3));
      expect(readChanges).toHaveBeenLastCalledWith(
        {
          cloudAgentSessionId: sibling.cloudAgentSessionId,
          ...(organizationId ? { organizationId } : {}),
        },
        { signal: expect.any(AbortSignal), context: { skipBatch: true } }
      );
      expect(readFile).toHaveBeenCalledTimes(1);

      latest.resolve(saved(4));
      await settle();
      expect(readFile).toHaveBeenCalledTimes(2);
      for (const chat of [first, sibling]) {
        expect(results.get(chat.cloudAgentSessionId)?.state).toEqual(file(4));
        expect(queryClient.getQueryData(getWorktreeChangesQueryKey(chat))).toEqual(saved(4));
        expect(
          queryClient.getQueryData(getWorktreeFileQueryKey({ ...chat, expectedRevision: 3 }))
        ).toEqual(file(3));
        expect(
          queryClient.getQueryData(getWorktreeFileQueryKey({ ...chat, expectedRevision: 4 }))
        ).toEqual(file(4));
      }

      render([sibling]);
      await act(async () => {
        await results.get(sibling.cloudAgentSessionId)?.reload();
      });
      await settle();
      expect(readChanges.mock.calls.at(-1)?.[0]).toEqual({
        cloudAgentSessionId: sibling.cloudAgentSessionId,
        ...(organizationId ? { organizationId } : {}),
      });
      expect(readFile.mock.calls.at(-1)?.[0]).toEqual({
        cloudAgentSessionId: sibling.cloudAgentSessionId,
        path: scope.path,
        expectedRevision: 4,
        ...(organizationId ? { organizationId } : {}),
      });
      expect(results.get(sibling.cloudAgentSessionId)?.state).toEqual(file(4));
    }
  );

  it('reads again for another user of the same session instead of reusing its cache', async () => {
    render([scope]);
    await settle();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData(getWorktreeChangesQueryKey(scope))).toEqual(saved(3));

    const otherUser: Scope = { ...scope, userId: 'user-bob' };
    readChanges.mockResolvedValue(saved(5));
    readFile.mockResolvedValue(file(5, scope.path));
    render([otherUser]);
    await settle();

    expect(readChanges.mock.calls.at(-1)?.[0]).toEqual({
      cloudAgentSessionId: scope.cloudAgentSessionId,
    });
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(results.get(scope.cloudAgentSessionId)?.state).toEqual(file(5));
    expect(queryClient.getQueryData(getWorktreeChangesQueryKey(scope))).toEqual(saved(3));
    expect(queryClient.getQueryData(getWorktreeChangesQueryKey(otherUser))).toEqual(saved(5));
    expect(
      queryClient.getQueryData(getWorktreeFileQueryKey({ ...scope, expectedRevision: 3 }))
    ).toEqual(file(3, scope.path));
  });

  it('keeps cached files while switching the selected session in a mounted hook', async () => {
    const select = (props: Scope) => {
      act(() =>
        root.render(
          createElement(QueryClientProvider, { client: queryClient }, createElement(Harness, props))
        )
      );
    };
    select(scope);
    await settle();
    const sibling = { ...scope, cloudAgentSessionId: 'workspace_chat-b' };
    select(sibling);
    expect(results.get(sibling.cloudAgentSessionId)?.state).toEqual(file(3));
    expect(readFile).toHaveBeenCalledTimes(1);

    readChanges.mockResolvedValue(saved(4));
    await act(async () => {
      await results.get(sibling.cloudAgentSessionId)?.reload();
    });
    await settle();
    expect(readChanges.mock.calls.at(-1)?.[0]).toEqual({
      cloudAgentSessionId: sibling.cloudAgentSessionId,
    });
    expect(readFile.mock.calls.at(-1)?.[0]).toEqual({
      cloudAgentSessionId: sibling.cloudAgentSessionId,
      path: sibling.path,
      expectedRevision: 4,
    });
    expect(results.get(sibling.cloudAgentSessionId)?.state).toEqual(file(4));
  });

  it('reuses an unchanged file revision when the shared manifest advances', async () => {
    const sibling = { ...scope, cloudAgentSessionId: 'workspace_chat-b' };
    render([scope, sibling]);
    await settle();
    expect(readFile).toHaveBeenCalledTimes(1);
    act(() => {
      queryClient.setQueryData<GetWorktreeChangesOutput>(
        getWorktreeChangesQueryKey(scope),
        previous =>
          previous?.snapshot ? { snapshot: { ...previous.snapshot, revision: 4 } } : previous
      );
    });
    await settle();
    expect(queryClient.getQueryData(getWorktreeChangesQueryKey(sibling))).toMatchObject({
      snapshot: { revision: 4 },
    });
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(results.get(scope.cloudAgentSessionId)?.state).toEqual(file(3));
    expect(results.get(sibling.cloudAgentSessionId)?.state).toEqual(file(3));
  });

  it('builds the file pane capture from the latest saved snapshot after a refresh', async () => {
    const paneScope: Scope = { ...scope, organizationId: 'organization-a' };
    const refreshedCapturedAt = '2026-10-14T12:05:00.000Z';
    const refreshedComparison = { ...comparison, head: 'c'.repeat(40) };
    const review = {
      comments: [],
      editor: null,
      onEditorChange: () => {},
      onSaveEditor: () => {},
      onRemoveComment: () => {},
    };
    const renderPane = () => {
      act(() =>
        root.render(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(WorktreeFilePane, {
              ...paneScope,
              mode: 'diff',
              onModeChange: () => {},
              review,
              reviewScope: {
                userId: paneScope.userId,
                organizationId: paneScope.organizationId,
                workspaceScope: 'workspace-a',
              },
            })
          )
        )
      );
    };
    renderPane();
    await settle();
    expect(mockRendererCaptures.at(-1)).toEqual({
      userId: paneScope.userId,
      organizationId: paneScope.organizationId,
      workspaceScope: 'workspace-a',
      sourceCloudAgentSessionId: paneScope.cloudAgentSessionId,
      revision: 3,
      capturedAt: '2026-10-14T12:00:00.000Z',
      comparison,
    });

    act(() => {
      queryClient.setQueryData<GetWorktreeChangesOutput>(
        getWorktreeChangesQueryKey(paneScope),
        previous =>
          previous?.snapshot
            ? {
                snapshot: {
                  ...previous.snapshot,
                  revision: 4,
                  capturedAt: refreshedCapturedAt,
                  comparison: refreshedComparison,
                },
              }
            : previous
      );
    });
    await settle();

    expect(readFile).toHaveBeenCalledTimes(1);
    expect(mockRendererCaptures.at(-1)).toEqual({
      userId: paneScope.userId,
      organizationId: paneScope.organizationId,
      workspaceScope: 'workspace-a',
      sourceCloudAgentSessionId: paneScope.cloudAgentSessionId,
      revision: 3,
      capturedAt: refreshedCapturedAt,
      comparison: refreshedComparison,
    });
  });

  it.each([
    { worktreeId: 'worktree-b' },
    { organizationId: 'organization-b' },
    { organizationId: undefined },
  ])('does not reuse another worktree or organization cache: %p', async overrides => {
    const first = { ...scope, organizationId: 'organization-a' };
    render([first]);
    await settle();
    readChanges.mockResolvedValue(saved(1));
    readFile.mockResolvedValue(file(1));
    const other = { ...first, ...overrides, cloudAgentSessionId: 'workspace_chat-b' };
    render([first, other]);
    expect(results.get(other.cloudAgentSessionId)?.state).toEqual({ status: 'loading' });
    await settle();
    expect(results.get(first.cloudAgentSessionId)?.state).toEqual(file(3));
    expect(results.get(other.cloudAgentSessionId)?.state).toEqual(file(1));
    expect(readFile).toHaveBeenCalledTimes(2);
  });

  it('keeps session caches separate when worktreeId is unavailable', async () => {
    const first = { ...scope, worktreeId: undefined };
    render([first]);
    await settle();
    const sibling = { ...first, cloudAgentSessionId: 'workspace_chat-b' };
    render([first, sibling]);
    expect(results.get(sibling.cloudAgentSessionId)?.state).toEqual({ status: 'loading' });
    await settle();
    expect(readFile).toHaveBeenCalledTimes(2);
  });

  it.each(['changes', 'file'])('aborts an unobserved %s request', async pending => {
    if (pending === 'changes') readChanges.mockReturnValue(new Promise(() => {}));
    else readFile.mockReturnValue(new Promise(() => {}));
    render([scope]);
    await settle();
    const signal =
      pending === 'changes'
        ? readChanges.mock.calls[0]?.[1].signal
        : readFile.mock.calls[0]?.[1].signal;
    expect(signal?.aborted).toBe(false);
    render([]);
    expect(signal?.aborted).toBe(true);
  });

  it.each([
    { status: 403, reads: 1 },
    { status: 503, reads: 3 },
  ])(
    'preserves summary error handling and bounded retries for HTTP $status',
    async ({ status, reads }) => {
      readChanges.mockRejectedValue(
        Object.assign(new Error('Saved read failed'), { data: { httpStatus: status } })
      );
      render([scope]);
      await settle();
      expect(readChanges).toHaveBeenCalledTimes(reads);
      expect(readFile).toHaveBeenCalledTimes(1);
      expect(readFile.mock.calls[0]?.[0]).toEqual({
        cloudAgentSessionId: scope.cloudAgentSessionId,
        path: scope.path,
      });
      expect(results.get(scope.cloudAgentSessionId)?.state).toEqual({ status: 'error' });
    }
  );

  it('starts the file read in parallel with the summary on cold load and seeds only the revision cache', async () => {
    const changes = Promise.withResolvers<GetWorktreeChangesOutput>();
    const fileResult = Promise.withResolvers<GetWorktreeFileOutput>();
    readChanges.mockReturnValueOnce(changes.promise);
    readFile.mockReturnValueOnce(fileResult.promise);
    render([scope]);
    await settle();
    expect(readChanges).toHaveBeenCalledTimes(1);
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(readFile.mock.calls[0]?.[0]).toEqual({
      cloudAgentSessionId: scope.cloudAgentSessionId,
      path: scope.path,
    });
    expect(readFile.mock.calls[0]?.[0].expectedRevision).toBeUndefined();

    fileResult.resolve(file(3));
    await settle();
    expect(results.get(scope.cloudAgentSessionId)?.state).toEqual({ status: 'loading' });

    changes.resolve(saved(3));
    await settle();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(results.get(scope.cloudAgentSessionId)?.state).toEqual(file(3));
    expect(
      queryClient.getQueryData(getWorktreeFileQueryKey({ ...scope, expectedRevision: 3 }))
    ).toEqual(file(3));
  });

  it('resumes a shared cold file request when switching back to an earlier key', async () => {
    const changes = Promise.withResolvers<GetWorktreeChangesOutput>();
    const fileA = Promise.withResolvers<GetWorktreeFileOutput>();
    const fileB = Promise.withResolvers<GetWorktreeFileOutput>();
    readChanges.mockReturnValue(changes.promise);
    readFile.mockReturnValueOnce(fileA.promise).mockReturnValueOnce(fileB.promise);
    const sibling = { ...scope, cloudAgentSessionId: 'workspace_chat-b' };
    const otherPath = { ...scope, path: 'src/other.ts' };

    render([scope, sibling]);
    await settle();
    expect(readFile).toHaveBeenCalledTimes(1);

    render([otherPath, sibling]);
    await settle();
    expect(readFile).toHaveBeenCalledTimes(2);

    render([scope, sibling]);
    await settle();
    expect(readFile).toHaveBeenCalledTimes(2);

    fileA.resolve(file(3));
    changes.resolve(saved(3));
    await settle();
    for (const chat of [scope, sibling]) {
      expect(results.get(chat.cloudAgentSessionId)?.state).toEqual(file(3));
    }
    fileB.resolve(file(3, 'src/other.ts'));
  });

  it.each([
    { status: 'not_captured' as const, cold: { status: 'not_captured' as const } },
    {
      status: 'no_longer_listed' as const,
      cold: { status: 'no_longer_listed' as const, currentRevision: 2 },
    },
  ])(
    'does not seed a stale cold $status outcome into the newer revision cache',
    async ({ cold }) => {
      const changes = Promise.withResolvers<GetWorktreeChangesOutput>();
      const fileResult = Promise.withResolvers<GetWorktreeFileOutput>();
      readChanges.mockReturnValueOnce(changes.promise);
      readFile.mockReturnValueOnce(fileResult.promise).mockResolvedValueOnce(file(3));

      render([scope]);
      await settle();
      fileResult.resolve(cold);
      await settle();
      changes.resolve(saved(3));
      await settle();

      expect(readFile).toHaveBeenCalledTimes(2);
      expect(readFile.mock.calls[1]?.[0]).toEqual({
        cloudAgentSessionId: scope.cloudAgentSessionId,
        path: scope.path,
        expectedRevision: 3,
      });
      expect(results.get(scope.cloudAgentSessionId)?.state).toEqual(file(3));
      expect(
        queryClient.getQueryData(getWorktreeFileQueryKey({ ...scope, expectedRevision: 3 }))
      ).toEqual(file(3));
    }
  );

  it('stops reporting a pending cold file read after the summary fails', async () => {
    const pendingFile = Promise.withResolvers<GetWorktreeFileOutput>();
    readChanges.mockRejectedValue(
      Object.assign(new Error('Saved read failed'), { data: { httpStatus: 403 } })
    );
    readFile.mockReturnValueOnce(pendingFile.promise);
    render([scope]);
    await settle();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(results.get(scope.cloudAgentSessionId)?.state).toEqual({ status: 'error' });
    expect(results.get(scope.cloudAgentSessionId)?.isFetching).toBe(false);
  });

  it('surfaces file errors without automatically retrying', async () => {
    readFile.mockRejectedValue(new Error('File read failed'));
    render([scope]);
    await settle();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(results.get(scope.cloudAgentSessionId)?.state).toEqual({ status: 'error' });
  });

  it('restarts the exact file read after abandoning a pending cold read', async () => {
    const pendingCold = Promise.withResolvers<GetWorktreeFileOutput>();
    readChanges.mockResolvedValue(saved(3));
    readFile.mockReturnValueOnce(pendingCold.promise).mockResolvedValueOnce(file(3));
    const select = (props: Scope) => {
      act(() =>
        root.render(
          createElement(QueryClientProvider, { client: queryClient }, createElement(Harness, props))
        )
      );
    };

    select(scope);
    await settle();
    expect(readFile).toHaveBeenCalledTimes(1);
    const coldSignal = readFile.mock.calls[0]?.[1].signal;
    expect(coldSignal?.aborted).toBe(false);

    const nextSession = { ...scope, cloudAgentSessionId: 'workspace_chat-b' };
    select(nextSession);
    await settle();

    expect(coldSignal?.aborted).toBe(true);
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(readFile.mock.calls[1]?.[0]).toEqual({
      cloudAgentSessionId: nextSession.cloudAgentSessionId,
      path: nextSession.path,
      expectedRevision: 3,
    });
    expect(results.get(nextSession.cloudAgentSessionId)?.state).toEqual(file(3));
  });

  it('clears a cold file failure when the summary revision advances', async () => {
    readChanges.mockResolvedValue(saved(3));
    readFile.mockRejectedValueOnce(new Error('File read failed')).mockResolvedValueOnce(file(4));

    render([scope]);
    await settle();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(results.get(scope.cloudAgentSessionId)?.state).toEqual({ status: 'error' });

    act(() => {
      queryClient.setQueryData<GetWorktreeChangesOutput>(
        getWorktreeChangesQueryKey(scope),
        saved(4)
      );
    });
    await settle();

    expect(readFile).toHaveBeenCalledTimes(2);
    expect(readFile.mock.calls[1]?.[0]).toEqual({
      cloudAgentSessionId: scope.cloudAgentSessionId,
      path: scope.path,
      expectedRevision: 4,
    });
    expect(results.get(scope.cloudAgentSessionId)?.state).toEqual(file(4));
  });

  it('allows later revisions to fetch after a successful same-revision reload', async () => {
    readChanges.mockResolvedValue(saved(3));
    readFile
      .mockRejectedValueOnce(new Error('File read failed'))
      .mockResolvedValueOnce(file(3))
      .mockResolvedValueOnce(file(4));

    render([scope]);
    await settle();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(results.get(scope.cloudAgentSessionId)?.state).toEqual({ status: 'error' });

    await act(async () => {
      await results.get(scope.cloudAgentSessionId)?.reload();
    });
    await settle();
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(results.get(scope.cloudAgentSessionId)?.state).toEqual(file(3));

    act(() => {
      queryClient.setQueryData<GetWorktreeChangesOutput>(
        getWorktreeChangesQueryKey(scope),
        saved(4)
      );
    });
    await settle();

    expect(readFile).toHaveBeenCalledTimes(3);
    expect(readFile.mock.calls[2]?.[0]).toEqual({
      cloudAgentSessionId: scope.cloudAgentSessionId,
      path: scope.path,
      expectedRevision: 4,
    });
    expect(results.get(scope.cloudAgentSessionId)?.state).toEqual(file(4));
  });

  it('keeps uncommitted and against-base-branch layers in separate caches', async () => {
    readChanges.mockResolvedValue(
      savedWith(
        [
          listEntry('src/file.ts', 3, 'against-base-branch'),
          listEntry('src/file.ts', 3, 'uncommitted'),
        ],
        3
      )
    );
    const uncommitted: Scope = { ...scope, scope: 'uncommitted' };
    const base: Scope = {
      ...scope,
      cloudAgentSessionId: 'workspace_chat-b',
      scope: 'against-base-branch',
    };
    render([uncommitted, base]);
    await settle();

    expect(readFile).toHaveBeenCalledTimes(2);
    expect(results.get(uncommitted.cloudAgentSessionId)?.state).toEqual(
      file(3, 'src/file.ts', 'uncommitted')
    );
    expect(results.get(base.cloudAgentSessionId)?.state).toEqual(
      file(3, 'src/file.ts', 'against-base-branch')
    );
    expect(
      queryClient.getQueryData(getWorktreeFileQueryKey({ ...uncommitted, expectedRevision: 3 }))
    ).toEqual(file(3, 'src/file.ts', 'uncommitted'));
    expect(
      queryClient.getQueryData(getWorktreeFileQueryKey({ ...base, expectedRevision: 3 }))
    ).toEqual(file(3, 'src/file.ts', 'against-base-branch'));
  });

  it('prefers the uncommitted layer for an unscoped selection', async () => {
    readChanges.mockResolvedValue(
      savedWith(
        [
          listEntry('src/file.ts', 3, 'against-base-branch'),
          listEntry('src/file.ts', 3, 'uncommitted'),
        ],
        3
      )
    );
    readFile.mockResolvedValue(file(3, 'src/file.ts', 'uncommitted'));
    render([scope]);
    await settle();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(readFile.mock.calls[0]?.[0]).toEqual({
      cloudAgentSessionId: scope.cloudAgentSessionId,
      path: scope.path,
    });
    expect(results.get(scope.cloudAgentSessionId)?.state).toEqual(
      file(3, 'src/file.ts', 'uncommitted')
    );
    expect(
      queryClient.getQueryData(
        getWorktreeFileQueryKey({ ...scope, scope: 'uncommitted', expectedRevision: 3 })
      )
    ).toEqual(file(3, 'src/file.ts', 'uncommitted'));
  });

  it('disables an explicit scope that is missing and keeps the unscoped selection', async () => {
    readChanges.mockResolvedValue(savedWith([listEntry('src/file.ts', 3)], 3));
    const scoped: Scope = {
      ...scope,
      cloudAgentSessionId: 'workspace_chat-b',
      scope: 'uncommitted',
    };
    render([scope, scoped]);
    await settle();
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(readFile.mock.calls.map(([input]) => input.scope)).toEqual(
      expect.arrayContaining([undefined, 'uncommitted'])
    );
    expect(readFile.mock.calls.every(([input]) => input.expectedRevision === undefined)).toBe(true);
    expect(results.get(scope.cloudAgentSessionId)?.state).toEqual(file(3));
    expect(results.get(scoped.cloudAgentSessionId)?.state).toEqual({ status: 'no_longer_listed' });
  });

  it('recovers a stale layer by refetching the same scope', async () => {
    readChanges.mockResolvedValue(
      savedWith(
        [
          listEntry('src/file.ts', 3, 'uncommitted'),
          listEntry('src/file.ts', 3, 'against-base-branch'),
        ],
        3
      )
    );
    readFile.mockResolvedValue({ status: 'stale', currentRevision: 3 });
    const uncommitted: Scope = { ...scope, scope: 'uncommitted' };
    render([uncommitted]);
    await settle();
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(readFile.mock.calls.every(([input]) => input.scope === 'uncommitted')).toBe(true);
  });
});
