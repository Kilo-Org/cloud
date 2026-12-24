import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { describe, expect, it, onTestFinished } from 'vitest';
import migrations from './drizzle/migrations.js';
import { CLOUD_WAKEUP_HISTORY_LIMIT, createCloudWakeups } from './wakeups.js';

const now = 60_000;
const schedule = {
  action: 'schedule',
  callId: 'one',
  delay: '20s',
  prompt: 'Read the local report.',
} as const;

async function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const statements: { sql: string; params: SQLInputValue[] }[] = [];
  const storage = {
    sql: {
      exec(query: string, ...params: SQLInputValue[]) {
        statements.push({ sql: query, params });
        const statement = sqlite.prepare(query);
        const columns = statement.columns();
        const rows = statement.all(...params);
        return {
          toArray: () => rows,
          raw: () => ({ toArray: () => rows.map(row => columns.map(column => row[column.name])) }),
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
      },
    },
    transactionSync<T>(action: () => T): T {
      sqlite.exec('BEGIN');
      try {
        const result = action();
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as DurableObjectStorage;
  const db = drizzle(storage);
  await migrate(db, migrations);
  statements.length = 0;
  return { db, sqlite, statements, wakeups: createCloudWakeups(db) };
}

function pendingLookupPlan(
  sqlite: DatabaseSync,
  statements: { sql: string; params: SQLInputValue[] }[]
) {
  const lookup = statements.findLast(
    statement =>
      /^\s*select\b/i.test(statement.sql) &&
      /\bfrom\s+"?cloud_wakeups"?\b/i.test(statement.sql) &&
      /\bwhere\b.*"state"\s*=/i.test(statement.sql)
  );
  expect(lookup).toBeDefined();
  // Longer-lived SQLite engines only match the partial index to a literal predicate.
  expect(lookup!.params).toEqual([]);
  expect(lookup!.sql).toMatch(/"state"\s*=\s*'pending'/i);
  return sqlite
    .prepare(`EXPLAIN QUERY PLAN ${lookup!.sql}`)
    .all(...lookup!.params)
    .map(row => String(row.detail));
}

function expectPartialIndex(plan: string[]) {
  expect(plan.some(detail => detail.includes('cloud_wakeups_one_pending'))).toBe(true);
  expect(plan.some(detail => /^SCAN cloud_wakeups\b/.test(detail))).toBe(false);
}

describe('cloud wakeup history', () => {
  it('keeps a bounded number of rows across schedule and cancel cycles', async () => {
    const { sqlite, wakeups } = await fixture();
    const cycles = CLOUD_WAKEUP_HISTORY_LIMIT + 10;
    for (let index = 0; index < cycles; index += 1) {
      const scheduled = wakeups.schedule(
        { ...schedule, callId: `call-${index}` },
        now,
        now + 600_000,
        'snapshot'
      );
      if (!scheduled.ok) throw new Error(scheduled.error);
      if (index < cycles - 1) wakeups.cancel(scheduled.wakeup.id);
      expect(wakeups.latest()?.id).toBe(scheduled.wakeup.id);
    }
    expect(sqlite.prepare('SELECT count(*) AS rows FROM cloud_wakeups').get()).toEqual({
      rows: CLOUD_WAKEUP_HISTORY_LIMIT,
    });
    // The pending wakeup survives, and a replayed recent call still answers its own row.
    expect(wakeups.nextAt()).toBe(now + 20_000);
    expect(
      wakeups.schedule(
        { ...schedule, callId: `call-${cycles - 2}` },
        now,
        now + 600_000,
        'snapshot'
      )
    ).toMatchObject({ ok: true, wakeup: { state: 'cancelled' } });
  });
});

describe('cloud wakeup pending lookup', () => {
  it('uses the one-pending partial index when no wakeup exists', async () => {
    const { sqlite, statements, wakeups } = await fixture();
    expect(wakeups.nextAt()).toBeNull();
    expectPartialIndex(pendingLookupPlan(sqlite, statements));
  });

  it('uses the one-pending partial index alongside settled history', async () => {
    const { sqlite, statements, wakeups } = await fixture();

    const first = wakeups.schedule(schedule, now, now + 600_000, 'snapshot');
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(wakeups.cancel(first.wakeup.id)).toMatchObject({ ok: true });
    const expired = wakeups.schedule(
      { ...schedule, callId: 'expired' },
      now,
      now + 600_000,
      'snapshot'
    );
    expect(expired.ok).toBe(true);
    if (!expired.ok) return;
    expect(wakeups.cancel(expired.wakeup.id)).toMatchObject({ ok: true });
    const pending = wakeups.schedule(
      { ...schedule, callId: 'pending', delay: '30s' },
      now,
      now + 600_000,
      'snapshot'
    );
    expect(pending.ok).toBe(true);
    if (!pending.ok) return;

    statements.length = 0;
    expect(wakeups.nextAt()).toBe(now + 30_000);
    expectPartialIndex(pendingLookupPlan(sqlite, statements));

    statements.length = 0;
    expect(wakeups.pendingMessageId()).toEqual(expect.any(String));
    expectPartialIndex(pendingLookupPlan(sqlite, statements));

    statements.length = 0;
    expect(
      wakeups.schedule({ ...schedule, callId: 'second' }, now, now + 600_000, 'snapshot')
    ).toMatchObject({ ok: false });
    expectPartialIndex(pendingLookupPlan(sqlite, statements));

    statements.length = 0;
    await expect(
      wakeups.fire({
        now,
        expiresAt: now + 600_000,
        isAdmitted: () => false,
        admit: async () => true,
      })
    ).resolves.toBeNull();
    expectPartialIndex(pendingLookupPlan(sqlite, statements));
  });
});
