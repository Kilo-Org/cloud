import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { toast } from 'sonner';
import { SMART_FOLDER_WORKTREE_ORDER_LIMIT } from '@/lib/cloud-agent/workspace-folders';
import { useWorkspaceFolders, type WorkspaceFolderController } from './useWorkspaceFolders';

const mockMutateAsync = jest.fn(async () => ({ success: true }));
const mockInvalidateQueries = jest.fn(
  async (_options?: { queryKey?: readonly unknown[] }) => undefined
);

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: { folders: [] }, isPending: false }),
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
      collapseSmartDoneFolders: jest.fn(),
    });
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  if (!controller) throw new Error('Folder controller did not render');
  return controller;
}

beforeEach(() => jest.clearAllMocks());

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
