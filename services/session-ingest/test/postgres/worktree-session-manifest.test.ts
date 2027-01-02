import { createDrizzleClient, type DrizzleClient } from '@kilocode/db/client';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  lockWorktreeManifests,
  removeDeletedSessionsFromManifests,
} from '../../src/services/worktree-session-manifest';

const entry = (index: number) => ({
  sessionId: `ses_${String(index).padStart(26, '0')}`,
  cloudAgentSessionId: `workspace_${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`,
  createdAt: `2026-01-${String(index).padStart(2, '0')}T00:00:00.000Z`,
});

function sqlState(error: unknown): unknown {
  let current: unknown = error;
  while (current && typeof current === 'object') {
    if ('code' in current) return current.code;
    current = 'cause' in current ? current.cause : undefined;
  }
  return undefined;
}

let admin: DrizzleClient;
let clientA: DrizzleClient;
let clientB: DrizzleClient;
let schema: string;

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a local test database');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)) {
    throw new Error('The worktree manifest tests require a local PostgreSQL database');
  }
  schema = `manifest_test_${crypto.randomUUID().replaceAll('-', '')}`;
  admin = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
  await admin.db.execute(sql`CREATE SCHEMA ${sql.identifier(schema)}`);
  await admin.db.execute(sql`
    CREATE TABLE ${sql.identifier(schema)}.cloud_agent_worktrees (
      worktree_id text PRIMARY KEY,
      session_manifest jsonb NOT NULL DEFAULT '[]'::jsonb,
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  const poolConfig = { max: 1, options: `-c search_path=${schema}` };
  clientA = createDrizzleClient({ connectionString, poolConfig, ssl: false });
  clientB = createDrizzleClient({ connectionString, poolConfig, ssl: false });
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  try {
    if (clientA) await clientA.pool.end();
    if (clientB) await clientB.pool.end();
    if (admin && schema) {
      await admin.db.execute(sql`DROP SCHEMA ${sql.identifier(schema)} CASCADE`);
    }
  } finally {
    if (admin) await admin.pool.end();
  }
});

beforeEach(async () => {
  await clientA.db.execute(sql`TRUNCATE TABLE ${sql.identifier(schema)}.cloud_agent_worktrees`);
});

async function seed(
  rows: { worktreeId: string; manifest: unknown; updatedAt?: string }[]
): Promise<void> {
  for (const row of rows) {
    await clientA.db.execute(sql`
      INSERT INTO ${sql.identifier(schema)}.cloud_agent_worktrees
        (worktree_id, session_manifest, updated_at)
      VALUES (
        ${row.worktreeId},
        ${JSON.stringify(row.manifest)}::jsonb,
        ${row.updatedAt ?? '2000-01-01T00:00:00.000Z'}::timestamptz
      )
    `);
  }
}

async function readWorktrees(): Promise<
  { worktree_id: string; session_manifest: unknown; unchanged: boolean }[]
> {
  const result = await clientA.db.execute<{
    worktree_id: string;
    session_manifest: unknown;
    unchanged: boolean;
  }>(sql`
    SELECT worktree_id, session_manifest,
      updated_at = '2000-01-01T00:00:00.000Z'::timestamptz AS unchanged
    FROM ${sql.identifier(schema)}.cloud_agent_worktrees
    ORDER BY worktree_id
  `);
  return result.rows;
}

describe('worktree manifest batch database operations', () => {
  it('removes sessions across workspaces, preserving invalid and unchanged rows', async () => {
    const a1 = entry(1);
    const a2 = entry(2);
    const b1 = entry(3);
    const b2 = entry(4);
    const b3 = entry(5);
    const c1 = entry(6);
    const invalidManifest = { broken: true };
    await seed([
      { worktreeId: 'worktree_a', manifest: [a1, a2] },
      { worktreeId: 'worktree_b', manifest: [b1, b2, b3] },
      { worktreeId: 'worktree_c', manifest: [c1] },
      { worktreeId: 'worktree_invalid', manifest: invalidManifest },
    ]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await clientA.db.transaction(async tx => {
      await lockWorktreeManifests(tx, [
        'worktree_b',
        'worktree_a',
        'worktree_missing',
        'worktree_a',
      ]);
      await removeDeletedSessionsFromManifests(tx, [
        { session_id: a2.sessionId, cloud_agent_worktree_id: 'worktree_a' },
        { session_id: a2.sessionId, cloud_agent_worktree_id: 'worktree_a' },
        { session_id: b2.sessionId, cloud_agent_worktree_id: 'worktree_b' },
        { session_id: b1.sessionId, cloud_agent_worktree_id: 'worktree_b' },
        { session_id: entry(9).sessionId, cloud_agent_worktree_id: 'worktree_c' },
        { session_id: entry(10).sessionId, cloud_agent_worktree_id: 'worktree_invalid' },
        { session_id: entry(11).sessionId, cloud_agent_worktree_id: 'worktree_missing' },
        { session_id: entry(12).sessionId, cloud_agent_worktree_id: null },
      ]);
    });

    const rows = await readWorktrees();
    expect(rows.map(row => [row.worktree_id, row.session_manifest])).toEqual([
      ['worktree_a', [a1]],
      ['worktree_b', [b3]],
      ['worktree_c', [c1]],
      ['worktree_invalid', invalidManifest],
    ]);
    expect(rows[0]?.unchanged).toBe(false);
    expect(rows[1]?.unchanged).toBe(false);
    expect(rows[2]?.unchanged).toBe(true);
    expect(rows[3]?.unchanged).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({
      event: 'worktree_session_manifest_invalid',
      worktreeId: 'worktree_invalid',
    });
  });

  it('rolls back a batched manifest update with the surrounding transaction', async () => {
    const first = entry(1);
    const second = entry(2);
    await seed([{ worktreeId: 'worktree_a', manifest: [first, second] }]);

    await expect(
      clientA.db.transaction(async tx => {
        await removeDeletedSessionsFromManifests(tx, [
          { session_id: second.sessionId, cloud_agent_worktree_id: 'worktree_a' },
        ]);
        throw new Error('rollback manifest update');
      })
    ).rejects.toThrow('rollback manifest update');

    expect((await readWorktrees())[0]?.session_manifest).toEqual([first, second]);
  });

  it('serializes batched locks and manifest reads across independent connections', async () => {
    const first = entry(1);
    const second = entry(2);
    await seed([
      { worktreeId: 'worktree_a', manifest: [first, second] },
      { worktreeId: 'worktree_b', manifest: [] },
    ]);

    await clientB.db.transaction(async txB => {
      await lockWorktreeManifests(txB, ['worktree_a']);
      const lockFailure = await clientA.db
        .transaction(async txA => {
          await txA.execute(sql`SET LOCAL lock_timeout = '100ms'`);
          await lockWorktreeManifests(txA, ['worktree_b', 'worktree_a']);
        })
        .then(
          () => null,
          (failure: unknown) => failure
        );
      expect(sqlState(lockFailure)).toBe('55P03');
      const readFailure = await clientA.db
        .transaction(async txA => {
          await txA.execute(sql`SET LOCAL lock_timeout = '100ms'`);
          await removeDeletedSessionsFromManifests(txA, [
            { session_id: second.sessionId, cloud_agent_worktree_id: 'worktree_a' },
          ]);
        })
        .then(
          () => null,
          (failure: unknown) => failure
        );
      expect(sqlState(readFailure)).toBe('55P03');
    });

    await clientA.db.transaction(async txA => {
      await txA.execute(sql`SET LOCAL lock_timeout = '100ms'`);
      await lockWorktreeManifests(txA, ['worktree_b', 'worktree_a']);
      await removeDeletedSessionsFromManifests(txA, [
        { session_id: second.sessionId, cloud_agent_worktree_id: 'worktree_a' },
      ]);
    });
    expect((await readWorktrees())[0]?.session_manifest).toEqual([first]);
  });
});
