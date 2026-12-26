import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import { renderToStaticMarkup } from 'react-dom/server';
import { toast } from 'sonner';
import {
  SMART_FOLDER_WORKTREE_ORDER_LIMIT,
  type WorkspaceFolder,
} from '@/lib/cloud-agent/workspace-folders';
import { useWorkspaceFolders, type WorkspaceFolderController } from './useWorkspaceFolders';

const mockMutateAsync = jest.fn(async () => ({ success: true }));
const mockInvalidateQueries = jest.fn(
  async (_options?: { queryKey?: readonly unknown[] }) => undefined
);
const mockQueryFolders: WorkspaceFolder[] = [];

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: { folders: mockQueryFolders }, isPending: false }),
  useMutation: () => ({ mutateAsync: mockMutateAsync }),
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    workspaceFolders: {
      list: { queryOptions: () => ({ queryKey: ['workspaceFolders', 'list'] }) },
      ...Object.fromEntries(
        [
          'create',
          'update',
          'delete',
          'moveWorktree',
          'setWorktreePositions',
          'moveSession',
          'reorder',
          'reorderWorktrees',
        ].map(name => [name, { mutationOptions: () => ({}) }])
      ),
    },
    cliSessionsV2: {
      listWorkspaces: { pathFilter: () => ({ queryKey: ['listWorkspaces'] }) },
      workspaceSummaries: { pathFilter: () => ({ queryKey: ['workspaceSummaries'] }) },
      list: { pathFilter: () => ({ queryKey: ['list'] }) },
      search: { pathFilter: () => ({ queryKey: ['search'] }) },
    },
  }),
}));

jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

function folderController(): WorkspaceFolderController {
  let controller: WorkspaceFolderController | undefined;
  function Harness() {
    controller = useWorkspaceFolders('oauth/github|folder-order-test', undefined, {
      collapsedFolderIds: [],
      setCollapsedFolderIds: jest.fn(),
      initializedSmartDoneFolderIds: [],
      setInitializedSmartDoneFolderIds: jest.fn(),
    });
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  if (!controller) throw new Error('Folder controller did not render');
  return controller;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockQueryFolders.length = 0;
});

describe('smart-folder order dispatch', () => {
  it('explains the size limit without dispatching or reporting a retryable failure', async () => {
    const ids = Array.from(
      { length: SMART_FOLDER_WORKTREE_ORDER_LIMIT + 1 },
      () => `worktree_${crypto.randomUUID()}`
    );
    await expect(folderController().reorderSmartFolderWorktrees('folder', ids)).resolves.toBe(
      false
    );
    expect(mockMutateAsync).not.toHaveBeenCalled();
    expect(mockInvalidateQueries).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(
      'Cannot save workspace order for smart folders with more than 500 workspaces.'
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('dispatches the full order at the server limit', async () => {
    const ids = Array.from(
      { length: SMART_FOLDER_WORKTREE_ORDER_LIMIT },
      () => `worktree_${crypto.randomUUID()}`
    );
    await expect(folderController().reorderSmartFolderWorktrees('folder', ids)).resolves.toBe(true);
    expect(mockMutateAsync).toHaveBeenCalledWith({
      organizationId: null,
      folderId: 'folder',
      worktreeIds: ids,
    });
    expect(mockInvalidateQueries).toHaveBeenCalledTimes(3);
    expect(invalidatedQueryKeys()).toEqual(
      expect.arrayContaining([
        ['workspaceFolders', 'list'],
        ['listWorkspaces'],
        ['workspaceSummaries'],
      ])
    );
    expect(toast.success).toHaveBeenCalledWith('Workspace order saved');
    expect(toast.error).not.toHaveBeenCalled();
  });
});

function invalidatedQueryKeys(): Array<readonly unknown[]> {
  return mockInvalidateQueries.mock.calls.map(([options]) => options?.queryKey ?? []);
}

describe('worktree position initialization', () => {
  it('dispatches one bulk mutation instead of one move per worktree', async () => {
    const worktreeIds = [
      `worktree_${crypto.randomUUID()}`,
      `worktree_${crypto.randomUUID()}`,
      `worktree_${crypto.randomUUID()}`,
    ];
    await expect(
      folderController().initializeWorktreePositions(worktreeIds, 'folder')
    ).resolves.toBe(true);

    expect(mockMutateAsync).toHaveBeenCalledTimes(1);
    expect(mockMutateAsync).toHaveBeenCalledWith({
      organizationId: null,
      folderId: 'folder',
      positions: worktreeIds.map(worktreeId => ({
        worktreeId,
        position: expect.any(String),
      })),
    });
    const keys = invalidatedQueryKeys();
    expect(keys).toHaveLength(3);
    expect(keys).toEqual(
      expect.arrayContaining([
        ['workspaceFolders', 'list'],
        ['listWorkspaces'],
        ['workspaceSummaries'],
      ])
    );
    expect(toast.success).toHaveBeenCalledWith('Workspace order saved');
  });
});

describe('scoped query invalidation', () => {
  it('invalidates only the folder list for folder metadata mutations', async () => {
    const actions = [
      () => folderController().saveFolder(null, { name: 'Folder', color: 'default' }),
      () => folderController().saveFolder('folder', { name: 'Renamed', color: 'blue' }),
      () => folderController().setFolderColor('folder', 'red'),
    ];
    for (const action of actions) {
      mockInvalidateQueries.mockClear();
      await action();
      expect(invalidatedQueryKeys()).toEqual([['workspaceFolders', 'list']]);
    }
  });

  it('invalidates folder and workspace queries once each for membership changes and refresh', async () => {
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const actions = [
      () => folderController().deleteFolder('folder'),
      () => folderController().moveWorktree(worktreeId, 'folder'),
      () => folderController().reorderFolders(['first', 'second']),
      () => folderController().reorderSmartFolderWorktrees('folder', [worktreeId]),
      () => folderController().refresh(),
    ];
    for (const action of actions) {
      mockInvalidateQueries.mockClear();
      await action();
      const keys = invalidatedQueryKeys();
      expect(keys).toHaveLength(3);
      expect(keys).toEqual(
        expect.arrayContaining([
          ['workspaceFolders', 'list'],
          ['listWorkspaces'],
          ['workspaceSummaries'],
        ])
      );
    }
  });

  it('invalidates each moveSession query exactly once', async () => {
    const sessionId = `workspace_${crypto.randomUUID()}`;
    await expect(folderController().moveSession(sessionId, 'folder')).resolves.toBe(true);
    const keys = invalidatedQueryKeys();
    expect(keys).toHaveLength(5);
    expect(keys).toEqual(
      expect.arrayContaining([
        ['workspaceFolders', 'list'],
        ['listWorkspaces'],
        ['workspaceSummaries'],
        ['list'],
        ['search'],
      ])
    );
  });
});

function installDom() {
  const requireFromHere = createRequire(__filename);
  const loadLinkedom = (): { parseHTML: (html: string) => { window: typeof globalThis } } => {
    try {
      return requireFromHere('linkedom') as {
        parseHTML: (html: string) => { window: typeof globalThis };
      };
    } catch {
      return requireFromHere(
        '../../../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
      ) as { parseHTML: (html: string) => { window: typeof globalThis } };
    }
  };
  const { window } = loadLinkedom().parseHTML('<html><body><div id="root"></div></body></html>');
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  return {
    container: window.document.getElementById('root') as HTMLElement,
    cleanup: () => Object.assign(globalThis, previous),
  };
}

describe('smart-done folder bookkeeping', () => {
  const doneFolderId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const doneFolder: WorkspaceFolder = {
    id: doneFolderId,
    name: 'Done',
    color: 'default',
    kind: 'smart',
    smartPreset: 'done',
    sortMode: 'activity',
    manualWorktreeOrder: [],
    worktreeIds: [],
  };

  it('collapses unseen smart-done folders through the cookie-backed setters', () => {
    const dom = installDom();
    const root: Root = createRoot(dom.container);
    mockQueryFolders.push(doneFolder);
    let state = {
      collapsedFolderIds: [] as string[],
      initializedSmartDoneFolderIds: [] as string[],
    };

    function Harness() {
      const [collapsedFolderIds, setCollapsedFolderIds] = useState<string[]>([]);
      const [initializedSmartDoneFolderIds, setInitializedSmartDoneFolderIds] = useState<string[]>(
        []
      );
      state = { collapsedFolderIds, initializedSmartDoneFolderIds };
      useWorkspaceFolders('user-1', undefined, {
        collapsedFolderIds,
        setCollapsedFolderIds,
        initializedSmartDoneFolderIds,
        setInitializedSmartDoneFolderIds,
      });
      return null;
    }

    try {
      act(() => root.render(createElement(Harness)));
      expect(state).toEqual({
        collapsedFolderIds: [doneFolderId],
        initializedSmartDoneFolderIds: [doneFolderId],
      });
      act(() => root.render(createElement(Harness)));
      expect(state).toEqual({
        collapsedFolderIds: [doneFolderId],
        initializedSmartDoneFolderIds: [doneFolderId],
      });
    } finally {
      act(() => root.unmount());
      dom.cleanup();
    }
  });
});
