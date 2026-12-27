import { expect, it, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/pg-proxy';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';

const { getPgDb } = vi.hoisted(() => ({ getPgDb: vi.fn() }));
vi.mock('../../db/pg.js', () => ({ getPgDb }));
import {
  checkOwnedHistoryLineage,
  readStoredHistoryLineage,
  readStoredHistoryLineageState,
} from './history-lineage.js';

/** A Drizzle-shaped reader that answers the lineage walk's row lookups in order. */
function lineageDb(rows: { parentID?: unknown }[]): DrizzleSqliteDODatabase {
  let index = 0;
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({
          get: () => rows[index++],
        }),
      }),
    }),
  };
  return db as unknown as DrizzleSqliteDODatabase;
}

it('resolves child history lineage in a single scoped recursive query', async () => {
  const statements: { sql: string; params: unknown[] }[] = [];
  getPgDb.mockReturnValue(
    drizzle(async (sql, params) => {
      statements.push({ sql, params });
      return { rows: [['ses_root', true, true]] };
    })
  );
  expect(
    await checkOwnedHistoryLineage({
      env: {} as Env,
      userId: 'oauth/history-user',
      organizationId: 'org_history',
      sessionId: 'workspace_history',
      rootKiloSessionId: 'ses_root',
      kiloSessionId: 'ses_child',
    })
  ).toEqual({ status: 'owned', parentID: 'ses_root' });
  expect(statements).toHaveLength(1);
  const [{ sql: query, params }] = statements;
  expect(query).toContain('WITH RECURSIVE lineage AS');
  expect(query.match(/"cloud_agent_session_scope_id" =/g)).toHaveLength(2);
  expect(query).toContain('parent."cloud_agent_session_scope_id" IS NULL');
  expect(query.match(/organization_id IS NOT DISTINCT FROM/g)).toHaveLength(2);
  expect(query).toContain('AND parent.kilo_user_id =');
  expect(query).toContain('WHERE lineage.scoped');
  expect(query).toContain('lineage.depth < 64');
  expect(query).toContain('NOT (parent.session_id = ANY(lineage.path))');
  expect(params).toEqual([
    'oauth/history-user',
    'org_history',
    'workspace_history',
    'ses_child',
    'workspace_history',
    'oauth/history-user',
    'org_history',
    'ses_root',
    'ses_root',
  ]);
});

it('reports a non-owned stored row as foreign, never unregistered', async () => {
  getPgDb.mockReturnValue(drizzle(async () => ({ rows: [['ses_other_root', true, false]] })));
  await expect(
    checkOwnedHistoryLineage({
      env: {} as Env,
      userId: 'oauth/history-user',
      organizationId: null,
      sessionId: 'workspace_history',
      rootKiloSessionId: 'ses_root',
      kiloSessionId: 'ses_child',
    })
  ).resolves.toEqual({ status: 'foreign' });
});

it('reports an owned flag without a usable parent as foreign', async () => {
  getPgDb.mockReturnValue(drizzle(async () => ({ rows: [[null, true, true]] })));
  await expect(
    checkOwnedHistoryLineage({
      env: {} as Env,
      userId: 'oauth/history-user',
      organizationId: null,
      sessionId: 'workspace_history',
      rootKiloSessionId: 'ses_root',
      kiloSessionId: 'ses_child',
    })
  ).resolves.toEqual({ status: 'foreign' });
});

it('reports an absent row as unregistered', async () => {
  getPgDb.mockReturnValue(drizzle(async () => ({ rows: [[null, false, false]] })));
  await expect(
    checkOwnedHistoryLineage({
      env: {} as Env,
      userId: 'oauth/history-user',
      organizationId: null,
      sessionId: 'workspace_history',
      rootKiloSessionId: 'ses_root',
      kiloSessionId: 'ses_child',
    })
  ).resolves.toEqual({ status: 'unregistered' });
});

it('treats a stored row without a parent link as missing so a live creation can fill it', () => {
  const state = readStoredHistoryLineageState(
    lineageDb([{ parentID: null }]),
    'ses_root',
    'ses_child'
  );
  expect(state).toEqual({ state: 'missing', kiloSessionId: 'ses_child' });
  expect(
    readStoredHistoryLineage(lineageDb([{ parentID: null }]), 'ses_root', 'ses_child')
  ).toBeUndefined();
});

it('keeps a chain ending at a parentless ancestor waitable', () => {
  const state = readStoredHistoryLineageState(
    lineageDb([{ parentID: 'ses_parent' }, { parentID: null }]),
    'ses_root',
    'ses_child'
  );
  expect(state).toEqual({ state: 'missing', kiloSessionId: 'ses_parent' });
});

it('treats a stored lineage cycle as settled', () => {
  const state = readStoredHistoryLineageState(
    lineageDb([{ parentID: 'ses_sibling' }, { parentID: 'ses_child' }]),
    'ses_root',
    'ses_child'
  );
  expect(state).toEqual({ state: 'settled' });
  expect(
    readStoredHistoryLineage(
      lineageDb([{ parentID: 'ses_sibling' }, { parentID: 'ses_child' }]),
      'ses_root',
      'ses_child'
    )
  ).toBeNull();
});
