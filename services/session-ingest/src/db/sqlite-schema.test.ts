import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { URL } from 'node:url';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import type { SQL } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createPreviousPartLayoutChecker } from '../dos/kilo-sdk-materialization';

type Probe = { sql: string; plan: string };

function applyMigrations(sqlite: DatabaseSync) {
  const directory = new URL('../../drizzle/', import.meta.url);
  for (const name of readdirSync(directory)
    .filter(name => name.endsWith('.sql'))
    .sort()) {
    const migration = readFileSync(new URL(name, directory), 'utf8');
    for (const statement of migration.split('--> statement-breakpoint')) {
      const trimmed = statement.trim();
      if (trimmed.length > 0) sqlite.exec(trimmed);
    }
  }
}

function sqliteDrizzle(sqlite: DatabaseSync, probes: Probe[]): DrizzleSqliteDODatabase {
  const dialect = new SQLiteSyncDialect();
  return {
    select: () => {
      let condition: SQL | undefined;
      const query = {
        from: () => query,
        where: (next: SQL) => {
          condition = next;
          return query;
        },
        limit: (limit: number) => ({
          get: () => {
            if (condition === undefined) throw new Error('Expected a WHERE condition');
            const compiled = dialect.sqlToQuery(condition);
            const statement = `SELECT id FROM ingest_items WHERE ${compiled.sql} LIMIT ${limit}`;
            const params = compiled.params as SQLInputValue[];
            const plan = (
              sqlite.prepare(`EXPLAIN QUERY PLAN ${statement}`).all(...params) as Array<{
                detail: string;
              }>
            )
              .map(row => row.detail)
              .join('\n');
            probes.push({ sql: statement, plan });
            return sqlite.prepare(statement).get(...params);
          },
        }),
      };
      return query;
    },
  } as unknown as DrizzleSqliteDODatabase;
}

function insertRows(sqlite: DatabaseSync, rows: Array<[itemId: string, itemType: string]>) {
  const insert = sqlite.prepare(
    'INSERT INTO ingest_items (item_id, item_type, item_data) VALUES (?, ?, ?)'
  );
  for (const [itemId, itemType] of rows) insert.run(itemId, itemType, '{}');
}

describe('legacy part layout probe', () => {
  it('seeks the item_type/item_id index for each legacy range', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      applyMigrations(sqlite);
      insertRows(sqlite, [
        ...Array.from({ length: 50 }, (_, index): [string, string] => [
          `message/msg_${index}`,
          'message',
        ]),
        ...Array.from({ length: 50 }, (_, index): [string, string] => [
          `part/msg_${index}/prt_1`,
          'part',
        ]),
      ]);
      const probes: Probe[] = [];
      const checker = createPreviousPartLayoutChecker(sqliteDrizzle(sqlite, probes));

      expect(checker('msg_0')).toBe(false);
      expect(probes.map(probe => probe.plan)).toEqual([
        expect.stringContaining(
          'USING COVERING INDEX ingest_items_item_type_item_id_idx (item_type=? AND item_id<?)'
        ),
        expect.stringContaining(
          'USING COVERING INDEX ingest_items_item_type_item_id_idx (item_type=? AND item_id>?)'
        ),
      ]);
      expect(probes.map(probe => probe.plan).join('\n')).not.toMatch(/\bSCAN\b/);
    } finally {
      sqlite.close();
    }
  });

  it('finds legacy rows on either side of the current part prefix and caches the answer', () => {
    for (const legacyItemId of ['msg_legacy/prt_1', 'zzz_legacy/prt_1']) {
      const sqlite = new DatabaseSync(':memory:');
      try {
        applyMigrations(sqlite);
        insertRows(sqlite, [
          ['message/msg_0', 'message'],
          ['part/msg_0/prt_1', 'part'],
          [legacyItemId, 'part'],
        ]);
        const probes: Probe[] = [];
        const checker = createPreviousPartLayoutChecker(sqliteDrizzle(sqlite, probes));

        expect(checker('msg_0')).toBe(true);
        const probeCount = probes.length;
        expect(probeCount).toBeGreaterThan(0);
        expect(checker('msg_1')).toBe(true);
        expect(probes).toHaveLength(probeCount);
      } finally {
        sqlite.close();
      }
    }
  });
});
