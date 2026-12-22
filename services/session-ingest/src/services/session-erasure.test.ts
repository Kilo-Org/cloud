import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: vi.fn(),
}));

vi.mock('./session-local-state', () => ({
  clearSessionLocalState: vi.fn(),
}));

import { getWorkerDb } from '@kilocode/db/client';
import { clearSessionLocalState } from './session-local-state';
import { drainSessionErases } from './session-erasure';
import type { Env } from '../env';

const env = { HYPERDRIVE: { connectionString: 'postgres://test' } } as unknown as Env;

type PendingRow = {
  kiloUserId: string;
  sessionId: string;
  nextUserId: string | null;
  hasMoreUsers: boolean;
};

function pendingRows(count: number): PendingRow[] {
  return Array.from({ length: count }, (_, index) => ({
    kiloUserId: `usr_${index % 3}`,
    sessionId: `ses_${index}`,
    nextUserId: 'usr_2',
    hasMoreUsers: false,
  }));
}

function mockDb(execute: (statement: SQL) => Promise<{ rows: PendingRow[] }>) {
  const update = { set: vi.fn(() => update), where: vi.fn(async () => undefined) };
  const db = {
    execute: vi.fn(execute),
    update: vi.fn(() => update),
  } as unknown as ReturnType<typeof getWorkerDb>;
  vi.mocked(getWorkerDb).mockReturnValue(db);
  return { execute: vi.mocked(db.execute), update };
}

describe('drainSessionErases scheduled sweep', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(clearSessionLocalState).mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('loops across batches in fair per-user round-robin order', async () => {
    const rows = pendingRows(10);
    const statements: SQL[] = [];
    let call = 0;
    const { execute, update } = mockDb(async statement => {
      statements.push(statement);
      call += 1;
      if (call === 1) return { rows: rows.slice(0, 9) };
      if (call === 2) return { rows: [] };
      return { rows: rows.slice(8) };
    });

    await expect(drainSessionErases(env, 'scheduled_sweep', Date.now() + 20_000)).resolves.toBe(
      true
    );

    expect(execute).toHaveBeenCalledTimes(3);
    expect(update.where).toHaveBeenCalledTimes(10);

    const query = new PgDialect().sqlToQuery(statements[0]!).sql.replace(/\s+/g, ' ').trim();
    expect(query).not.toContain('WITH RECURSIVE');
    expect(query).toContain('WITH due_users AS');
    expect(query).toContain('SELECT DISTINCT ON (r.kilo_user_id) r.kilo_user_id');
    expect(query).toContain('r.kilo_user_id >');
    expect(query).toContain(
      'FROM selected_users AS u CROSS JOIN batch_state AS b CROSS JOIN LATERAL'
    );
    expect(query).toContain(
      'ROW_NUMBER() OVER ( PARTITION BY c.kilo_user_id ORDER BY c.erase_after ASC, c.session_id ASC ) AS user_rank'
    );
    expect(query).toContain(
      'ORDER BY ranked.user_rank ASC, ranked.erase_after ASC, ranked.session_id ASC'
    );
    expect(query).toContain('FOR KEY SHARE OF r');
  });

  it('stops starting another batch once the deadline is reached', async () => {
    const rows = pendingRows(9);
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const deadlineAt = 1_500;
    const { execute, update } = mockDb(async () => {
      now.mockReturnValue(2_000);
      return { rows };
    });

    await expect(drainSessionErases(env, 'scheduled_sweep', deadlineAt)).resolves.toBe(false);

    expect(execute).toHaveBeenCalledTimes(1);
    expect(update.where).toHaveBeenCalledTimes(8);
  });

  it('stops when a batch only contains rows already attempted in the sweep', async () => {
    const rows = pendingRows(9);
    const { execute, update } = mockDb(async () => ({ rows }));

    await expect(drainSessionErases(env, 'scheduled_sweep', Date.now() + 20_000)).resolves.toBe(
      false
    );

    expect(execute).toHaveBeenCalledTimes(2);
    expect(update.where).toHaveBeenCalledTimes(8);
  });
});
