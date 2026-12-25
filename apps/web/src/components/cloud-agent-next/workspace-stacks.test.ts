import { describe, expect, it, jest } from '@jest/globals';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import {
  buildWorkspaceStacks,
  getMostUrgentStackStatus,
  resolveStackedWorkspaceAvailability,
  selectWorkspaceStack,
  type WorkspaceStackNode,
} from './workspace-stacks';

function node(worktreeId: string, overrides: Partial<WorkspaceStackNode> = {}): WorkspaceStackNode {
  return {
    worktreeId,
    parentWorktreeId: null,
    branch: worktreeId,
    baseBranch: null,
    repositoryKey: 'github.com/acme/repo',
    pr: null,
    ...overrides,
  };
}

function pr(overrides: Partial<NonNullable<WorkspaceStackNode['pr']>> = {}) {
  return {
    number: 1,
    url: null,
    state: 'open',
    baseRef: null,
    stackNumber: null,
    stackPosition: null,
    stackSize: null,
    headSha: null,
    ...overrides,
  };
}

describe('buildWorkspaceStacks', () => {
  it('nests explicit parent links depth first and lists each worktree once', () => {
    const stacks = buildWorkspaceStacks([
      node('child', { parentWorktreeId: 'middle', branch: 'feat/child' }),
      node('root', { branch: 'feat/root' }),
      node('middle', { parentWorktreeId: 'root', branch: 'feat/middle' }),
    ]);
    expect(stacks).toHaveLength(1);
    expect(stacks[0]?.rootWorktreeId).toBe('root');
    expect(stacks[0]?.entries.map(entry => [entry.node.worktreeId, entry.depth])).toEqual([
      ['root', 0],
      ['middle', 1],
      ['child', 2],
    ]);
  });

  it('infers a stack chain from a shared PR stack number', () => {
    const stacks = buildWorkspaceStacks([
      node('b', { branch: 'feat/b', pr: pr({ stackNumber: 7, stackPosition: 2 }) }),
      node('a', { branch: 'feat/a', pr: pr({ stackNumber: 7, stackPosition: 1 }) }),
    ]);
    expect(stacks).toHaveLength(1);
    expect(stacks[0]?.entries.map(entry => entry.node.worktreeId)).toEqual(['a', 'b']);
  });

  it('infers a parent from the PR base ref only within the same repository', () => {
    const stacks = buildWorkspaceStacks([
      node('parent', { branch: 'feat/base', repositoryKey: 'github.com/acme/repo' }),
      node('child', {
        branch: 'feat/child',
        pr: pr({ baseRef: 'feat/base' }),
        repositoryKey: 'github.com/acme/repo',
      }),
      node('other-provider', {
        branch: 'feat/other',
        pr: pr({ baseRef: 'feat/base' }),
        repositoryKey: 'gitlab.com/acme/repo',
      }),
    ]);
    expect(stacks.map(stack => stack.entries.map(entry => entry.node.worktreeId))).toEqual([
      ['parent', 'child'],
      ['other-provider'],
    ]);
  });

  it('keeps a cycle deterministic instead of dropping entries', () => {
    const stacks = buildWorkspaceStacks([
      node('a', { parentWorktreeId: 'b' }),
      node('b', { parentWorktreeId: 'a' }),
    ]);
    expect(
      stacks.flatMap(stack => stack.entries.map(entry => entry.node.worktreeId)).sort()
    ).toEqual(['a', 'b']);
  });

  it('rejects an explicit parent link from another repository', () => {
    const stacks = buildWorkspaceStacks([
      node('parent', { repositoryKey: 'github.com/acme/repo' }),
      node('child', {
        parentWorktreeId: 'parent',
        repositoryKey: 'gitlab.com/acme/repo',
      }),
      node('same-repo-child', {
        parentWorktreeId: 'parent',
        repositoryKey: 'github.com/acme/repo',
      }),
    ]);

    expect(stacks.map(stack => stack.entries.map(entry => entry.node.worktreeId))).toEqual([
      ['parent', 'same-repo-child'],
      ['child'],
    ]);
  });

  it('keeps a durable parent link when one side only has a display-name key', () => {
    const stacks = buildWorkspaceStacks([
      node('parent', { repositoryKey: 'github:acme/repo' }),
      node('child', {
        parentWorktreeId: 'parent',
        repositoryKey: 'github.com/acme/repo',
      }),
    ]);

    expect(stacks.map(stack => stack.entries.map(entry => entry.node.worktreeId))).toEqual([
      ['parent', 'child'],
    ]);
  });
});

describe('selectWorkspaceStack', () => {
  const nodes = [
    node('root', { branch: 'feat/root' }),
    node('middle', { parentWorktreeId: 'root', branch: 'feat/middle' }),
    node('child', { parentWorktreeId: 'middle', branch: 'feat/child' }),
    node('sibling', { parentWorktreeId: 'root', branch: 'feat/sibling' }),
  ];

  it('keeps every descendant target when the selected worktree is the root', () => {
    const selection = selectWorkspaceStack(nodes, 'root');

    expect(selection.stack?.rootWorktreeId).toBe('root');
    expect(selection.stack?.entries.map(entry => entry.node.worktreeId)).toEqual([
      'root',
      'middle',
      'child',
      'sibling',
    ]);
    expect(selection.ancestorIds).toEqual(['root']);
  });

  it('keeps the full stack while the breadcrumb stops at the selected worktree', () => {
    const selection = selectWorkspaceStack(nodes, 'middle');

    expect(selection.stack?.entries.map(entry => entry.node.worktreeId)).toEqual([
      'root',
      'middle',
      'child',
      'sibling',
    ]);
    expect(selection.ancestorIds).toEqual(['root', 'middle']);
  });

  it('stops at a parent that is not loaded instead of looping or inventing a chain', () => {
    const selection = selectWorkspaceStack(
      [node('child', { parentWorktreeId: 'missing' })],
      'child'
    );

    expect(selection.stack?.entries.map(entry => entry.node.worktreeId)).toEqual(['child']);
    expect(selection.ancestorIds).toEqual(['child']);
  });

  it('bounds ancestry on a cycle without dropping the stack', () => {
    const selection = selectWorkspaceStack(
      [node('a', { parentWorktreeId: 'b' }), node('b', { parentWorktreeId: 'a' })],
      'a'
    );

    expect(selection.stack?.entries.map(entry => entry.node.worktreeId).sort()).toEqual(['a', 'b']);
    expect(selection.ancestorIds).toHaveLength(2);
    expect(selection.ancestorIds.at(-1)).toBe('a');
  });
});

function trackedNode(
  worktreeId: string,
  counts: { worktreeIdReads: number; branchReads: number },
  overrides: Partial<WorkspaceStackNode> = {}
): WorkspaceStackNode {
  const base = node(worktreeId, overrides);
  return {
    ...base,
    get worktreeId() {
      counts.worktreeIdReads += 1;
      return base.worktreeId;
    },
    get branch() {
      counts.branchReads += 1;
      return base.branch;
    },
  };
}

describe('workspace stack structural work counts', () => {
  it('builds many stacks with linear node reads', () => {
    const count = 200;
    const ids = Array.from({ length: count }, (_, index) => `wt-${index}`);
    const counts = { worktreeIdReads: 0, branchReads: 0 };
    const nodes = ids.map(id => trackedNode(id, counts));

    const stacks = buildWorkspaceStacks(nodes);

    expect(counts.worktreeIdReads).toBeLessThan(count * 12);
    expect(stacks.map(stack => stack.rootWorktreeId)).toEqual(ids);
  });

  it('traverses and sorts only the selected component', () => {
    const counts = { worktreeIdReads: 0, branchReads: 0 };
    const selectedRoot = trackedNode('selected-root', counts, { branch: 'feat/selected' });
    const selectedChild = trackedNode('selected-child', counts, {
      parentWorktreeId: 'selected-root',
      branch: 'feat/selected-child',
    });
    const unrelatedRoot = trackedNode('other-root', counts, { branch: 'feat/other-root' });
    const unrelatedCount = 60;
    const unrelatedChildren = Array.from({ length: unrelatedCount }, (_, index) =>
      trackedNode(`other-${index}`, counts, {
        parentWorktreeId: 'other-root',
        branch: `feat/${String((index * 37) % unrelatedCount).padStart(3, '0')}`,
      })
    );
    const allNodes = [selectedRoot, selectedChild, unrelatedRoot, ...unrelatedChildren];

    const selection = selectWorkspaceStack(allNodes, 'selected-child');

    expect(counts.branchReads).toBeLessThan(unrelatedCount * 2);
    expect(selection.stack?.entries.map(entry => entry.node.worktreeId)).toEqual([
      'selected-root',
      'selected-child',
    ]);
    expect(selection.ancestorIds).toEqual(['selected-root', 'selected-child']);
  });
});

describe('resolveStackedWorkspaceAvailability', () => {
  it('keeps the root action available from the fallback before preflight loads', () => {
    expect(
      resolveStackedWorkspaceAvailability({
        source: undefined,
        isPending: false,
        isError: false,
        fallbackCanCreate: true,
        fallbackDisabledReason: null,
      })
    ).toEqual({ canCreateStackedWorkspace: true, createStackedWorkspaceDisabledReason: null });
  });

  it('trusts the authoritative preflight and disables an unpushed parent branch', () => {
    expect(
      resolveStackedWorkspaceAvailability({
        source: { basePushed: true, branch: 'feat/root' },
        isPending: false,
        isError: false,
        fallbackCanCreate: false,
        fallbackDisabledReason: 'stale',
      })
    ).toEqual({ canCreateStackedWorkspace: true, createStackedWorkspaceDisabledReason: null });

    expect(
      resolveStackedWorkspaceAvailability({
        source: { basePushed: false, branch: 'feat/root' },
        isPending: false,
        isError: false,
        fallbackCanCreate: true,
        fallbackDisabledReason: null,
      })
    ).toEqual({
      canCreateStackedWorkspace: false,
      createStackedWorkspaceDisabledReason:
        'Push `feat/root` first; it will be pushed after the next successful turn, or enable auto-commit',
    });
  });

  it('stays disabled while the preflight is pending or failed', () => {
    expect(
      resolveStackedWorkspaceAvailability({
        source: undefined,
        isPending: true,
        isError: false,
        fallbackCanCreate: true,
        fallbackDisabledReason: null,
      }).canCreateStackedWorkspace
    ).toBe(false);
    expect(
      resolveStackedWorkspaceAvailability({
        source: undefined,
        isPending: false,
        isError: true,
        fallbackCanCreate: true,
        fallbackDisabledReason: null,
      }).canCreateStackedWorkspace
    ).toBe(false);
  });

  it('shows the known preflight error instead of the generic disabled reason', () => {
    const errorMessage =
      'The GitHub organization IP allow list blocks Kilo from reading this branch.';
    expect(
      resolveStackedWorkspaceAvailability({
        source: undefined,
        isPending: false,
        isError: true,
        ipAllowListMessage: errorMessage,
        fallbackCanCreate: true,
        fallbackDisabledReason: null,
      })
    ).toEqual({
      canCreateStackedWorkspace: false,
      createStackedWorkspaceDisabledReason: errorMessage,
    });
  });

  it('blocks stacking after a denied refresh retains a successful preflight', async () => {
    const client = new QueryClient();
    const source = { basePushed: true, branch: 'feat/root' };
    const denial = new Error('The GitHub organization IP allow list blocks this branch check.');
    const observer = new QueryObserver(client, {
      queryKey: ['stacked-workspace-source'],
      queryFn: jest
        .fn<() => Promise<typeof source>>()
        .mockResolvedValueOnce(source)
        .mockRejectedValueOnce(denial),
      retry: false,
    });
    const fallback = { fallbackCanCreate: true, fallbackDisabledReason: null };

    try {
      const before = await observer.refetch();
      expect(
        resolveStackedWorkspaceAvailability({
          ...fallback,
          source: before.data,
          isPending: before.isPending,
          isError: before.isError,
        })
      ).toMatchObject({ canCreateStackedWorkspace: true });

      const after = await observer.refetch();
      expect(after).toMatchObject({ data: source, error: denial, isRefetchError: true });
      expect(
        resolveStackedWorkspaceAvailability({
          ...fallback,
          source: after.data,
          isPending: after.isPending,
          isError: after.isError,
          ipAllowListMessage: after.error?.message,
        })
      ).toEqual({
        canCreateStackedWorkspace: false,
        createStackedWorkspaceDisabledReason: denial.message,
      });
      expect(
        resolveStackedWorkspaceAvailability({
          ...fallback,
          source: after.data,
          isPending: after.isPending,
          isError: after.isError,
        })
      ).toMatchObject({ canCreateStackedWorkspace: true });
    } finally {
      client.clear();
    }
  });
});

describe('getMostUrgentStackStatus', () => {
  it('prefers attention over running and failed, and returns null for none', () => {
    expect(getMostUrgentStackStatus(['idle', 'failed', 'busy'])).toBe('busy');
    expect(getMostUrgentStackStatus(['busy', 'permission'])).toBe('permission');
    expect(getMostUrgentStackStatus([null, 'completed'])).toBeNull();
  });

  it('preserves the original status of the most urgent member', () => {
    expect(getMostUrgentStackStatus(['question', 'permission'])).toBe('question');
    expect(getMostUrgentStackStatus(['busy', 'retry'])).toBe('busy');
    expect(getMostUrgentStackStatus(['retry', 'busy'])).toBe('retry');
    expect(getMostUrgentStackStatus(['failed', 'system_interrupted'])).toBe('failed');
    expect(getMostUrgentStackStatus(['system_interrupted', 'failed'])).toBe('system_interrupted');
  });
});
