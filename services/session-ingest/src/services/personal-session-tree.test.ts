import type { WorkerDb } from '@kilocode/db/client';
import {
  cli_sessions_v2,
  cloud_agent_worktrees,
  operation_ledgers,
  shared_cloud_agent_sessions,
} from '@kilocode/db/schema';
import {
  MANAGED_PERSONAL_SESSION_DELETE_INTENT,
  OPERATION_STATUS_ADMITTED,
  OPERATION_STATUS_RECONCILE_PENDING,
  SESSION_DELETE_CANONICAL_KEYS,
} from '@kilocode/db/operation-ledger';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';

import {
  commitPersonalSessionErase,
  prepareManagedPersonalSessionDelete,
} from './personal-session-tree';

const kiloUserId = 'user_personal_tree';
const rootSessionId = 'ses_00000000000000000000000001';
const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111';
const worktreeOne = 'worktree_11111111-1111-4111-8111-111111111111';
const worktreeTwo = 'worktree_22222222-2222-4222-8222-222222222222';

type SessionRow = {
  session_id: string;
  parent_session_id: string | null;
  organization_id: string | null;
  cloud_agent_session_id: string | null;
  cloud_agent_worktree_id: string | null;
  cloud_agent_session_scope_id: string | null;
  git_url: string | null;
  git_branch: string | null;
  created_on_platform: string;
};

function sessionRow(
  sessionId: string,
  worktreeId: string | null,
  overrides: Partial<SessionRow> = {}
): SessionRow {
  return {
    session_id: sessionId,
    parent_session_id: null,
    organization_id: null,
    cloud_agent_session_id: null,
    cloud_agent_worktree_id: worktreeId,
    cloud_agent_session_scope_id: null,
    git_url: null,
    git_branch: null,
    created_on_platform: 'agent-manager',
    ...overrides,
  };
}

function selectBuilder(value: unknown[]) {
  const result = {
    then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(value).then(resolve),
    for: vi.fn(() => Promise.resolve(value)),
  };
  return {
    from: vi.fn(() => ({
      where: vi.fn(() => ({
        then: result.then,
        for: result.for,
        orderBy: vi.fn(() => result),
        limit: vi.fn(() => result),
      })),
    })),
  };
}

function createDb(rows: SessionRow[]) {
  const treeRows = rows.map(row => ({
    session_id: row.session_id,
    parent_session_id: row.parent_session_id,
  }));
  const worktreeRows = rows.map(row => ({ worktreeId: row.cloud_agent_worktree_id }));
  const ledger = {
    id: 'ledger_1',
    status: OPERATION_STATUS_ADMITTED,
    canonical_result: {
      [SESSION_DELETE_CANONICAL_KEYS.runtimeAcknowledged]: true,
    },
  };
  const selectResults: unknown[][] = [rows, [ledger], worktreeRows];
  const executeResults = [
    { rows: treeRows },
    { rows: [] },
    { rows: treeRows.map(row => ({ session_id: row.session_id })) },
    { rows: [] },
  ];
  const updateCalls: { table: unknown; set: Record<string, unknown>; where: unknown }[] = [];
  const deleteCalls: { table: unknown }[] = [];

  const makeAwaited = (value: unknown) => ({
    then: (resolve: (rows: unknown) => unknown) => Promise.resolve(value).then(resolve),
  });

  const tx = {
    execute: vi.fn(() => Promise.resolve(executeResults.shift() ?? { rows: [] })),
    select: vi.fn(() => selectBuilder(selectResults.shift() ?? [])),
    delete: vi.fn((table: unknown) => ({
      where: vi.fn((condition: unknown) => {
        deleteCalls.push({ table });
        if (table === cli_sessions_v2) {
          return {
            then: (resolve: (rows: unknown) => unknown) => Promise.resolve([]).then(resolve),
            returning: vi.fn(() => Promise.resolve(rows)),
          };
        }
        return makeAwaited({ rows: [], condition });
      }),
    })),
    update: vi.fn((table: unknown) => ({
      set: vi.fn((set: Record<string, unknown>) => ({
        where: vi.fn((where: unknown) => {
          updateCalls.push({ table, set, where });
          return Promise.resolve();
        }),
      })),
    })),
  };
  const db = {
    transaction: vi.fn(async callback => callback(tx)),
  } as unknown as WorkerDb;

  const tabUpdates = () =>
    updateCalls.filter(
      call =>
        call.table === cloud_agent_worktrees &&
        ('closed_session_ids' in call.set || 'tab_order' in call.set)
    );
  return { db, tabUpdates, deleteCalls };
}

function createPrepareDb({
  rows,
  insertReturning,
  fallbackLedgerRows = [],
}: {
  rows: SessionRow[];
  insertReturning: {
    id: string;
    status: string;
    canonical_result: Record<string, unknown> | null;
  }[];
  fallbackLedgerRows?: {
    id: string;
    status: string;
    canonical_result: Record<string, unknown> | null;
  }[][];
}) {
  const treeRows = rows.map(row => ({
    session_id: row.session_id,
    parent_session_id: row.parent_session_id,
  }));
  const selectResults: unknown[][] = [
    [],
    [{ blocked_at: null, blocked_reason: null }],
    rows,
    ...fallbackLedgerRows,
  ];
  const executeResults = [
    { rows: treeRows },
    { rows: [] },
    { rows: treeRows },
    { rows: treeRows.map(row => ({ session_id: row.session_id })) },
  ];
  const selectTables: unknown[] = [];
  const insertedValues: Record<string, unknown>[] = [];
  const tx = {
    execute: vi.fn(() => Promise.resolve(executeResults.shift() ?? { rows: [] })),
    select: vi.fn(() => {
      const value = selectResults.shift() ?? [];
      const result = {
        then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(value).then(resolve),
        for: vi.fn(() => Promise.resolve(value)),
      };
      return {
        from: vi.fn((table: unknown) => {
          selectTables.push(table);
          return {
            where: vi.fn(() => ({
              then: result.then,
              for: result.for,
              orderBy: vi.fn(() => result),
              limit: vi.fn(() => result),
            })),
          };
        }),
      };
    }),
    insert: vi.fn(() => ({
      values: vi.fn((values: Record<string, unknown>) => {
        insertedValues.push(values);
        return {
          onConflictDoNothing: vi.fn(() => ({
            returning: vi.fn(() => Promise.resolve(insertReturning)),
          })),
        };
      }),
    })),
  };
  const db = {
    transaction: vi.fn(async callback => callback(tx)),
  } as unknown as WorkerDb;
  return {
    db,
    insertedValues,
    ledgerSelectCount: () => selectTables.filter(table => table === operation_ledgers).length,
  };
}

const dialect = new PgDialect();

function compiledParams(value: unknown): unknown[] {
  const { params } = dialect.sqlToQuery(value as SQL);
  return params;
}

describe('prepareManagedPersonalSessionDelete receipt handling', () => {
  const generation = '00000000-0000-4000-8000-000000000001';

  it('pins the generation from the inserted receipt without a follow-up select', async () => {
    const root = sessionRow(rootSessionId, null, {
      cloud_agent_session_id: cloudAgentSessionId,
    });
    const receipt = {
      id: 'ledger_1',
      status: OPERATION_STATUS_ADMITTED,
      canonical_result: {
        [SESSION_DELETE_CANONICAL_KEYS.kiloSessionId]: rootSessionId,
        [SESSION_DELETE_CANONICAL_KEYS.generation]: generation,
      },
    };
    const { db, insertedValues, ledgerSelectCount } = createPrepareDb({
      rows: [root],
      insertReturning: [receipt],
    });

    await expect(
      prepareManagedPersonalSessionDelete(db, {
        kiloUserId,
        sessionId: rootSessionId,
        cloudAgentSessionId,
        generation,
      })
    ).resolves.toEqual({ generation });
    expect(ledgerSelectCount()).toBe(1);
    expect(insertedValues).toHaveLength(1);
    expect(insertedValues[0]).toMatchObject({
      kilo_user_id: kiloUserId,
      domain: 'session',
      intent: MANAGED_PERSONAL_SESSION_DELETE_INTENT,
      operation_key: rootSessionId,
      resource_key: cloudAgentSessionId,
      taxonomy: 'safe-retry',
      canonical_result: {
        [SESSION_DELETE_CANONICAL_KEYS.kiloSessionId]: rootSessionId,
        [SESSION_DELETE_CANONICAL_KEYS.generation]: generation,
      },
    });
    expect(insertedValues[0]).toHaveProperty('lease_expires_at');
    expect(insertedValues[0]).toHaveProperty('expires_at');
  });

  it('falls back to reading the ledger when the insert does not return a row', async () => {
    const root = sessionRow(rootSessionId, null, {
      cloud_agent_session_id: cloudAgentSessionId,
    });
    const { db, ledgerSelectCount } = createPrepareDb({
      rows: [root],
      insertReturning: [],
      fallbackLedgerRows: [
        [
          {
            id: 'ledger_2',
            status: OPERATION_STATUS_RECONCILE_PENDING,
            canonical_result: {
              [SESSION_DELETE_CANONICAL_KEYS.kiloSessionId]: rootSessionId,
              [SESSION_DELETE_CANONICAL_KEYS.generation]: generation,
            },
          },
        ],
      ],
    });

    await expect(
      prepareManagedPersonalSessionDelete(db, {
        kiloUserId,
        sessionId: rootSessionId,
        cloudAgentSessionId,
        generation,
      })
    ).resolves.toEqual({ generation });
    expect(ledgerSelectCount()).toBe(2);
  });

  it('rejects a conflicting receipt with a mismatched generation', async () => {
    const root = sessionRow(rootSessionId, null, {
      cloud_agent_session_id: cloudAgentSessionId,
    });
    const { db } = createPrepareDb({
      rows: [root],
      insertReturning: [],
      fallbackLedgerRows: [
        [
          {
            id: 'ledger_2',
            status: OPERATION_STATUS_ADMITTED,
            canonical_result: {
              [SESSION_DELETE_CANONICAL_KEYS.kiloSessionId]: rootSessionId,
              [SESSION_DELETE_CANONICAL_KEYS.generation]: 'generation-existing',
            },
          },
        ],
      ],
    });

    await expect(
      prepareManagedPersonalSessionDelete(db, {
        kiloUserId,
        sessionId: rootSessionId,
        cloudAgentSessionId,
        generation,
      })
    ).rejects.toThrow('workspace_identity_conflict');
  });
});

describe('commitPersonalSessionErase workspace tab cleanup', () => {
  it('issues one tab update per distinct worktree and removes deleted session ids', async () => {
    const rows = [
      sessionRow(rootSessionId, worktreeOne, {
        parent_session_id: 'ses_external_parent',
        cloud_agent_session_id: cloudAgentSessionId,
      }),
      sessionRow('ses_00000000000000000000000002', worktreeOne, {
        parent_session_id: rootSessionId,
      }),
      sessionRow('ses_00000000000000000000000003', worktreeOne, {
        parent_session_id: rootSessionId,
      }),
      sessionRow('ses_00000000000000000000000004', worktreeTwo, {
        parent_session_id: rootSessionId,
      }),
      sessionRow('ses_00000000000000000000000005', worktreeTwo, {
        parent_session_id: rootSessionId,
      }),
      sessionRow('ses_00000000000000000000000006', null, {
        parent_session_id: rootSessionId,
      }),
    ];
    const { db, tabUpdates, deleteCalls } = createDb(rows);

    const outcome = await commitPersonalSessionErase(
      db,
      kiloUserId,
      rootSessionId,
      cloudAgentSessionId
    );

    expect(outcome).toMatchObject({ kind: 'deleted', ids: rows.map(row => row.session_id) });
    expect(tabUpdates()).toHaveLength(2);
    expect(deleteCalls.map(call => call.table)).toContain(shared_cloud_agent_sessions);

    const cleanedByWorktree = new Map<string, string[]>();
    for (const update of tabUpdates()) {
      expect(update.set).toHaveProperty('closed_session_ids');
      expect(update.set).toHaveProperty('tab_order');
      const params = compiledParams(update.where);
      const worktreeId = params.find(
        param => typeof param === 'string' && param.startsWith('worktree_')
      );
      const sessionIds = params.find(
        param => Array.isArray(param) && param.every(id => typeof id === 'string')
      );
      expect(typeof worktreeId).toBe('string');
      expect(sessionIds).toBeDefined();
      cleanedByWorktree.set(worktreeId as string, (sessionIds as string[]).sort());
    }

    expect(cleanedByWorktree).toEqual(
      new Map([
        [
          worktreeOne,
          [
            rootSessionId,
            'ses_00000000000000000000000002',
            'ses_00000000000000000000000003',
          ].sort(),
        ],
        [worktreeTwo, ['ses_00000000000000000000000004', 'ses_00000000000000000000000005'].sort()],
      ])
    );
  });

  it('does not issue a tab update when no deleted session belongs to a worktree', async () => {
    const rows = [
      sessionRow(rootSessionId, null, {
        parent_session_id: 'ses_external_parent',
        cloud_agent_session_id: cloudAgentSessionId,
      }),
      sessionRow('ses_00000000000000000000000002', null, {
        parent_session_id: rootSessionId,
      }),
    ];
    const { db, tabUpdates } = createDb(rows);

    await expect(
      commitPersonalSessionErase(db, kiloUserId, rootSessionId, cloudAgentSessionId)
    ).resolves.toMatchObject({ kind: 'deleted' });
    expect(tabUpdates()).toHaveLength(0);
  });
});
