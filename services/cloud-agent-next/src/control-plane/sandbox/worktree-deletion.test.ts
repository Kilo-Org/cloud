import { describe, expect, it } from 'vitest';
import { initialAllocationState, type AllocationState } from './allocation.js';
import {
  beginWorktreeDeletion,
  finishWorktreeDeletion,
  loadWorktreeDeletionJournal,
  worktreeDeletionCompleted,
  worktreeDeletionIsReplay,
  type WorktreeDeletionPlan,
  type WorktreeRuntimeDeletionJournal,
} from './worktree-deletion.js';

const WORKTREE_ID = 'worktree_11111111-1111-4111-8111-111111111111';
const KILO_SESSION_ID = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER_KILO_SESSION_ID = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';

function createStorage() {
  const values = new Map<string, unknown>();
  const kv = {
    get: (key: string) => values.get(key),
    put: (key: string, value: unknown) => {
      values.set(key, value);
    },
  };
  const storage = {
    kv,
    get: async (key: string) => values.get(key),
    put: async (key: string, value: unknown) => {
      values.set(key, value);
    },
  } as unknown as DurableObjectStorage;
  return { values, kv, storage };
}

function journal(
  overrides: Partial<WorktreeRuntimeDeletionJournal> = {}
): WorktreeRuntimeDeletionJournal {
  return {
    sessionIds: [KILO_SESSION_ID],
    resourcesCleaned: true,
    destroyed: true,
    completed: true,
    exclusiveTeardown: true,
    ...overrides,
  };
}

function allocation(overrides: Partial<AllocationState> = {}): AllocationState {
  return {
    ...initialAllocationState(),
    kind: 'connected',
    allocationId: 'allocation-1',
    providerRef: 'provider-ref-1',
    ...overrides,
  };
}

describe('worktreeDeletionCompleted', () => {
  it('treats an absent journal and incomplete states as not completed', () => {
    expect(worktreeDeletionCompleted(undefined, { exclusive: true })).toBe(false);
    expect(
      worktreeDeletionCompleted(
        journal({ completed: false, resourcesCleaned: false, destroyed: false }),
        { exclusive: true }
      )
    ).toBe(false);
    expect(
      worktreeDeletionCompleted(
        journal({ completed: false, resourcesCleaned: true, destroyed: false }),
        {
          exclusive: true,
        }
      )
    ).toBe(false);
    expect(
      worktreeDeletionCompleted(
        journal({ completed: false, resourcesCleaned: false, destroyed: true }),
        {
          exclusive: false,
        }
      )
    ).toBe(false);
  });

  it('recognizes pre-fix persisted journals for both exclusive and shared teardown', () => {
    const legacyExclusive = journal({
      completed: false,
      resourcesCleaned: true,
      destroyed: true,
      exclusiveTeardown: true,
    });
    expect(worktreeDeletionCompleted(legacyExclusive, { exclusive: true })).toBe(true);
    expect(worktreeDeletionCompleted(legacyExclusive)).toBe(true);

    const legacyShared = journal({
      completed: false,
      resourcesCleaned: true,
      destroyed: false,
      exclusiveTeardown: false,
    });
    expect(worktreeDeletionCompleted(legacyShared, { exclusive: false })).toBe(true);
    expect(worktreeDeletionCompleted(legacyShared, { exclusive: true })).toBe(false);
    expect(worktreeDeletionCompleted(legacyShared)).toBe(true);
  });

  it('does not treat a completed journal as destroyed for an exclusive teardown', () => {
    const completedShared = journal({
      completed: true,
      resourcesCleaned: true,
      destroyed: false,
      exclusiveTeardown: false,
    });
    expect(worktreeDeletionCompleted(completedShared, { exclusive: true })).toBe(false);
    expect(worktreeDeletionCompleted(completedShared, { exclusive: false })).toBe(true);
    expect(worktreeDeletionCompleted(completedShared)).toBe(true);

    const completedExclusive = journal({
      completed: true,
      resourcesCleaned: false,
      destroyed: false,
      exclusiveTeardown: true,
    });
    expect(worktreeDeletionCompleted(completedExclusive, { exclusive: true })).toBe(false);
    expect(
      worktreeDeletionCompleted(
        journal({
          completed: true,
          resourcesCleaned: false,
          destroyed: true,
          exclusiveTeardown: true,
        }),
        { exclusive: true }
      )
    ).toBe(true);
  });

  it('does not replay a finished shared journal for an exclusive retry', async () => {
    const { storage } = createStorage();
    const first = await beginWorktreeDeletion({
      request: {
        worktreeId: WORKTREE_ID,
        kiloUserId: 'user-1',
        location: { sandboxId: 'sbx_test', provider: 'aws' },
        sessionIds: [KILO_SESSION_ID],
      },
      exclusive: false,
      storage,
      allocation: allocation(),
      hasConnection: true,
    });
    expect(first.action).toBe('shared');
    await finishWorktreeDeletion(storage, WORKTREE_ID, first);

    const exclusiveRetry = await beginWorktreeDeletion({
      request: {
        worktreeId: WORKTREE_ID,
        kiloUserId: 'user-1',
        location: { sandboxId: 'sbx_test', provider: 'aws' },
        sessionIds: [KILO_SESSION_ID],
      },
      exclusive: true,
      storage,
      allocation: allocation(),
      hasConnection: false,
    });
    expect(exclusiveRetry.action).not.toBe('replay');
    expect(exclusiveRetry.journal.resourcesCleaned).toBe(true);
    expect(exclusiveRetry.journal.destroyed).toBe(false);
  });
});

describe('worktreeDeletionIsReplay', () => {
  it('requires the request sessions to be covered by the journal manifest', () => {
    const complete = journal();
    expect(worktreeDeletionIsReplay(complete, [KILO_SESSION_ID], true)).toBe(true);
    expect(worktreeDeletionIsReplay(complete, [KILO_SESSION_ID, OTHER_KILO_SESSION_ID], true)).toBe(
      false
    );
    expect(worktreeDeletionIsReplay(undefined, [KILO_SESSION_ID], true)).toBe(false);
  });

  it('replays a pre-fix finished exclusive journal without the completed flag', () => {
    const legacy = journal({ completed: false });
    expect(worktreeDeletionIsReplay(legacy, [KILO_SESSION_ID], true)).toBe(true);
  });
});

describe('worktree deletion journal lifecycle', () => {
  it('persists completed: true on finish with monotonic destroyed state', async () => {
    const { storage } = createStorage();
    const plan = await beginWorktreeDeletion({
      request: {
        worktreeId: WORKTREE_ID,
        kiloUserId: 'user-1',
        location: { sandboxId: 'sbx_test', provider: 'aws' },
        sessionIds: [KILO_SESSION_ID],
      },
      exclusive: true,
      storage,
      allocation: allocation(),
      hasConnection: false,
    });
    expect(plan.action).toBe('stop');
    expect(plan.journal.completed).toBe(false);

    const finished = await finishWorktreeDeletion(storage, WORKTREE_ID, plan);
    expect(finished).toMatchObject({
      resourcesCleaned: true,
      destroyed: true,
      completed: true,
    });
    await expect(loadWorktreeDeletionJournal(storage, WORKTREE_ID)).resolves.toMatchObject({
      completed: true,
      resourcesCleaned: true,
      destroyed: true,
    });
  });

  it('does not downgrade a shared finish that already destroyed the sandbox', async () => {
    const { storage } = createStorage();
    const plan: WorktreeDeletionPlan = {
      action: 'shared',
      journal: journal({
        completed: false,
        resourcesCleaned: false,
        destroyed: true,
        exclusiveTeardown: false,
      }),
      exclusive: false,
      allocationId: 'allocation-1',
      providerRef: null,
    };

    const finished = await finishWorktreeDeletion(storage, WORKTREE_ID, plan);
    expect(finished).toMatchObject({
      resourcesCleaned: true,
      destroyed: true,
      completed: true,
    });
  });

  it('replays a completed journal after finish', async () => {
    const { storage } = createStorage();
    const first = await beginWorktreeDeletion({
      request: {
        worktreeId: WORKTREE_ID,
        kiloUserId: 'user-1',
        location: { sandboxId: 'sbx_test', provider: 'aws' },
        sessionIds: [KILO_SESSION_ID],
      },
      exclusive: true,
      storage,
      allocation: allocation(),
      hasConnection: false,
    });
    await finishWorktreeDeletion(storage, WORKTREE_ID, first);

    const retry = await beginWorktreeDeletion({
      request: {
        worktreeId: WORKTREE_ID,
        kiloUserId: 'user-1',
        location: { sandboxId: 'sbx_test', provider: 'aws' },
        sessionIds: [KILO_SESSION_ID],
      },
      exclusive: true,
      storage,
      allocation: allocation(),
      hasConnection: false,
    });
    expect(retry.action).toBe('replay');
    expect(retry.journal.completed).toBe(true);
  });

  it('keeps an incomplete journal non-replaying and retryable', async () => {
    const { storage } = createStorage();
    const pending = await beginWorktreeDeletion({
      request: {
        worktreeId: WORKTREE_ID,
        kiloUserId: 'user-1',
        location: { sandboxId: 'sbx_test', provider: 'aws' },
        sessionIds: [KILO_SESSION_ID],
      },
      exclusive: true,
      storage,
      allocation: allocation(),
      hasConnection: false,
    });

    expect(pending.action).toBe('stop');
    const retry = await beginWorktreeDeletion({
      request: {
        worktreeId: WORKTREE_ID,
        kiloUserId: 'user-1',
        location: { sandboxId: 'sbx_test', provider: 'aws' },
        sessionIds: [KILO_SESSION_ID],
      },
      exclusive: true,
      storage,
      allocation: allocation(),
      hasConnection: false,
    });
    expect(retry.action).toBe('stop');
    expect(retry.journal).toMatchObject({
      completed: false,
      resourcesCleaned: false,
      destroyed: false,
    });
  });
});
