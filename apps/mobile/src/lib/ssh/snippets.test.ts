import { describe, expect, it, vi } from 'vitest';

import { type SqlValue, type SshDatabase } from './database';
import { createSshTestDatabase } from './database.test-helpers';
import { createSnippet, listSnippets, reorderSnippets } from './snippets';

vi.mock('expo-crypto', () => ({ randomUUID: () => crypto.randomUUID() }));

function recordStatements(source: SshDatabase) {
  const statements: { kind: 'select' | 'write'; source: string; params: SqlValue[] }[] = [];
  const recorded: SshDatabase = {
    ...source,
    getAllSync: <T>(sql: string, params: SqlValue[]) => {
      statements.push({ kind: 'select', source: sql, params: [...params] });
      return source.getAllSync<T>(sql, params);
    },
    runSync: (sql: string, params: SqlValue[]) => {
      statements.push({ kind: 'write', source: sql, params: [...params] });
      source.runSync(sql, params);
    },
  };
  return { db: recorded, statements };
}

function seedSnippets(db: SshDatabase, count: number) {
  return Array.from({ length: count }, (_, index) => {
    const label = `s${String(index).padStart(4, '0')}`;
    const created = createSnippet(db, { label, command: `echo ${index}` }, 1000 + index);
    return created.id;
  });
}

describe('reorderSnippets', () => {
  it('writes zero-based order and leaves timestamps unchanged', () => {
    const db = createSshTestDatabase();
    const first = createSnippet(db, { label: 'first', command: 'one' }, 100);
    const second = createSnippet(db, { label: 'second', command: 'two' }, 200);
    const third = createSnippet(db, { label: 'third', command: 'three' }, 300);
    const before = new Map(listSnippets(db).map(row => [row.id, row]));

    reorderSnippets(db, [third.id, first.id, second.id]);

    const after = listSnippets(db);
    expect(after.map(row => row.id)).toEqual([third.id, first.id, second.id]);
    expect(after.map(row => row.sortOrder)).toEqual([0, 1, 2]);
    for (const row of after) {
      expect(row.createdAt).toBe(before.get(row.id)?.createdAt);
      expect(row.updatedAt).toBe(before.get(row.id)?.updatedAt);
    }
  });

  it('refuses duplicate, foreign and missing ids before writing', () => {
    const accountA = createSshTestDatabase('account-a');
    const accountB: SshDatabase = { ...accountA, accountId: 'account-b' };
    const first = createSnippet(accountA, { label: 'first', command: 'one' }, 100);
    const second = createSnippet(accountA, { label: 'second', command: 'two' }, 200);
    const foreign = createSnippet(accountB, { label: 'foreign', command: 'three' }, 300);
    const { db: recorded, statements } = recordStatements(accountA);

    expect(() => {
      reorderSnippets(recorded, [first.id, first.id]);
    }).toThrow(/is not one snippet of this list/);
    expect(() => {
      reorderSnippets(recorded, [first.id, foreign.id]);
    }).toThrow(/is not one snippet of this list/);
    expect(() => {
      reorderSnippets(recorded, [second.id]);
    }).toThrow(/must name every snippet/);
    expect(statements.filter(statement => statement.kind === 'write')).toEqual([]);
    expect(listSnippets(accountA).map(row => row.label)).toEqual(['first', 'second']);
    expect(listSnippets(accountB).map(row => row.label)).toEqual(['foreign']);

    reorderSnippets(accountB, [foreign.id]);
    expect(listSnippets(accountB).map(row => row.label)).toEqual(['foreign']);
    expect(listSnippets(accountA).map(row => row.label)).toEqual(['first', 'second']);
  });

  it('updates long lists in parameter-bounded chunks and reads only ids', () => {
    const db = createSshTestDatabase();
    const ids = seedSnippets(db, 400);
    const before = new Map(listSnippets(db).map(row => [row.id, row]));
    const ordered = ids.toReversed();
    const { db: recorded, statements } = recordStatements(db);

    reorderSnippets(recorded, ordered);

    const selects = statements.filter(statement => statement.kind === 'select');
    const writes = statements.filter(statement => statement.kind === 'write');
    expect(selects).toHaveLength(1);
    expect(selects[0]?.source).toBe('select id from ssh_snippets where account_id = ?');
    expect(selects[0]?.params).toEqual(['test-account']);
    expect(writes).toHaveLength(2);
    expect(writes.map(statement => statement.params.length)).toEqual([997, 205]);
    expect(writes.every(statement => statement.params.length <= 999)).toBe(true);
    expect(writes.every(statement => statement.source.includes('case id'))).toBe(true);

    const after = listSnippets(db);
    expect(after.map(row => row.id)).toEqual(ordered);
    expect(after.map(row => row.sortOrder)).toEqual(Array.from({ length: 400 }, (_, i) => i));
    for (const row of after) {
      expect(row.createdAt).toBe(before.get(row.id)?.createdAt);
      expect(row.updatedAt).toBe(before.get(row.id)?.updatedAt);
    }
  });

  it('rolls back earlier chunks when a later chunk fails', () => {
    const db = createSshTestDatabase();
    const ids = seedSnippets(db, 400);
    const before = listSnippets(db);
    let updates = 0;
    const failing: SshDatabase = {
      ...db,
      runSync: (sql, params) => {
        if (sql.trimStart().startsWith('update ssh_snippets')) {
          updates += 1;
          if (updates === 2) {
            throw new Error('storage refused');
          }
        }
        db.runSync(sql, params);
      },
    };

    expect(() => {
      reorderSnippets(failing, ids.toReversed());
    }).toThrow('storage refused');
    expect(updates).toBe(2);
    expect(listSnippets(db)).toEqual(before);
  });
});
