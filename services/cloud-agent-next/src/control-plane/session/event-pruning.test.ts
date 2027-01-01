import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { describe, expect, it, onTestFinished } from 'vitest';
import migrations from './drizzle/migrations.js';
import { EVENT_PRUNABLE_COUNT_KEY, eventPruneDue } from './event-pruning.js';
import { createSessionEventQueries } from './event-queries.js';

const base = {
  executionId: '',
  sessionId: 'retention-session',
  streamEventType: 'kilocode',
  timestamp: 1,
};

async function fixture(options: { withKv?: boolean } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const statements: { sql: string; params: SQLInputValue[] }[] = [];
  const kvStore = new Map<string, unknown>();
  const storage = {
    ...(options.withKv
      ? {
          kv: {
            get: (key: string) => kvStore.get(key),
            put: (key: string, value: unknown) => {
              kvStore.set(key, value);
            },
          },
        }
      : {}),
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
  const queries = createSessionEventQueries(db, storage);
  statements.length = 0;
  return { queries, sqlite, statements, kvStore };
}

function queryPlan(sqlite: DatabaseSync, statement: { sql: string; params: SQLInputValue[] }) {
  return sqlite
    .prepare(`EXPLAIN QUERY PLAN ${statement.sql}`)
    .all(...statement.params)
    .map(row => String((row as { detail: unknown }).detail));
}

describe('eventPruneDue', () => {
  it('is due only while a deadline exists and has passed', () => {
    expect(eventPruneDue(undefined, 1_000)).toBe(false);
    expect(eventPruneDue(null, 1_000)).toBe(false);
    expect(eventPruneDue(1_001, 1_000)).toBe(false);
    expect(eventPruneDue(1_000, 1_000)).toBe(true);
    expect(eventPruneDue(999, 1_000)).toBe(true);
  });
});

describe('prunable event queries', () => {
  it('serves counts, cutoff lookups and victim selection from the partial covering index', async () => {
    const { queries, sqlite, statements } = await fixture();
    queries.insert({ ...base, payload: '{}' });
    queries.upsert({ ...base, entityId: 'worktree-changes/1', payload: '{}' });
    queries.upsert({ ...base, entityId: 'worktree-changes/2', payload: '{}' });
    queries.upsert({ ...base, entityId: 'workspace-artifacts/3', payload: '{}' });
    queries.upsert({ ...base, entityId: 'message/msg_keep', payload: '{}' });

    statements.length = 0;
    expect(queries.revalidatePrunableCount()).toBe(4);
    const countStatement = statements.find(statement =>
      /^\s*select count\(\*\)/i.test(statement.sql)
    );
    expect(countStatement).toBeDefined();

    statements.length = 0;
    expect(queries.pruneBeyondRetention(1, 10)).toEqual({ deleted: 3, hasMore: false });
    const retentionSelects = statements.filter(statement => /^\s*select\b/i.test(statement.sql));
    expect(retentionSelects).toHaveLength(1);
    const cutoffStatement = retentionSelects[0];
    expect(cutoffStatement?.sql).toMatch(/\boffset\b/i);
    const deleteStatement = statements.find(statement => /^\s*delete\b/i.test(statement.sql));
    expect(deleteStatement?.sql).toMatch(/mutation_cursor"\s*<=/);

    for (const statement of [countStatement!, cutoffStatement!, deleteStatement!]) {
      const details = queryPlan(sqlite, statement);
      expect(details.length).toBeGreaterThan(0);
      expect(
        details.some(detail =>
          detail.includes('COVERING INDEX idx_events_prunable_mutation_cursor')
        )
      ).toBe(true);
      expect(details.some(detail => detail.includes('idx_events_mutation_cursor'))).toBe(false);
      expect(details.some(detail => detail === 'SCAN events')).toBe(false);
      expect(details.some(detail => detail.includes('TEMP B-TREE'))).toBe(false);
    }
  });

  it('never counts or deletes protected, boundary or case-variant entity ids', async () => {
    const { queries } = await fixture();
    const protectedIds = [
      'message/msg_1',
      'part/msg_1/part_1',
      'preparation/attempt/attempt_1',
      'status/ses_1',
      'terminal-message/msg_1',
      'cloud-status',
    ];
    const boundaryIds = [
      'worktree-changes',
      'worktree-changes0',
      'WORKTREE-CHANGES/1',
      'workspace-artifacts',
      'workspace-artifacts0',
      'WORKSPACE-ARTIFACTS/1',
    ];
    for (const entityId of [...protectedIds, ...boundaryIds])
      queries.upsert({ ...base, entityId, payload: '{}' });
    queries.insert({ ...base, payload: '{}' });
    queries.upsert({ ...base, entityId: 'worktree-changes/1', payload: '{}' });
    queries.upsert({ ...base, entityId: 'workspace-artifacts/1', payload: '{}' });

    expect(queries.countPrunable()).toBe(3);
    expect(queries.pruneBeyondRetention(1, 100)).toEqual({ deleted: 2, hasMore: false });
    expect(queries.countPrunable()).toBe(1);
    expect(queries.findByEntityId('workspace-artifacts/1')).not.toBeNull();
    for (const entityId of [...protectedIds, ...boundaryIds])
      expect(queries.findByEntityId(entityId), entityId).not.toBeNull();
  });

  it('collapses repeated entity ids in one batch to a single write and insertion', async () => {
    const { queries, kvStore } = await fixture({ withKv: true });
    expect(queries.revalidatePrunableCount()).toBe(0);

    const ids = queries.upsertMany([
      { ...base, entityId: 'worktree-changes/dup', payload: '{"value":1}' },
      { ...base, entityId: 'worktree-changes/dup', payload: '{"value":2}' },
      { ...base, entityId: 'message/kept', payload: '{}' },
    ]);

    expect(ids).toHaveLength(3);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[0]);
    expect(queries.findByEntityId('worktree-changes/dup')?.payload).toBe('{"value":2}');
    expect(queries.countPrunable()).toBe(1);
    expect(queries.getUpdateCursor()).toBe(2);
    expect(kvStore.get(EVENT_PRUNABLE_COUNT_KEY)).toEqual({
      count: 1,
      latestEventId: ids[2],
    });
  });
});
