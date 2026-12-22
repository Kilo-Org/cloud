import type * as DbClient from '@kilocode/db/client';
import { isNotNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {},
  WorkerEntrypoint: class WorkerEntrypoint {
    env: unknown;
    ctx: unknown;

    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

vi.mock('@kilocode/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClient>();
  return { ...actual, getWorkerDb: vi.fn() };
});

vi.mock('../../src/services/session-local-state', () => ({
  clearSessionLocalState: vi.fn(async () => undefined),
}));

import { createDrizzleClient, getWorkerDb, type DrizzleClient } from '@kilocode/db/client';
import { cli_session_retirements } from '@kilocode/db/schema';
import { drainSessionErases } from '../../src/services/session-erasure';
import { clearSessionLocalState } from '../../src/services/session-local-state';
import type { Env } from '../../src/env';

let client: DrizzleClient;
let testSchema: string;
let env: Env;

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a test database');
  const schema = `erase_batch_${crypto.randomUUID().replaceAll('-', '')}`;
  await (async () => {
    const admin = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
    try {
      await admin.db.execute(sql`CREATE SCHEMA ${sql.identifier(schema)}`);
    } finally {
      await admin.pool.end();
    }
  })();
  client = createDrizzleClient({
    connectionString,
    poolConfig: { max: 1, options: `-c search_path=${schema}` },
    ssl: false,
  });
  testSchema = schema;
  vi.mocked(getWorkerDb).mockReturnValue(client.db);
  env = { HYPERDRIVE: { connectionString } } as unknown as Env;
  await client.db.execute(sql`
    CREATE TABLE cli_session_retirements (
      kilo_user_id text NOT NULL,
      session_id text NOT NULL,
      retired_at timestamptz NOT NULL DEFAULT now(),
      erase_root_session_id text NOT NULL,
      erase_after timestamptz,
      PRIMARY KEY (kilo_user_id, session_id)
    );
    CREATE INDEX cli_session_retirements_pending_tree
      ON cli_session_retirements (kilo_user_id, erase_root_session_id, session_id)
      WHERE erase_after IS NOT NULL;
    CREATE INDEX cli_session_retirements_pending_due
      ON cli_session_retirements (erase_after, kilo_user_id, session_id)
      WHERE erase_after IS NOT NULL;
    CREATE INDEX cli_session_retirements_pending_user_due
      ON cli_session_retirements (kilo_user_id, erase_after, session_id)
      WHERE erase_after IS NOT NULL;
  `);
});

afterAll(async () => {
  if (!client) return;
  try {
    if (testSchema) {
      await client.db.execute(sql`DROP SCHEMA ${sql.identifier(testSchema)} CASCADE`);
    }
  } finally {
    await client.pool.end();
  }
});

beforeEach(async () => {
  vi.mocked(clearSessionLocalState).mockClear();
  await client.db.execute(sql`TRUNCATE cli_session_retirements`);
});

async function seedRetirement(
  kiloUserId: string,
  sessionId: string,
  eraseAfter: string | null
): Promise<void> {
  await client.db.execute(sql`
    INSERT INTO cli_session_retirements
      (kilo_user_id, session_id, erase_root_session_id, erase_after)
    VALUES (${kiloUserId}, ${sessionId}, ${sessionId}, ${eraseAfter})
  `);
}

function clearedSessions(): string[] {
  return vi.mocked(clearSessionLocalState).mock.calls.map(call => call[2]);
}

async function pendingSessionIds(): Promise<string[]> {
  const rows = await client.db
    .select({ sessionId: cli_session_retirements.session_id })
    .from(cli_session_retirements)
    .where(isNotNull(cli_session_retirements.erase_after));
  return rows.map(row => row.sessionId);
}

describe('scheduled session erase batch', () => {
  it('runs the batch query against PostgreSQL and clears rows in per-user round-robin order', async () => {
    const base = Date.now() - 3_600_000;
    const future = new Date(Date.now() + 3_600_000).toISOString();
    await seedRetirement('user-a', 'a-later', new Date(base + 20_000).toISOString());
    await seedRetirement('user-a', 'a-oldest', new Date(base).toISOString());
    await seedRetirement('user-a', 'a-newest', new Date(base + 40_000).toISOString());
    await seedRetirement('user-b', 'b-oldest', new Date(base + 10_000).toISOString());
    await seedRetirement('user-c', 'c-future', future);
    await seedRetirement('user-d', 'd-cleared', null);

    await expect(drainSessionErases(env, 'scheduled_sweep', Date.now() + 20_000)).resolves.toBe(
      true
    );

    expect(clearedSessions()).toEqual(['a-oldest', 'b-oldest', 'a-later', 'a-newest']);
    expect(await pendingSessionIds()).toEqual(['c-future']);
  });

  it('rotates across users when one user has more due rows than a batch', async () => {
    const base = Date.now() - 3_600_000;
    const backlog = Array.from({ length: 12 }, (_, index) => ({
      sessionId: `a-${String(index).padStart(2, '0')}`,
      eraseAfter: new Date(base + index * 10_000).toISOString(),
    }));
    for (const row of backlog) {
      await seedRetirement('user-a', row.sessionId, row.eraseAfter);
    }
    await seedRetirement('user-b', 'b-oldest', new Date(base + 5_000).toISOString());

    await expect(drainSessionErases(env, 'scheduled_sweep', Date.now() + 20_000)).resolves.toBe(
      true
    );

    expect(clearedSessions().slice(0, 8)).toEqual([
      'a-00',
      'b-oldest',
      'a-01',
      'a-02',
      'a-03',
      'a-04',
      'a-05',
      'a-06',
    ]);
    expect(clearedSessions()).toHaveLength(13);
    expect(await pendingSessionIds()).toEqual([]);
  });

  it('rotates past a full user window while earlier users keep a due backlog', async () => {
    const base = Math.floor(Date.now() / 1000) * 1000;
    const deadlineAt = base + 5_000;
    let current = base;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => current);
    let clearedCount = 0;
    const clearMock = vi.mocked(clearSessionLocalState);
    clearMock.mockImplementation(async () => {
      clearedCount += 1;
      if (clearedCount === 12) current = base + 10_000;
    });
    try {
      const users = Array.from(
        { length: 12 },
        (_, index) => `user-${String(index).padStart(2, '0')}`
      );
      const rowOffsets = [0, 100_000, 200_000];
      const rowLabels = ['first', 'second', 'third'];
      for (const [index, user] of users.entries()) {
        for (const [row, label] of rowLabels.entries()) {
          await seedRetirement(
            user,
            `${user}-${label}`,
            new Date(base - 3_600_000 + rowOffsets[row]! + index * 1_000).toISOString()
          );
        }
      }

      await expect(drainSessionErases(env, 'scheduled_sweep', deadlineAt)).resolves.toBe(false);

      const cleared = clearedSessions();
      expect(cleared).toHaveLength(16);
      for (const user of users) {
        expect(cleared).toContain(`${user}-first`);
      }
      for (const user of users.slice(8)) {
        expect(cleared).toContain(`${user}-second`);
      }
      const remaining = await pendingSessionIds();
      expect(remaining).toHaveLength(20);
      expect(remaining).toContain('user-00-second');
      expect(remaining).toContain('user-00-third');
    } finally {
      nowSpy.mockRestore();
      clearMock.mockImplementation(async () => undefined);
    }
  });

  it('clears every due user across multiple bounded batches', async () => {
    const base = Date.now() - 3_600_000;
    const users = Array.from(
      { length: 20 },
      (_, index) => `user-${String(index).padStart(2, '0')}`
    );
    for (const [index, user] of users.entries()) {
      await seedRetirement(user, `session-${index}`, new Date(base + index * 1_000).toISOString());
    }

    await expect(drainSessionErases(env, 'scheduled_sweep', Date.now() + 20_000)).resolves.toBe(
      true
    );

    expect(clearedSessions()).toHaveLength(20);
    expect(new Set(clearedSessions())).toEqual(
      new Set(Array.from({ length: 20 }, (_, index) => `session-${index}`))
    );
    expect(await pendingSessionIds()).toEqual([]);
  });
});
