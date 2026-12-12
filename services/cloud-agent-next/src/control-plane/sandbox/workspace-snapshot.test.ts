import { describe, expect, it } from 'vitest';
import {
  discardedWorkspaceDisk,
  retainedWorkspaceRestore,
  workspaceSnapshotsEnabled,
  type WorkspaceSnapshotAllocation,
} from './workspace-snapshot.js';

describe('retainedWorkspaceRestore', () => {
  const owner = {
    sandboxId: 'sbx-1',
    workspaceId: 'worktree_00000000-0000-4000-8000-000000000000' as const,
    directory: '/workspace/app',
    userId: 'user-1',
  };
  const disk = (
    allocationId: string,
    fields: Partial<WorkspaceSnapshotAllocation> = {}
  ): WorkspaceSnapshotAllocation => ({
    allocationId,
    runtimeIdentity: 'runtime-1',
    owner,
    invalidationGeneration: 0,
    lastMutationAt: 0,
    ...fields,
  });
  const restoredFrom = (sourceAllocationId: string) => ({ sourceAllocationId, confirmed: true });

  it('restores from the previous allocation when it prepared and went idle', () => {
    const previous = disk('alloc-b', {
      prepared: true,
      idleConnectionId: 'conn-b',
      restore: restoredFrom('alloc-a'),
    });
    expect(retainedWorkspaceRestore(previous, owner)).toEqual(restoredFrom('alloc-b'));
  });

  it('carries the source past an allocation that never prepared', () => {
    const previous = disk('alloc-b', {
      idleConnectionId: 'conn-b',
      restore: restoredFrom('alloc-a'),
    });
    expect(retainedWorkspaceRestore(previous, owner)).toEqual(restoredFrom('alloc-a'));
  });

  it('does not restore from an unprepared allocation without a source', () => {
    const previous = disk('alloc-a', { idleConnectionId: 'conn-a' });
    expect(retainedWorkspaceRestore(previous, owner)).toBeUndefined();
    expect(retainedWorkspaceRestore(previous, owner, previous.allocationId)).toBeUndefined();
  });

  it('does not restore from a prepared allocation that stopped while busy', () => {
    expect(retainedWorkspaceRestore(disk('alloc-a', { prepared: true }), owner)).toBeUndefined();
  });

  it('does not restore after Start fresh discards a prepared, idle allocation', () => {
    const previous = disk('alloc-b', {
      prepared: true,
      idleConnectionId: 'conn-b',
      restore: { ...restoredFrom('alloc-a'), retained: true },
      recovery: { allocationId: 'alloc-b', reason: 'workspace_wrapper_failed', failedAt: 1 },
    });
    expect(retainedWorkspaceRestore(discardedWorkspaceDisk(previous), owner)).toBeUndefined();
  });

  it('does not restore another owner', () => {
    const previous = disk('alloc-a', { prepared: true, idleConnectionId: 'conn-a' });
    expect(
      retainedWorkspaceRestore(previous, { ...owner, directory: '/workspace/other' })
    ).toBeUndefined();
  });
});

describe('workspaceSnapshotsEnabled', () => {
  it.each([
    { userId: 'user-1' },
    { userId: 'user-2', orgId: 'org-1' },
    { userId: 'user-3', orgId: 'org-2' },
  ])('enables every owner with the production wildcard: %j', source => {
    expect(workspaceSnapshotsEnabled({ WORKSPACE_SNAPSHOT_IDS: '*' }, source)).toBe(true);
  });

  it.each([undefined, '', ' , ', 'other-id', 'prefix-*'])(
    'does not enroll an unmatched owner with %j',
    raw => {
      expect(
        workspaceSnapshotsEnabled(
          { WORKSPACE_SNAPSHOT_IDS: raw },
          { userId: 'user-1', orgId: 'org-1' }
        )
      ).toBe(false);
    }
  );

  it.each(['  *  ', 'other-id, *, another-id'])(
    'accepts a wildcard alongside whitespace or IDs: %j',
    raw => {
      expect(
        workspaceSnapshotsEnabled(
          { WORKSPACE_SNAPSHOT_IDS: raw },
          { userId: 'user-1', orgId: 'org-1' }
        )
      ).toBe(true);
    }
  );

  it.each(['user-1', 'org-1', 'other-id, user-1 ', 'other-id, org-1 '])(
    'enrolls an organization workspace by user or organization ID: %j',
    raw => {
      expect(
        workspaceSnapshotsEnabled(
          { WORKSPACE_SNAPSHOT_IDS: raw },
          { userId: 'user-1', orgId: 'org-1' }
        )
      ).toBe(true);
    }
  );

  it('enrolls a personal workspace by user ID', () => {
    expect(
      workspaceSnapshotsEnabled({ WORKSPACE_SNAPSHOT_IDS: 'user-1' }, { userId: 'user-1' })
    ).toBe(true);
  });

  it('does not enroll a personal workspace by an unrelated organization ID', () => {
    expect(
      workspaceSnapshotsEnabled({ WORKSPACE_SNAPSHOT_IDS: 'org-1' }, { userId: 'user-1' })
    ).toBe(false);
  });
});
