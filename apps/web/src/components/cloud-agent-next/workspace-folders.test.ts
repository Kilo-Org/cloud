import { describe, expect, it } from '@jest/globals';
import type { WorkspaceFolder } from '@/lib/cloud-agent/workspace-folders';
import {
  getCollapsedWorkspaceFoldersStorageKey,
  getWorkspaceFolderDropAction,
  parseCollapsedWorkspaceFolders,
} from './workspace-folders';

const folderA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const folderB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const folderC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const worktreeA = `worktree_${folderA}`;
const worktreeB = `worktree_${folderB}`;
const hiddenWorktree = `worktree_${folderC}`;
const standaloneSession = `workspace_${folderC}`;

function makeFolders(): WorkspaceFolder[] {
  return [
    {
      id: folderA,
      name: 'Product',
      color: 'blue',
      kind: 'manual',
      smartPreset: null,
      sortMode: 'manual',
      worktreeIds: [worktreeA, hiddenWorktree],
      manualWorktreeOrder: [],
    },
    {
      id: folderB,
      name: 'Research',
      color: 'purple',
      kind: 'manual',
      smartPreset: null,
      sortMode: 'manual',
      worktreeIds: [],
      manualWorktreeOrder: [],
    },
    {
      id: folderC,
      name: 'Backlog',
      color: 'default',
      kind: 'manual',
      smartPreset: null,
      sortMode: 'manual',
      worktreeIds: [],
      manualWorktreeOrder: [],
    },
  ];
}

const visibleWorktrees = new Set([worktreeA, worktreeB]);

function folderTarget(id: string, placement: 'before' | 'after' = 'before') {
  return { type: 'folder', id, placement } as const;
}

describe('workspace folder drops', () => {
  it('moves an unfiled workspace into an empty folder', () => {
    expect(
      getWorkspaceFolderDropAction(
        { type: 'worktree', id: worktreeB },
        folderTarget(folderB),
        makeFolders(),
        visibleWorktrees
      )
    ).toEqual({ type: 'move-worktree', worktreeId: worktreeB, folderId: folderB });
  });

  it('moves a workspace between folders without changing its identity', () => {
    expect(
      getWorkspaceFolderDropAction(
        { type: 'worktree', id: worktreeA },
        folderTarget(folderB),
        makeFolders(),
        visibleWorktrees
      )
    ).toEqual({ type: 'move-worktree', worktreeId: worktreeA, folderId: folderB });
  });

  it('moves a filed workspace out to Ungrouped', () => {
    expect(
      getWorkspaceFolderDropAction(
        { type: 'worktree', id: worktreeA },
        { type: 'ungrouped' },
        makeFolders(),
        visibleWorktrees
      )
    ).toEqual({ type: 'move-worktree', worktreeId: worktreeA, folderId: null });
  });

  it('does not offer a smart folder as a workspace or session drop target', () => {
    const folders = makeFolders().map(folder =>
      folder.id === folderB
        ? { ...folder, kind: 'smart' as const, smartPreset: 'needs_you' as const }
        : folder
    );
    expect(
      getWorkspaceFolderDropAction(
        { type: 'worktree', id: worktreeA },
        folderTarget(folderB),
        folders,
        visibleWorktrees
      )
    ).toBeNull();
    expect(
      getWorkspaceFolderDropAction(
        { type: 'session', id: 'workspace_00000000-0000-4000-8000-000000000001' },
        folderTarget(folderB),
        folders,
        visibleWorktrees
      )
    ).toBeNull();
  });

  it('ignores cancelled, external, stale and no-op workspace drops', () => {
    const drag = { type: 'worktree', id: worktreeA } as const;
    expect(
      getWorkspaceFolderDropAction(null, folderTarget(folderA), makeFolders(), visibleWorktrees)
    ).toBeNull();
    expect(getWorkspaceFolderDropAction(drag, null, makeFolders(), visibleWorktrees)).toBeNull();
    expect(
      getWorkspaceFolderDropAction(drag, folderTarget(folderA), makeFolders(), visibleWorktrees)
    ).toBeNull();
    expect(
      getWorkspaceFolderDropAction(drag, folderTarget('missing'), makeFolders(), visibleWorktrees)
    ).toBeNull();
    expect(
      getWorkspaceFolderDropAction(
        { type: 'worktree', id: 'ses_legacy' },
        folderTarget(folderB),
        makeFolders(),
        visibleWorktrees
      )
    ).toBeNull();
    expect(
      getWorkspaceFolderDropAction(
        { type: 'worktree', id: worktreeB },
        { type: 'ungrouped' },
        makeFolders(),
        visibleWorktrees
      )
    ).toBeNull();
  });

  it('files a dragged session onto a folder and rejects unknown folder targets', () => {
    expect(
      getWorkspaceFolderDropAction(
        { type: 'session', id: standaloneSession },
        folderTarget(folderB),
        makeFolders(),
        visibleWorktrees
      )
    ).toEqual({ type: 'move-session', sessionId: standaloneSession, folderId: folderB });
    expect(
      getWorkspaceFolderDropAction(
        { type: 'session', id: standaloneSession },
        folderTarget('missing'),
        makeFolders(),
        visibleWorktrees
      )
    ).toBeNull();
  });

  it('ignores a dragged session dropped on Ungrouped', () => {
    expect(
      getWorkspaceFolderDropAction(
        { type: 'session', id: standaloneSession },
        { type: 'ungrouped' },
        makeFolders(),
        visibleWorktrees
      )
    ).toBeNull();
  });

  it('reorders a folder before an earlier folder while preserving all members', () => {
    const folders = makeFolders();
    expect(
      getWorkspaceFolderDropAction(
        { type: 'folder', id: folderC },
        folderTarget(folderA),
        folders,
        visibleWorktrees
      )
    ).toEqual({ type: 'reorder-folders', folderIds: [folderC, folderA, folderB] });
    expect(folders).toEqual(makeFolders());
  });

  it('reorders a folder after a later folder', () => {
    expect(
      getWorkspaceFolderDropAction(
        { type: 'folder', id: folderA },
        folderTarget(folderC, 'after'),
        makeFolders(),
        visibleWorktrees
      )
    ).toEqual({ type: 'reorder-folders', folderIds: [folderB, folderC, folderA] });
  });

  it('does not nest folders, drop them in Ungrouped, or save unchanged ordering', () => {
    const drag = { type: 'folder', id: folderA } as const;
    expect(
      getWorkspaceFolderDropAction(drag, folderTarget(folderA), makeFolders(), visibleWorktrees)
    ).toBeNull();
    expect(
      getWorkspaceFolderDropAction(drag, { type: 'ungrouped' }, makeFolders(), visibleWorktrees)
    ).toBeNull();
    expect(
      getWorkspaceFolderDropAction(drag, folderTarget(folderB), makeFolders(), visibleWorktrees)
    ).toBeNull();
    expect(
      getWorkspaceFolderDropAction(
        { type: 'folder', id: 'missing' },
        folderTarget(folderB),
        makeFolders(),
        visibleWorktrees
      )
    ).toBeNull();
  });
});

describe('collapsed folder preferences', () => {
  it('isolates users and exact organization contexts, including OAuth user IDs', () => {
    const keys = [
      getCollapsedWorkspaceFoldersStorageKey('oauth/provider/user'),
      getCollapsedWorkspaceFoldersStorageKey('oauth/provider/user', folderA),
      getCollapsedWorkspaceFoldersStorageKey('oauth/provider/user', folderB),
      getCollapsedWorkspaceFoldersStorageKey('another-user'),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('round-trips valid state and rejects corrupt local storage', () => {
    expect(parseCollapsedWorkspaceFolders(JSON.stringify([folderA, folderB, folderA]))).toEqual([
      folderA,
      folderB,
    ]);
    for (const value of ['broken json', '{}', 'null', '["not-an-id"]']) {
      expect(parseCollapsedWorkspaceFolders(value)).toEqual([]);
    }
  });
});
