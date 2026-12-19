import type { WorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2, cloud_agent_worktrees } from '@kilocode/db/schema';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';

import {
  assertHostedWorkspaceSessionDeletable,
  deleteHostedWorkspaceSessionRows,
} from './hosted-workspace-session';

const workspaceId = 'worktree_11111111-1111-4111-8111-111111111111';
const otherWorkspaceId = 'worktree_22222222-2222-4222-8222-222222222222';
const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111';
const kiloSessionId = 'ses_11111111111111111111111111';
const siblingSessionId = 'ses_22222222222222222222222222';
const childSessionId = 'ses_33333333333333333333333333';

const target = {
  session_id: kiloSessionId,
  cloud_agent_session_id: cloudAgentSessionId,
  cloud_agent_worktree_id: workspaceId,
  parent_session_id: null,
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
  cloud_agent_session_id: string;
  git_url: string | null;
  git_branch: string | null;
  created_on_platform: string;
};

type RecordedUpdate = { table: unknown; values: Record<string, unknown>; condition: unknown };
type RecordedDelete = { table: unknown; condition: unknown };

function sessionDeleteRow(overrides: Partial<DeleteRow> = {}): DeleteRow {
  return {
    session_id: kiloSessionId,
    cloud_agent_worktree_id: workspaceId,
    parent_session_id: null,
    organization_id: null,
    cloud_agent_session_id: cloudAgentSessionId,
    git_url: null,
    git_branch: null,
    created_on_platform: 'agent-manager',
    ...overrides,
  };
}

function createDb(options: {
  deleteRows: boolean;
  rows?: DeleteRow[];
  treeRows?: { session_id: string; depth: number }[];
  manifestRows?: unknown[];
}) {
  const locks: string[] = [];
  const updates: RecordedUpdate[] = [];
  const deletes: RecordedDelete[] = [];
  const builders = [
    selectBuilder([target]),
    lockedSelectBuilder([{ deletionStartedAt: null }], () => locks.push('worktree'), false),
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
    selectBuilder(options.rows ?? [sessionDeleteRow()]),
    manifestSelectBuilder(
      options.manifestRows ?? [
        {
          session_manifest: [
            {
              sessionId: kiloSessionId,
              cloudAgentSessionId,
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        },
      ]
    ),
  ];
  let selectIndex = 0;
  const tx = {
    select: vi.fn(() => builders[selectIndex++]),
    execute: vi.fn(() =>
      Promise.resolve({ rows: options.treeRows ?? [{ session_id: kiloSessionId, depth: 0 }] })
    ),
    insert: vi.fn(() => ({
      values: vi.fn(() => ({ onConflictDoUpdate: vi.fn(async () => undefined) })),
    })),
    delete: vi.fn((table: unknown) => ({
      where: vi.fn((condition: unknown) => {
        deletes.push({ table, condition });
        return Promise.resolve();
      }),
    })),
    update: vi.fn((table: unknown) => ({
      set: vi.fn((values: Record<string, unknown>) => ({
        where: vi.fn((condition: unknown) => {
          updates.push({ table, values, condition });
          return Promise.resolve();
        }),
      })),
    })),
  };
  const db = {
    transaction: vi.fn(async callback => callback(tx)),
  } as unknown as WorkerDb;

  if (!options.deleteRows) builders.splice(3, 2);
  return { db, locks, updates, deletes };
}

function tabUpdates(updates: RecordedUpdate[]) {
  return updates.filter(
    update => update.table === cloud_agent_worktrees && 'tab_order' in update.values
  );
}

function sessionDeletes(deletes: RecordedDelete[]) {
  return deletes.filter(entry => entry.table === cli_sessions_v2);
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
});

describe('hosted workspace session delete batching', () => {
  it('batches tab removal and session deletion for a workspace subtree', async () => {
    const { db, updates, deletes } = createDb({
      deleteRows: true,
      rows: [
        sessionDeleteRow(),
        sessionDeleteRow({ session_id: childSessionId, parent_session_id: kiloSessionId }),
      ],
      treeRows: [
        { session_id: childSessionId, depth: 1 },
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
      deletedSessionIds: [childSessionId, kiloSessionId],
    });

    const tabs = tabUpdates(updates);
    const sessionDeleteCalls = sessionDeletes(deletes);
    expect(tabs).toHaveLength(1);
    expect(sessionDeleteCalls).toHaveLength(1);

    const dialect = new PgDialect();
    const update = tabs[0]!;
    const closedQuery = dialect.sqlToQuery(update.values.closed_session_ids as SQL);
    expect(closedQuery.sql).toContain('WITH ORDINALITY');
    expect(closedQuery.sql).toContain('ORDER BY ord');
    expect(closedQuery.sql).not.toContain('array_remove');

    const updateWhere = dialect.sqlToQuery(update.condition as SQL);
    expect(updateWhere.sql).toContain('&&');
    expect(updateWhere.params[0]).toBe(workspaceId);
    expect(updateWhere.params[1]).toBe('oauth/batch');
    expect(
      updateWhere.params.some(
        param =>
          Array.isArray(param) && param.includes(kiloSessionId) && param.includes(childSessionId)
      )
    ).toBe(true);

    const deleteQuery = dialect.sqlToQuery(sessionDeleteCalls[0]!.condition as SQL);
    expect(deleteQuery.sql).toContain('"cli_sessions_v2"."kilo_user_id" =');
    expect(deleteQuery.sql).toContain('"cli_sessions_v2"."session_id" = ANY(');
    expect(deleteQuery.params).toContain('oauth/batch');
    expect(
      deleteQuery.params.some(
        param =>
          Array.isArray(param) && param.includes(kiloSessionId) && param.includes(childSessionId)
      )
    ).toBe(true);
  });

  it('preserves unaffected tab columns without rewriting them', async () => {
    const { db, updates } = createDb({ deleteRows: true });

    await deleteHostedWorkspaceSessionRows(db, {
      kiloUserId: 'oauth/preserve-columns',
      workspaceId,
      sessionId: kiloSessionId,
      cloudAgentSessionId,
    });

    const dialect = new PgDialect();
    const update = tabUpdates(updates)[0]!;
    for (const column of ['closed_session_ids', 'tab_order'] as const) {
      const query = dialect.sqlToQuery(update.values[column] as SQL);
      expect(query.sql).toContain(`CASE WHEN "cloud_agent_worktrees"."${column}" && `);
      expect(query.sql).toContain(`ELSE "cloud_agent_worktrees"."${column}" END`);
      expect(query.sql).not.toContain('IS NULL THEN NULL');
    }
  });

  it('deduplicates repeated session ids in tab removal params', async () => {
    const { db, updates } = createDb({
      deleteRows: true,
      rows: [sessionDeleteRow(), sessionDeleteRow()],
    });

    await deleteHostedWorkspaceSessionRows(db, {
      kiloUserId: 'oauth/dedup',
      workspaceId,
      sessionId: kiloSessionId,
      cloudAgentSessionId,
    });

    const dialect = new PgDialect();
    const update = tabUpdates(updates)[0]!;
    const updateWhere = dialect.sqlToQuery(update.condition as SQL);
    expect(
      updateWhere.params.some(
        param => Array.isArray(param) && param.length === 1 && param[0] === kiloSessionId
      )
    ).toBe(true);
  });

  it('groups tab updates per worktree in sorted order', async () => {
    const { db, updates, deletes } = createDb({
      deleteRows: true,
      rows: [
        sessionDeleteRow({ cloud_agent_worktree_id: otherWorkspaceId }),
        sessionDeleteRow({ cloud_agent_worktree_id: workspaceId }),
      ],
      treeRows: [
        { session_id: childSessionId, depth: 1 },
        { session_id: kiloSessionId, depth: 0 },
      ],
    });

    await deleteHostedWorkspaceSessionRows(db, {
      kiloUserId: 'oauth/multi',
      workspaceId,
      sessionId: kiloSessionId,
      cloudAgentSessionId,
    });

    const dialect = new PgDialect();
    const tabs = tabUpdates(updates);
    expect(tabs).toHaveLength(2);
    expect(tabs.map(update => dialect.sqlToQuery(update.condition as SQL).params[0])).toEqual([
      workspaceId,
      otherWorkspaceId,
    ]);
    expect(sessionDeletes(deletes)).toHaveLength(1);
  });

  it('skips tab updates when no deleted row has a worktree id', async () => {
    const { db, updates, deletes } = createDb({
      deleteRows: true,
      rows: [
        sessionDeleteRow({ cloud_agent_worktree_id: null }),
        sessionDeleteRow({
          session_id: childSessionId,
          cloud_agent_worktree_id: null,
          parent_session_id: kiloSessionId,
        }),
      ],
      treeRows: [
        { session_id: childSessionId, depth: 1 },
        { session_id: kiloSessionId, depth: 0 },
      ],
    });

    await deleteHostedWorkspaceSessionRows(db, {
      kiloUserId: 'oauth/null-worktree',
      workspaceId,
      sessionId: kiloSessionId,
      cloudAgentSessionId,
    });

    expect(tabUpdates(updates)).toHaveLength(0);
    expect(sessionDeletes(deletes)).toHaveLength(1);
  });

  it('batches one tab update and one delete for a multi-level subtree', async () => {
    const grandchildSessionId = 'ses_44444444444444444444444444';
    const { db, updates, deletes } = createDb({
      deleteRows: true,
      rows: [
        sessionDeleteRow(),
        sessionDeleteRow({ session_id: childSessionId, parent_session_id: kiloSessionId }),
        sessionDeleteRow({
          session_id: grandchildSessionId,
          parent_session_id: childSessionId,
        }),
      ],
      treeRows: [
        { session_id: grandchildSessionId, depth: 2 },
        { session_id: childSessionId, depth: 1 },
        { session_id: kiloSessionId, depth: 0 },
      ],
    });

    await expect(
      deleteHostedWorkspaceSessionRows(db, {
        kiloUserId: 'oauth/deep-batch',
        workspaceId,
        sessionId: kiloSessionId,
        cloudAgentSessionId,
      })
    ).resolves.toMatchObject({
      deleted: true,
      deletedSessionIds: [grandchildSessionId, childSessionId, kiloSessionId],
    });

    const dialect = new PgDialect();
    const tabs = tabUpdates(updates);
    const sessionDeleteCalls = sessionDeletes(deletes);
    expect(tabs).toHaveLength(1);
    expect(sessionDeleteCalls).toHaveLength(1);

    const updateWhere = dialect.sqlToQuery(tabs[0]!.condition as SQL);
    expect(
      updateWhere.params.some(
        param =>
          Array.isArray(param) &&
          param.length === 3 &&
          param.includes(kiloSessionId) &&
          param.includes(childSessionId) &&
          param.includes(grandchildSessionId)
      )
    ).toBe(true);

    const deleteQuery = dialect.sqlToQuery(sessionDeleteCalls[0]!.condition as SQL);
    expect(deleteQuery.params).toContain('oauth/deep-batch');
    expect(
      deleteQuery.params.some(
        param =>
          Array.isArray(param) &&
          param.length === 3 &&
          param.includes(kiloSessionId) &&
          param.includes(childSessionId) &&
          param.includes(grandchildSessionId)
      )
    ).toBe(true);
  });
});
