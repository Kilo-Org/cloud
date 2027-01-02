import type { WorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2, shared_cloud_agent_sessions } from '@kilocode/db/schema';
import type * as WorkerUtils from '@kilocode/worker-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  WORKSPACE_IDENTITY_CONFLICT,
  PERSONAL_SESSION_TENANT_CONFLICT,
} from '@kilocode/session-ingest-contracts';
import {
  assertHostedWorkspaceSessionDeletable,
  deleteHostedWorkspaceSessionRows,
} from './hosted-workspace-session';

const membership = vi.hoisted(() => ({ allowed: true }));
vi.mock('@kilocode/worker-utils', async importOriginal => {
  const actual = await importOriginal<typeof WorkerUtils>();
  return { ...actual, hasOrganizationAccess: async () => membership.allowed };
});

beforeEach(() => {
  membership.allowed = true;
});

const workspaceId = 'worktree_11111111-1111-4111-8111-111111111111';
const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111';
const kiloSessionId = 'ses_11111111111111111111111111';
const siblingSessionId = 'ses_22222222222222222222222222';

const target = {
  session_id: kiloSessionId,
  cloud_agent_session_id: cloudAgentSessionId,
  cloud_agent_worktree_id: workspaceId,
  parent_session_id: null,
  organization_id: null,
};

function selectBuilder(value: unknown[]) {
  return {
    from: vi.fn(() => ({
      where: vi.fn(() => ({
        limit: vi.fn(() => Promise.resolve(value)),
        then: (resolve: (rows: unknown[]) => unknown) => resolve(value),
      })),
    })),
  };
}

function manifestSelectBuilder(value: unknown[]) {
  return {
    from: vi.fn(() => ({
      where: vi.fn(() => ({
        limit: vi.fn(() => ({ for: vi.fn(() => Promise.resolve(value)) })),
        orderBy: vi.fn(() => ({ for: vi.fn(() => Promise.resolve(value)) })),
      })),
    })),
  };
}

function lockedSelectBuilder(value: unknown[], lock: () => void, ordered: boolean) {
  const lockResult = { for: vi.fn(() => (lock(), Promise.resolve(value))) };
  return {
    from: vi.fn(() => ({
      where: vi.fn(() =>
        ordered ? { orderBy: vi.fn(() => lockResult) } : { limit: vi.fn(() => lockResult) }
      ),
    })),
  };
}

type DeleteRow = {
  session_id: string;
  cloud_agent_worktree_id: string | null;
  parent_session_id: string | null;
  organization_id: string | null;
  cloud_agent_session_id: string | null;
  git_url: string | null;
  git_branch: string | null;
  created_on_platform: string;
};

function deleteRow(
  sessionId: string,
  worktreeId: string | null,
  overrides: Partial<DeleteRow> = {}
): DeleteRow {
  return {
    session_id: sessionId,
    cloud_agent_worktree_id: worktreeId,
    parent_session_id: null,
    organization_id: null,
    cloud_agent_session_id: sessionId === kiloSessionId ? cloudAgentSessionId : null,
    git_url: null,
    git_branch: null,
    created_on_platform: 'agent-manager',
    ...overrides,
  };
}

function createDb(
  options: {
    deleteRows: boolean;
    rows?: DeleteRow[];
    treeRows?: { session_id: string; depth: number }[];
    manifestRows?: unknown[];
    userId?: string;
    organizationId?: string | null;
  } = { deleteRows: false }
) {
  const userId = options.userId ?? 'oauth/lock-order';
  const organizationId = options.organizationId ?? null;
  const locks: string[] = [];
  const updateCalls: {
    table: unknown;
    set: Record<string, unknown>;
  }[] = [];
  const deleteCalls: { table: unknown }[] = [];
  const rows = options.rows ?? [deleteRow(kiloSessionId, workspaceId)];
  const treeRows = options.treeRows ?? [{ session_id: kiloSessionId, depth: 0 }];
  const worktreeIds = [
    ...new Set(
      rows.flatMap(row =>
        row.cloud_agent_worktree_id == null ? [] : [row.cloud_agent_worktree_id]
      )
    ),
  ];
  const manifestRows =
    options.manifestRows ?? worktreeIds.map(worktree_id => ({ worktree_id, session_manifest: [] }));
  const builders = [
    selectBuilder([{ ...target, organization_id: organizationId }]),
    lockedSelectBuilder(
      [
        {
          deletionStartedAt: null,
          organizationId,
          ownerId: userId,
          version: 1,
        },
      ],
      () => locks.push('worktree'),
      false
    ),
    lockedSelectBuilder(
      [
        {
          sessionId: kiloSessionId,
          cloudAgentSessionId,
          worktreeId: workspaceId,
          parentSessionId: null,
        },
        {
          sessionId: siblingSessionId,
          cloudAgentSessionId: 'workspace_22222222-2222-4222-8222-222222222222',
          worktreeId: workspaceId,
          parentSessionId: null,
        },
      ],
      () => locks.push('roots'),
      true
    ),
    ...(options.deleteRows
      ? [lockedSelectBuilder(rows, () => undefined, true), manifestSelectBuilder(manifestRows)]
      : []),
  ];
  let selectIndex = 0;
  const tx = {
    select: vi.fn(() => builders[selectIndex++]),
    execute: vi.fn(() => Promise.resolve({ rows: treeRows })),
    insert: vi.fn(() => ({
      values: vi.fn(() => ({ onConflictDoUpdate: vi.fn(async () => undefined) })),
    })),
    delete: vi.fn((table: unknown) => ({
      where: vi.fn(() => {
        deleteCalls.push({ table });
        return Promise.resolve();
      }),
    })),
    update: vi.fn((table: unknown) => ({
      set: vi.fn((set: Record<string, unknown>) => ({
        where: vi.fn(() => {
          updateCalls.push({ table, set });
          return Promise.resolve();
        }),
      })),
    })),
  };
  const db = {
    transaction: vi.fn(async callback => callback(tx)),
  } as unknown as WorkerDb;

  const tabUpdates = () =>
    updateCalls.filter(call => 'closed_session_ids' in call.set || 'tab_order' in call.set);
  return { db, locks, updateCalls, deleteCalls, tabUpdates };
}

describe('hosted workspace session delete lock order', () => {
  it('checks deletability by locking worktree then roots', async () => {
    const { db, locks } = createDb({ deleteRows: false });

    await expect(
      assertHostedWorkspaceSessionDeletable(db, {
        kiloUserId: 'oauth/lock-order',
        sessionId: kiloSessionId,
        cloudAgentSessionId,
      })
    ).resolves.toEqual({ workspaceId });

    expect(locks).toEqual(['worktree', 'roots']);
  });

  it('deletes rows after locking worktree then roots', async () => {
    const { db, locks } = createDb({ deleteRows: true });

    await expect(
      deleteHostedWorkspaceSessionRows(db, {
        kiloUserId: 'oauth/lock-order',
        workspaceId,
        sessionId: kiloSessionId,
        cloudAgentSessionId,
      })
    ).resolves.toMatchObject({ deleted: true, deletedSessionIds: [kiloSessionId] });

    expect(locks).toEqual(['worktree', 'roots']);
  });

  it('batches tab cleanup and session deletion for a multi-session subtree', async () => {
    const childA = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
    const childB = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
    const { db, tabUpdates, deleteCalls } = createDb({
      deleteRows: true,
      userId: 'oauth/batch',
      rows: [
        deleteRow(kiloSessionId, workspaceId),
        deleteRow(childA, workspaceId, { parent_session_id: kiloSessionId }),
        deleteRow(childB, workspaceId, { parent_session_id: childA }),
      ],
      treeRows: [
        { session_id: childB, depth: 2 },
        { session_id: childA, depth: 1 },
        { session_id: kiloSessionId, depth: 0 },
      ],
    });

    await expect(
      deleteHostedWorkspaceSessionRows(db, {
        kiloUserId: 'oauth/batch',
        workspaceId,
        sessionId: kiloSessionId,
        cloudAgentSessionId,
      })
    ).resolves.toMatchObject({
      deleted: true,
      deletedSessionIds: [childB, childA, kiloSessionId],
    });

    expect(tabUpdates()).toHaveLength(1);
    expect(deleteCalls.map(call => call.table)).toEqual([
      cli_sessions_v2,
      shared_cloud_agent_sessions,
    ]);
  });

  it('rejects a descendant from another organization when requirePersonalSubtree is unset', async () => {
    const childSessionId = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
    const otherOrganizationId = '11111111-1111-4111-8111-111111111111';
    const { db, tabUpdates, deleteCalls } = createDb({
      deleteRows: true,
      userId: 'oauth/other-org-descendant',
      rows: [
        deleteRow(kiloSessionId, workspaceId),
        deleteRow(childSessionId, workspaceId, {
          parent_session_id: kiloSessionId,
          organization_id: otherOrganizationId,
        }),
      ],
      treeRows: [
        { session_id: childSessionId, depth: 1 },
        { session_id: kiloSessionId, depth: 0 },
      ],
    });

    await expect(
      deleteHostedWorkspaceSessionRows(db, {
        kiloUserId: 'oauth/other-org-descendant',
        workspaceId,
        sessionId: kiloSessionId,
        cloudAgentSessionId,
      })
    ).rejects.toMatchObject({ code: WORKSPACE_IDENTITY_CONFLICT });
    expect(tabUpdates()).toHaveLength(0);
    expect(deleteCalls).toHaveLength(0);
  });

  it('rejects an organization delete when active membership is denied', async () => {
    const organizationId = '22222222-2222-4222-8222-222222222222';
    membership.allowed = false;
    const { db, tabUpdates, deleteCalls } = createDb({
      deleteRows: true,
      userId: 'oauth/revoked-member',
      organizationId,
      rows: [deleteRow(kiloSessionId, workspaceId, { organization_id: organizationId })],
    });

    await expect(
      deleteHostedWorkspaceSessionRows(db, {
        kiloUserId: 'oauth/revoked-member',
        workspaceId,
        sessionId: kiloSessionId,
        cloudAgentSessionId,
        organizationId,
      })
    ).rejects.toMatchObject({ code: WORKSPACE_IDENTITY_CONFLICT });
    expect(tabUpdates()).toHaveLength(0);
    expect(deleteCalls).toHaveLength(0);
  });

  it('rejects a personal subtree request that names an organization', async () => {
    const { db, deleteCalls } = createDb({ deleteRows: true });

    await expect(
      deleteHostedWorkspaceSessionRows(db, {
        kiloUserId: 'oauth/lock-order',
        workspaceId,
        sessionId: kiloSessionId,
        cloudAgentSessionId,
        organizationId: '33333333-3333-4333-8333-333333333333',
        requirePersonalSubtree: true,
      })
    ).rejects.toMatchObject({ code: PERSONAL_SESSION_TENANT_CONFLICT });
    expect(deleteCalls).toHaveLength(0);
  });

  it('issues one tab update per non-null workspace', async () => {
    const secondWorkspaceId = 'worktree_22222222-2222-4222-8222-222222222222';
    const localSessionId = 'ses_33333333333333333333333333';
    const { db, tabUpdates, deleteCalls } = createDb({
      deleteRows: true,
      userId: 'oauth/multi-workspace',
      rows: [
        deleteRow(kiloSessionId, workspaceId),
        deleteRow(siblingSessionId, secondWorkspaceId),
        deleteRow(localSessionId, null),
      ],
      treeRows: [
        { session_id: localSessionId, depth: 2 },
        { session_id: siblingSessionId, depth: 1 },
        { session_id: kiloSessionId, depth: 0 },
      ],
    });

    await deleteHostedWorkspaceSessionRows(db, {
      kiloUserId: 'oauth/multi-workspace',
      workspaceId,
      sessionId: kiloSessionId,
      cloudAgentSessionId,
    });

    expect(tabUpdates()).toHaveLength(2);
    expect(deleteCalls.map(call => call.table)).toEqual([
      cli_sessions_v2,
      shared_cloud_agent_sessions,
    ]);
  });
});
