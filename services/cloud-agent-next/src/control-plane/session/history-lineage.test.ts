import { expect, it, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/pg-proxy';

const { getPgDb } = vi.hoisted(() => ({ getPgDb: vi.fn() }));
vi.mock('../../db/pg.js', () => ({ getPgDb }));
import { readOwnedHistoryLineage } from './history-lineage.js';

it('resolves child history lineage in a single scoped recursive query', async () => {
  const statements: { sql: string; params: unknown[] }[] = [];
  getPgDb.mockReturnValue(
    drizzle(async (sql, params) => {
      statements.push({ sql, params });
      return { rows: [['ses_root']] };
    })
  );
  expect(
    await readOwnedHistoryLineage({
      env: {} as Env,
      userId: 'oauth/history-user',
      sessionId: 'workspace_history',
      rootKiloSessionId: 'ses_root',
      kiloSessionId: 'ses_child',
    })
  ).toEqual({ parentID: 'ses_root' });
  expect(statements).toHaveLength(1);
  const [{ sql: query, params }] = statements;
  expect(query).toContain('WITH RECURSIVE lineage AS');
  expect(query.match(/"cloud_agent_session_scope_id" =/g)).toHaveLength(2);
  expect(query).not.toContain('"cloud_agent_session_id" =');
  expect(query).toContain('lineage.depth < 64');
  expect(query).toContain('NOT (parent.session_id = ANY(lineage.path))');
  expect(params).toEqual([
    'ses_child',
    'oauth/history-user',
    'workspace_history',
    'oauth/history-user',
    'workspace_history',
    'ses_root',
    'ses_root',
  ]);
});

it('short-circuits without querying when the session is already the root', async () => {
  const client = vi.fn(async () => ({ rows: [] }));
  getPgDb.mockReturnValue(drizzle(client));
  expect(
    await readOwnedHistoryLineage({
      env: {} as Env,
      userId: 'oauth/history-user',
      sessionId: 'workspace_history',
      rootKiloSessionId: 'ses_root',
      kiloSessionId: 'ses_root',
    })
  ).toBeNull();
  expect(client).not.toHaveBeenCalled();
});

it('returns null when no owned lineage reaches the root', async () => {
  getPgDb.mockReturnValue(drizzle(async () => ({ rows: [] })));
  expect(
    await readOwnedHistoryLineage({
      env: {} as Env,
      userId: 'oauth/history-user',
      sessionId: 'workspace_history',
      rootKiloSessionId: 'ses_root',
      kiloSessionId: 'ses_child',
    })
  ).toBeNull();
});
