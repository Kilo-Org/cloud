import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { URL } from 'node:url';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';
import { ingestItems } from './sqlite-schema';

const DRIZZLE_DIRECTORY = new URL('../../drizzle/', import.meta.url);

type Journal = {
  entries: Array<{ idx: number; tag: string }>;
};

function readJournal(): Journal {
  return JSON.parse(
    readFileSync(new URL('meta/_journal.json', DRIZZLE_DIRECTORY), 'utf8')
  ) as Journal;
}

function migrationSql(tag: string): string {
  return readFileSync(new URL(`${tag}.sql`, DRIZZLE_DIRECTORY), 'utf8');
}

function applyMigrations(sqlite: DatabaseSync): void {
  for (const entry of readJournal().entries) {
    for (const statement of migrationSql(entry.tag).split('--> statement-breakpoint')) {
      if (statement.trim()) sqlite.exec(statement);
    }
  }
}

function queryPlan(sqlite: DatabaseSync, query: string): string[] {
  return (sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all() as Array<{ detail: unknown }>).map(
    row => String(row.detail)
  );
}

function expectNoTempSortOrFullScan(plan: string[]): void {
  expect(plan.some(detail => detail.includes('USE TEMP B-TREE'))).toBe(false);
  expect(plan.some(detail => detail.startsWith('SCAN ingest_items'))).toBe(false);
}

describe('ingest_items composite indexes', () => {
  it('declares both composite indexes on the Drizzle table', () => {
    const table = getTableConfig(ingestItems);
    const indexes = Object.fromEntries(
      table.indexes.map(index => [index.config.name, index.config])
    );

    expect(indexes.ingest_items_ingested_at_id_idx?.columns).toEqual([
      ingestItems.ingested_at,
      ingestItems.id,
    ]);
    expect(indexes.ingest_items_item_type_id_item_id_idx?.columns).toEqual([
      ingestItems.item_type,
      ingestItems.id,
      ingestItems.item_id,
    ]);
    expect(indexes.ingest_items_item_type_ingested_at_id_idx?.columns).toEqual([
      ingestItems.item_type,
      ingestItems.ingested_at,
      ingestItems.id,
    ]);
  });

  it('ships a migration step that creates both composite indexes', () => {
    const entries = readJournal().entries;
    const migration = entries.find(entry => entry.tag.startsWith('0008_'));
    expect(migration).toBeDefined();
    if (migration === undefined) throw new Error('Missing 0008 migration entry');

    const sql = migrationSql(migration.tag);
    expect(sql).toContain(
      "CREATE INDEX `ingest_items_item_type_id_item_id_idx` ON `ingest_items` (`item_type`,`id`,`item_id`) WHERE item_type = 'message'"
    );
    expect(sql).toContain(
      "CREATE INDEX `ingest_items_item_type_ingested_at_id_idx` ON `ingest_items` (`item_type`,`ingested_at`,`id`) WHERE item_type = 'message'"
    );
  });

  it('applies cleanly and covers message history paging without sorting', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      applyMigrations(sqlite);

      for (const query of [
        `SELECT id, item_id FROM ingest_items
         WHERE item_type = 'message'
           AND item_id >= 'message/' AND item_id < 'message0'
           AND id < 100
         ORDER BY id DESC LIMIT 64`,
        `SELECT id, item_id FROM ingest_items
         WHERE item_type = 'message' AND id > 0
         ORDER BY id LIMIT 64`,
        `SELECT id FROM ingest_items
         WHERE item_type = 'message'
           AND item_id >= 'message/' AND item_id < 'message0'
           AND id < 100
         LIMIT 1`,
      ]) {
        const plan = queryPlan(sqlite, query);
        expect(plan.join('\n')).toContain(
          'USING COVERING INDEX ingest_items_item_type_id_item_id_idx'
        );
        expectNoTempSortOrFullScan(plan);
      }
    } finally {
      sqlite.close();
    }
  });

  it('serves recent-message reads and ingest-ordered export from the ingest-time index', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      applyMigrations(sqlite);

      for (const query of [
        `SELECT item_id, json_extract(item_data, '$.role') AS role, item_data_r2_key
         FROM ingest_items
         WHERE item_type = 'message'
         ORDER BY ingested_at DESC, id DESC
         LIMIT 33`,
        `SELECT item_data FROM ingest_items
         WHERE item_type = 'message' AND item_data_r2_key IS NULL
         ORDER BY ingested_at DESC, id DESC
         LIMIT 20`,
        `SELECT id, ingested_at, item_id, item_data, item_data_r2_key
         FROM ingest_items
         WHERE item_type = 'message'
           AND (ingested_at > 100 OR (ingested_at = 100 AND id > 5))
         ORDER BY ingested_at, id
         LIMIT 10`,
        `SELECT id, ingested_at, item_id, item_data, item_data_r2_key
         FROM ingest_items
         WHERE item_type = 'message'
           AND ((ingested_at IS NULL AND id > 5) OR ingested_at IS NOT NULL)
         ORDER BY ingested_at, id
         LIMIT 10`,
      ]) {
        const plan = queryPlan(sqlite, query);
        expect(plan.join('\n')).toContain('USING INDEX ingest_items_item_type_ingested_at_id_idx');
        expectNoTempSortOrFullScan(plan);
      }
    } finally {
      sqlite.close();
    }
  });

  it('keeps part item-id range reads off the message-only indexes', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      applyMigrations(sqlite);

      for (const query of [
        `SELECT id, item_id, ingested_at FROM ingest_items
         WHERE item_type = 'part'
           AND item_id >= 'msg_200_newest/' AND item_id < 'msg_200_newest0'
         ORDER BY id LIMIT 64`,
        `SELECT id, item_id, ingested_at FROM ingest_items
         WHERE item_type = 'part'
           AND item_id >= 'part/msg_200_newest/' AND item_id < 'part/msg_200_newest0'
         ORDER BY id LIMIT 64`,
      ]) {
        const plan = queryPlan(sqlite, query).join('\n');
        expect(plan).toContain('item_id>?');
        expect(plan).not.toContain('ingest_items_item_type_id_item_id_idx');
        expect(plan).not.toContain('ingest_items_item_type_ingested_at_id_idx');
      }
    } finally {
      sqlite.close();
    }
  });

  it('keeps results and ordering stable for null times, R2 rows, ties, and id boundaries', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      applyMigrations(sqlite);
      const insert = sqlite.prepare(
        `INSERT INTO ingest_items (item_id, item_type, item_data, item_data_r2_key, ingested_at)
         VALUES (?, ?, ?, ?, ?)`
      );
      insert.run('session', 'session', '{}', null, 50);
      insert.run('part/msg_a/prt_1', 'part', '{}', null, 100);
      insert.run('message/msg_a', 'message', '{"role":"assistant"}', null, 100);
      insert.run('part/msg_b/prt_1', 'part', '{}', null, 100);
      insert.run('message/msg_b', 'message', '{}', 'r2/msg_b', 100);
      insert.run('message/msg_c', 'message', '{"role":"user"}', null, null);
      insert.run('message/msg_d', 'message', '{"role":"assistant"}', null, 200);
      insert.run('message/msg_e', 'message', '{"role":"assistant"}', null, 200);
      insert.run('message0', 'message', '{}', null, 300);
      insert.run('message/', 'message', '{}', null, 250);

      const ids = (query: string) =>
        (sqlite.prepare(query).all() as Array<{ id: number }>).map(row => row.id);

      expect(
        ids(`SELECT id FROM ingest_items
             WHERE item_type = 'message'
               AND item_id >= 'message/' AND item_id < 'message0'
               AND id < 6
             ORDER BY id DESC LIMIT 2`)
      ).toEqual([5, 3]);
      expect(
        ids(`SELECT id FROM ingest_items
             WHERE item_type = 'message' AND id > 0
             ORDER BY id`)
      ).toEqual([3, 5, 6, 7, 8, 9, 10]);
      expect(
        ids(`SELECT id FROM ingest_items
             WHERE item_type = 'message'
             ORDER BY ingested_at DESC, id DESC`)
      ).toEqual([9, 10, 8, 7, 5, 3, 6]);
      expect(
        ids(`SELECT id FROM ingest_items
             WHERE item_type = 'message' AND item_data_r2_key IS NULL
             ORDER BY ingested_at DESC, id DESC`)
      ).toEqual([9, 10, 8, 7, 3, 6]);
      expect(
        ids(`SELECT id FROM ingest_items
             WHERE item_type = 'message'
             ORDER BY ingested_at, id`)
      ).toEqual([6, 3, 5, 7, 8, 10, 9]);
      expect(
        ids(`SELECT id FROM ingest_items
             WHERE item_type = 'message'
               AND (ingested_at > 100 OR (ingested_at = 100 AND id > 5))
             ORDER BY ingested_at, id`)
      ).toEqual([7, 8, 10, 9]);
      expect(
        ids(`SELECT id FROM ingest_items
             WHERE item_type = 'message'
               AND ((ingested_at IS NULL AND id > 6) OR ingested_at IS NOT NULL)
             ORDER BY ingested_at, id`)
      ).toEqual([3, 5, 7, 8, 10, 9]);
    } finally {
      sqlite.close();
    }
  });
});
