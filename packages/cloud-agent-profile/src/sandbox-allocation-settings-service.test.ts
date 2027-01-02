import { describe, expect, test } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  MAX_OWNER_REPO_SANDBOX_ALLOCATIONS,
  getRepoSandboxAllocation,
  setRepoSandboxAllocation,
} from './sandbox-allocation-settings-service';
import type { ProfileDatabase, ProfileOwner, ProfileTransaction } from './types';

type StoredRow = {
  id: string;
  ownedByUserId: string | null;
  ownedByOrganizationId: string | null;
  repositoryFullName: string | null;
  repositoryPlatform: string | null;
  allocation: string;
};

type SelectQuery = {
  selection: Record<string, unknown>;
  condition?: unknown;
};

const OWNER: ProfileOwner = { type: 'user', id: 'user_test' };
const DIALECT = new PgDialect();

function equalitiesOf(condition: unknown): Array<{ column: string; value: unknown }> {
  const equalities: Array<{ column: string; value: unknown }> = [];

  const visit = (node: unknown): void => {
    if (typeof node !== 'object' || node === null || !('queryChunks' in node)) return;
    const chunks: unknown = node.queryChunks;
    if (!Array.isArray(chunks)) return;

    let column: string | null = null;
    let value: unknown;
    let hasValue = false;

    for (const chunk of chunks as readonly unknown[]) {
      if (
        typeof chunk === 'object' &&
        chunk !== null &&
        'name' in chunk &&
        typeof chunk.name === 'string' &&
        'table' in chunk
      ) {
        column = chunk.name;
      } else if (
        typeof chunk === 'object' &&
        chunk !== null &&
        'value' in chunk &&
        'encoder' in chunk
      ) {
        value = chunk.value;
        hasValue = true;
      }
      visit(chunk);
    }

    if (column !== null && hasValue) equalities.push({ column, value });
  };

  visit(condition);
  return equalities;
}

function renderCondition(condition: unknown): string {
  if (condition === undefined) return '';
  return DIALECT.sqlToQuery(condition as SQL).sql.toLowerCase();
}

function readField(row: StoredRow, column: string): unknown {
  switch (column) {
    case 'id':
      return row.id;
    case 'owned_by_user_id':
      return row.ownedByUserId;
    case 'owned_by_organization_id':
      return row.ownedByOrganizationId;
    case 'repository_full_name':
      return row.repositoryFullName;
    case 'repository_platform':
      return row.repositoryPlatform;
    case 'allocation':
      return row.allocation;
    default:
      throw new Error(`unexpected column ${column}`);
  }
}

function createAllocationTestDb(initialRows: readonly StoredRow[]) {
  const rows = initialRows.map(row => ({ ...row }));
  let nextId = 0;
  let tail: Promise<unknown> = Promise.resolve();
  const selectQueries: SelectQuery[] = [];
  const executeCalls: Array<{ sql: string; params: unknown[]; inTransaction: boolean }> = [];
  const state = {
    inserts: 0,
    updates: 0,
    advisoryLocks: 0,
    inTransaction: false,
    rows,
    selectQueries,
    executeCalls,
  };

  const resolveSelect = (query: SelectQuery) => {
    const equalities = equalitiesOf(query.condition);
    const rendered = renderCondition(query.condition);
    const requireNullRepo = rendered.includes('repository_full_name" is null');
    const requireNonNullRepo = rendered.includes('repository_full_name" is not null');
    const matched = rows.filter(
      row =>
        equalities.every(equality => readField(row, equality.column) === equality.value) &&
        (!requireNullRepo || row.repositoryFullName === null) &&
        (!requireNonNullRepo || row.repositoryFullName !== null)
    );
    if ('n' in query.selection) return [{ n: matched.length }];
    return matched.map(row => {
      const selected: Record<string, unknown> = {};
      for (const key of Object.keys(query.selection)) {
        switch (key) {
          case 'id':
            selected[key] = row.id;
            break;
          case 'repositoryFullName':
            selected[key] = row.repositoryFullName;
            break;
          case 'repositoryPlatform':
            selected[key] = row.repositoryPlatform;
            break;
          case 'allocation':
            selected[key] = row.allocation;
            break;
        }
      }
      return selected;
    });
  };

  const select = (selection: Record<string, unknown>) => ({
    from: () => ({
      where: (condition?: unknown) => {
        const query = { selection, condition };
        const chain = {
          limit: () => {
            selectQueries.push(query);
            return Promise.resolve(resolveSelect(query));
          },
          then: (
            onFulfilled?: (value: unknown) => unknown,
            onRejected?: (error: unknown) => unknown
          ) => {
            selectQueries.push(query);
            return Promise.resolve(resolveSelect(query)).then(onFulfilled, onRejected);
          },
        };
        return chain;
      },
    }),
  });

  const insert = () => ({
    values: (values: Record<string, unknown>) => ({
      onConflictDoUpdate: (config: { set?: { allocation?: string } }) => {
        const existing = rows.find(
          row =>
            row.ownedByUserId === (values.owned_by_user_id ?? null) &&
            row.ownedByOrganizationId === (values.owned_by_organization_id ?? null) &&
            row.repositoryFullName === (values.repository_full_name ?? null) &&
            row.repositoryPlatform === (values.repository_platform ?? null)
        );
        if (existing) {
          if (config.set?.allocation !== undefined) existing.allocation = config.set.allocation;
          state.updates += 1;
        } else {
          nextId += 1;
          rows.push({
            id: `allocation-${nextId}`,
            ownedByUserId: (values.owned_by_user_id as string | null | undefined) ?? null,
            ownedByOrganizationId:
              (values.owned_by_organization_id as string | null | undefined) ?? null,
            repositoryFullName: (values.repository_full_name as string | null | undefined) ?? null,
            repositoryPlatform: (values.repository_platform as string | null | undefined) ?? null,
            allocation: values.allocation as string,
          });
          state.inserts += 1;
        }
        return Promise.resolve();
      },
    }),
  });

  const execute = (query: unknown) => {
    const rendered = DIALECT.sqlToQuery(query as SQL);
    state.advisoryLocks += 1;
    executeCalls.push({
      sql: rendered.sql.toLowerCase(),
      params: rendered.params,
      inTransaction: state.inTransaction,
    });
    return Promise.resolve([]);
  };

  const channel = { select, insert, execute };
  const db = {
    $client: {},
    ...channel,
    transaction: <T>(work: (tx: ProfileTransaction) => Promise<T>): Promise<T> => {
      const run = tail.then(async () => {
        state.inTransaction = true;
        try {
          return await work(channel as unknown as ProfileTransaction);
        } finally {
          state.inTransaction = false;
        }
      });
      tail = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    },
  };

  return { db: db as unknown as ProfileDatabase, state };
}

function repoRows(owner: ProfileOwner, count: number): StoredRow[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `repo-${index}`,
    ownedByUserId: owner.type === 'user' ? owner.id : null,
    ownedByOrganizationId: owner.type === 'organization' ? owner.id : null,
    repositoryFullName: `acme/repo-${index}`,
    repositoryPlatform: 'github',
    allocation: 'cloudflare-shared',
  }));
}

function contextRow(owner: ProfileOwner): StoredRow {
  return {
    id: 'context',
    ownedByUserId: owner.type === 'user' ? owner.id : null,
    ownedByOrganizationId: owner.type === 'organization' ? owner.id : null,
    repositoryFullName: null,
    repositoryPlatform: null,
    allocation: 'cloudflare-single',
  };
}

describe('sandbox allocation settings service', () => {
  test('caps new repository overrides at the owner limit and excludes the context default', async () => {
    const initial = repoRows(OWNER, MAX_OWNER_REPO_SANDBOX_ALLOCATIONS - 1);
    const { db, state } = createAllocationTestDb([contextRow(OWNER), ...initial]);

    await setRepoSandboxAllocation(db, OWNER, 'acme/extra', 'github', 'cloudflare-shared');
    expect(state.inserts).toBe(1);

    await expect(
      setRepoSandboxAllocation(db, OWNER, 'acme/overflow', 'github', 'cloudflare-shared')
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: expect.stringContaining(String(MAX_OWNER_REPO_SANDBOX_ALLOCATIONS)),
    });
    expect(state.inserts).toBe(1);
    expect(state.rows).toHaveLength(MAX_OWNER_REPO_SANDBOX_ALLOCATIONS + 1);
  });

  test('updates an existing repository override in place when the owner is at the cap', async () => {
    const initial = repoRows(OWNER, MAX_OWNER_REPO_SANDBOX_ALLOCATIONS);
    const { db, state } = createAllocationTestDb([contextRow(OWNER), ...initial]);

    await setRepoSandboxAllocation(db, OWNER, 'ACME/Repo-0', 'github', 'cloudflare-single');

    expect(state.inserts).toBe(0);
    expect(state.updates).toBe(1);
    expect(state.rows).toHaveLength(MAX_OWNER_REPO_SANDBOX_ALLOCATIONS + 1);
    expect(state.rows.find(row => row.repositoryFullName === 'acme/repo-0')?.allocation).toBe(
      'cloudflare-single'
    );
  });

  test('serializes repository override writes with a transaction-scoped owner advisory lock', async () => {
    const { db, state } = createAllocationTestDb([]);

    await setRepoSandboxAllocation(db, OWNER, 'acme/web', 'github', 'cloudflare-shared');

    expect(state.advisoryLocks).toBe(1);
    expect(state.executeCalls[0].inTransaction).toBe(true);
    expect(state.executeCalls[0].sql).toContain('pg_advisory_xact_lock');
    expect(state.executeCalls[0].params).toContain(
      `cloud-agent-sandbox-allocation:user:${OWNER.id}`
    );
  });

  test('uses one owner lock key for organization IDs regardless of letter case', async () => {
    const upper = createAllocationTestDb([]);
    const lower = createAllocationTestDb([]);
    const organizationId = '123e4567-e89b-12d3-a456-426614174000';

    await setRepoSandboxAllocation(
      upper.db,
      { type: 'organization', id: organizationId.toUpperCase() },
      'acme/web',
      'github',
      'cloudflare-shared'
    );
    await setRepoSandboxAllocation(
      lower.db,
      { type: 'organization', id: organizationId },
      'acme/web',
      'github',
      'cloudflare-shared'
    );

    expect(upper.state.executeCalls[0].params).toContain(
      `cloud-agent-sandbox-allocation:organization:${organizationId}`
    );
    expect(lower.state.executeCalls[0].params).toEqual(upper.state.executeCalls[0].params);
  });

  test('getRepoSandboxAllocation reads only the matching repository row', async () => {
    const { db, state } = createAllocationTestDb([contextRow(OWNER), ...repoRows(OWNER, 2)]);

    await expect(getRepoSandboxAllocation(db, OWNER, 'ACME/Repo-1', 'github')).resolves.toBe(
      'cloudflare-shared'
    );
    expect(state.selectQueries).toHaveLength(1);
    const rendered = renderCondition(state.selectQueries[0].condition);
    expect(rendered).toContain('repository_full_name');
    expect(rendered).toContain('repository_platform');
    expect(rendered).toContain('"owned_by_user_id" =');
    expect(rendered).toContain('"owned_by_organization_id" is null');
    expect(DIALECT.sqlToQuery(state.selectQueries[0].condition as SQL).params).toEqual(
      expect.arrayContaining(['user_test', 'acme/repo-1', 'github'])
    );

    await expect(getRepoSandboxAllocation(db, OWNER, 'acme/missing', 'github')).resolves.toBeNull();
  });

  test('scopes repository allocation counts to the exclusive owner predicate', async () => {
    const organization: ProfileOwner = { type: 'organization', id: 'org_test' };
    const { db, state } = createAllocationTestDb([contextRow(organization)]);

    await setRepoSandboxAllocation(db, organization, 'acme/web', 'github', 'cloudflare-shared');

    expect(state.selectQueries).toHaveLength(2);
    for (const query of state.selectQueries) {
      const rendered = renderCondition(query.condition);
      expect(rendered).toContain('"owned_by_organization_id" =');
      expect(rendered).toContain('"owned_by_user_id" is null');
    }
  });
});
