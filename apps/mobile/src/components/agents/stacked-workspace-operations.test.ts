import { describe, expect, it, vi } from 'vitest';

import {
  buildBranchConflictInstruction,
  buildWorkspaceOperationTargets,
  orderRestackTargets,
  restackStackTargets,
  type WorktreeBranchOperationResult,
  type WorktreeBranchOperationTarget,
} from './stacked-workspace-operations';

function target(
  worktreeId: string,
  overrides: Partial<WorktreeBranchOperationTarget> = {}
): WorktreeBranchOperationTarget {
  return {
    worktreeId,
    cloudAgentSessionId: `workspace_${worktreeId}`,
    branch: worktreeId,
    baseBranch: 'main',
    label: worktreeId,
    prNumber: null,
    prState: null,
    prUrl: null,
    stackNumber: null,
    stackPosition: null,
    isRoot: false,
    ...overrides,
  };
}

function result(operation: 'sync' | 'restack'): WorktreeBranchOperationResult {
  return {
    status: 'changed',
    operation,
    branch: 'feat/b',
    baseBranch: 'feat/a',
    baseSha: 'a'.repeat(40),
    previousRemoteSha: null,
    remoteSha: 'b'.repeat(40),
    headSha: 'c'.repeat(40),
  };
}

const root = target('root', { isRoot: true, stackPosition: 0, baseBranch: 'main' });
const middle = target('middle', { stackPosition: 1, baseBranch: 'main' });
const top = target('top', { stackPosition: 2, baseBranch: 'middle' });

describe('orderRestackTargets', () => {
  it('keeps ancestry order, skips the root, and skips layers without a live session', () => {
    expect(
      orderRestackTargets([root, middle, { ...top, cloudAgentSessionId: '' }]).map(
        entry => entry.worktreeId
      )
    ).toEqual(['middle']);
  });
});

describe('restackStackTargets', () => {
  it('stops on the first conflict and does not call later layers', async () => {
    const calls: string[] = [];
    const conflict: WorktreeBranchOperationResult = {
      status: 'conflict',
      operation: 'restack',
      branch: 'middle',
      baseBranch: 'main',
      baseSha: 'a'.repeat(40),
      previousRemoteSha: null,
      remoteSha: null,
      headSha: 'c'.repeat(40),
      files: ['src/a.ts'],
      command: 'git rebase main',
      instruction: 'Resolve src/a.ts',
    };
    const restack = vi.fn((entry: WorktreeBranchOperationTarget) => {
      calls.push(entry.worktreeId);
      return Promise.resolve(conflict);
    });

    const outcome = await restackStackTargets([root, middle, top], restack);

    expect(calls).toEqual(['middle']);
    expect(outcome.results).toHaveLength(1);
    expect(outcome.results[0]?.target.worktreeId).toBe('middle');
    expect(outcome.results[0]?.result.status).toBe('conflict');
    expect(outcome.stopped?.target.worktreeId).toBe('middle');
    expect(outcome.stopped?.result.status).toBe('conflict');
  });

  it('stops on the first refusal', async () => {
    const restack = vi.fn(() =>
      Promise.resolve<WorktreeBranchOperationResult>({
        status: 'refused',
        operation: 'restack',
        branch: null,
        baseBranch: null,
        baseSha: null,
        previousRemoteSha: null,
        remoteSha: null,
        headSha: null,
        reason: 'dirty_worktree',
        message: 'Dirty worktree',
      })
    );

    const outcome = await restackStackTargets([root, middle, top], restack);

    expect(restack).toHaveBeenCalledTimes(1);
    expect(outcome.stopped?.result.status).toBe('refused');
  });

  it('retries once when a restack layer settles as a sync, then continues', async () => {
    const responses = new Map<string, WorktreeBranchOperationResult[]>([
      ['middle', [result('sync'), result('restack')]],
      ['top', [result('restack')]],
    ]);
    const restack = vi.fn((entry: WorktreeBranchOperationTarget) => {
      const next = responses.get(entry.worktreeId)?.shift();
      if (!next) {
        throw new Error('unexpected call');
      }
      return Promise.resolve(next);
    });

    const outcome = await restackStackTargets([root, middle, top], restack);

    expect(restack.mock.calls.map(call => call[0].worktreeId)).toEqual(['middle', 'middle', 'top']);
    expect(outcome.results).toHaveLength(2);
    expect(outcome.stopped).toBeNull();
  });

  it('stops when the retry still answers a sync', async () => {
    const restack = vi.fn(() => Promise.resolve(result('sync')));

    const outcome = await restackStackTargets([root, middle, top], restack);

    expect(restack).toHaveBeenCalledTimes(2);
    expect(outcome.results).toEqual([]);
    expect(outcome.stopped?.target.worktreeId).toBe('middle');
    expect(outcome.stopped?.result.operation).toBe('sync');
  });
});

describe('buildBranchConflictInstruction', () => {
  it('prefers the server instruction when it is present', () => {
    const conflict: WorktreeBranchOperationResult = {
      status: 'conflict',
      operation: 'restack',
      branch: 'feat/b',
      baseBranch: 'feat/a',
      baseSha: 'a'.repeat(40),
      previousRemoteSha: null,
      remoteSha: null,
      headSha: 'c'.repeat(40),
      files: ['src/a.ts'],
      command: 'git rebase feat/a',
      instruction: 'Server instruction',
    };

    expect(buildBranchConflictInstruction(middle, conflict)).toBe('Server instruction');
  });

  it('builds a prompt naming the branch, command and conflicted files', () => {
    const conflict: WorktreeBranchOperationResult = {
      status: 'conflict',
      operation: 'restack',
      branch: 'feat/b',
      baseBranch: 'feat/a',
      baseSha: 'a'.repeat(40),
      previousRemoteSha: null,
      remoteSha: null,
      headSha: 'c'.repeat(40),
      files: ['src/a.ts', 'src/b.ts'],
      command: 'git rebase feat/a',
      instruction: '   ',
    };

    const prompt = buildBranchConflictInstruction(middle, conflict);

    expect(prompt).toContain('feat/b');
    expect(prompt).toContain('git rebase feat/a');
    expect(prompt).toContain('src/a.ts, src/b.ts');
  });
});

describe('buildWorkspaceOperationTargets', () => {
  it('orders ancestors root-first and uses the current session id for the current row', () => {
    const targets = buildWorkspaceOperationTargets(
      [
        {
          worktreeId: 'worktree_child',
          name: 'Child',
          branch: 'feat/b',
          baseBranch: 'feat/a',
          parentWorktreeId: 'worktree_root',
          cloudAgentSessionId: 'workspace_child',
        },
        {
          worktreeId: 'worktree_root',
          name: 'Root',
          branch: 'feat/a',
          baseBranch: 'main',
          parentWorktreeId: null,
          cloudAgentSessionId: 'workspace_root_stale',
        },
      ],
      { currentWorktreeId: 'worktree_root', currentCloudAgentSessionId: 'workspace_root_live' }
    );

    expect(targets.map(entry => entry.worktreeId)).toEqual(['worktree_root', 'worktree_child']);
    expect(targets[0]?.cloudAgentSessionId).toBe('workspace_root_live');
    expect(targets[0]?.isRoot).toBe(true);
    expect(targets[1]?.isRoot).toBe(false);
    expect(targets[1]?.label).toBe('Child');
  });
});
