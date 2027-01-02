import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { URL } from 'node:url';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { and, desc, eq, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { ingestItems } from './sqlite-schema';
import {
  boundedMessagePageWhere,
  createPreviousPartLayoutChecker,
  unboundedMessagePageWhere,
} from '../dos/kilo-sdk-materialization';
import {
  readStoredRunningAssistantCostUsd,
  seedStoredRunningAssistantCostUsd,
} from '../dos/running-cost-seed';
import { exportMessagePageWhere, ingestOrderCursor } from '../dos/export-cursor';
import { getMessageItemIdentityRange } from '../util/compaction';
import { expiredTerminalUploadMarkerWhere, r2KeyReferenceWhere } from './ingest-query-predicates';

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
    select: (selected: Record<string, unknown>) => {
      let condition: SQL | undefined;
      let order: SQL | undefined;
      let limit: number | undefined;
      const execute = (mode: 'all' | 'get') => {
        if (condition === undefined) throw new Error('Expected a WHERE condition');
        const fields = Object.entries(selected).map(([alias, expression]) => {
          const compiled = dialect.sqlToQuery(sql`${expression as SQL}`);
          return { sql: `${compiled.sql} AS "${alias}"`, params: compiled.params };
        });
        const compiled = dialect.sqlToQuery(condition);
        const compiledOrder = order === undefined ? undefined : dialect.sqlToQuery(order);
        const statement =
          `SELECT ${fields.map(field => field.sql).join(', ')} FROM ingest_items` +
          ` WHERE ${compiled.sql}` +
          (compiledOrder === undefined ? '' : ` ORDER BY ${compiledOrder.sql}`) +
          (limit === undefined ? '' : ` LIMIT ${limit}`);
        const params = [
          ...fields.flatMap(field => field.params),
          ...compiled.params,
          ...(compiledOrder?.params ?? []),
        ] as SQLInputValue[];
        // Plan without bound values so a parameterized predicate cannot borrow them to match a
        // partial index it could not use at prepare time.
        const plan = (
          sqlite.prepare(`EXPLAIN QUERY PLAN ${statement}`).all() as Array<{ detail: string }>
        )
          .map(row => row.detail)
          .join('\n');
        probes.push({ sql: statement, plan });
        const prepared = sqlite.prepare(statement);
        return mode === 'get' ? prepared.get(...params) : prepared.all(...params);
      };
      const query = {
        from: () => query,
        where: (next: SQL) => {
          condition = next;
          return query;
        },
        orderBy: (...next: unknown[]) => {
          order = sql.join(
            next.map(item => sql`${item as SQL}`),
            sql`, `
          );
          return query;
        },
        limit: (next: number) => {
          limit = next;
          return query;
        },
        all: () => execute('all'),
        get: () => execute('get'),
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

function insertItem(
  sqlite: DatabaseSync,
  row: {
    itemId: string;
    itemType: string;
    itemData?: string;
    itemDataR2Key?: string | null;
    costUsd?: number | null;
  }
) {
  sqlite
    .prepare(
      'INSERT INTO ingest_items (item_id, item_type, item_data, item_data_r2_key, cost_usd) VALUES (?, ?, ?, ?, ?)'
    )
    .run(
      row.itemId,
      row.itemType,
      row.itemData ?? '{}',
      row.itemDataR2Key ?? null,
      row.costUsd ?? null
    );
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

describe('running cost seed', () => {
  it('seeds inline message cost through the partial index across pages', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      applyMigrations(sqlite);
      const legacyBody = JSON.stringify({
        role: 'assistant',
        time: { created: 1 },
        tokens: {
          input: 0,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
        cost: 0.25,
      });

      for (let index = 0; index < 40; index++) {
        insertItem(sqlite, {
          itemId: `part/msg_${index}/prt_1`,
          itemType: 'part',
          itemData: '{}',
          costUsd: 5,
        });
      }
      for (let index = 0; index < 20; index++) {
        insertItem(sqlite, {
          itemId: `message/msg_${index}`,
          itemType: 'message',
          itemData: index === 4 ? legacyBody : '{}',
          costUsd: index === 4 ? null : 0.125,
        });
      }
      insertItem(sqlite, {
        itemId: 'message/msg_r2',
        itemType: 'message',
        itemData: '{}',
        itemDataR2Key: 'sessions/msg_r2',
        costUsd: 10,
      });

      const probes: Probe[] = [];
      const total = readStoredRunningAssistantCostUsd(sqliteDrizzle(sqlite, probes));

      expect(total).toBe(2.625);
      const pageProbes = probes.filter(probe => probe.sql.includes('ORDER BY'));
      expect(pageProbes.length).toBeGreaterThanOrEqual(2);
      for (const probe of pageProbes) {
        expect(probe.plan).toContain('USING INDEX ingest_items_inline_message_id_idx');
        expect(probe.plan).not.toMatch(/TEMP B-TREE/);
        expect(probe.plan).not.toContain('ingest_items_item_type_item_id_idx');
      }
    } finally {
      sqlite.close();
    }
  });

  it('reports an incomplete seed when the row or body budget stops it', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      applyMigrations(sqlite);
      const legacyBody = JSON.stringify({
        role: 'assistant',
        time: { created: 1 },
        tokens: {
          input: 0,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
        cost: 0.25,
      });
      insertItem(sqlite, {
        itemId: 'message/legacy_0',
        itemType: 'message',
        itemData: legacyBody,
        costUsd: null,
      });
      insertItem(sqlite, {
        itemId: 'message/legacy_1',
        itemType: 'message',
        itemData: legacyBody,
        costUsd: null,
      });
      insertItem(sqlite, {
        itemId: 'message/stored_2',
        itemType: 'message',
        itemData: '{}',
        costUsd: 0.5,
      });
      const db = sqliteDrizzle(sqlite, []);

      const rowCapped = seedStoredRunningAssistantCostUsd(db, {
        maxRows: 1,
        maxBodyBytes: 1024,
      });
      expect(rowCapped).toEqual({ complete: false, totalCostUsd: 0.25 });

      const bodyCapped = seedStoredRunningAssistantCostUsd(db, {
        maxRows: 10,
        maxBodyBytes: 1,
      });
      expect(bodyCapped).toEqual({ complete: false, totalCostUsd: 0 });

      // A row budget that ends exactly on the last stored row covers the whole history.
      expect(seedStoredRunningAssistantCostUsd(db, { maxRows: 3, maxBodyBytes: 1024 })).toEqual({
        complete: true,
        totalCostUsd: 1,
      });
      expect(seedStoredRunningAssistantCostUsd(db, { maxRows: 2, maxBodyBytes: 1024 })).toEqual({
        complete: false,
        totalCostUsd: 0.5,
      });

      expect(seedStoredRunningAssistantCostUsd(db, { maxRows: 10, maxBodyBytes: 1024 })).toEqual({
        complete: true,
        totalCostUsd: 1,
      });
    } finally {
      sqlite.close();
    }
  });
});

describe('session export message seek', () => {
  it('walks ingest_items_ingested_at_id_idx without a temp B-tree sort across pages', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      applyMigrations(sqlite);
      const insert = sqlite.prepare(
        'INSERT INTO ingest_items (item_id, item_type, item_data, ingested_at) VALUES (?, ?, ?, ?)'
      );
      for (let i = 1; i <= 25; i++) {
        insert.run(`message/msg_${i}`, 'message', '{}', i * 10);
        insert.run(`part/msg_${i}/prt_1`, 'part', '{}', i * 10 + 1);
      }

      const probes: Probe[] = [];
      const db = sqliteDrizzle(sqlite, probes);
      let cursor: ReturnType<typeof ingestOrderCursor> | undefined;
      const seen: string[] = [];
      while (true) {
        const batch = db
          .select({
            id: ingestItems.id,
            ingested_at: ingestItems.ingested_at,
            item_id: ingestItems.item_id,
          })
          .from(ingestItems)
          .where(exportMessagePageWhere(undefined, cursor))
          .orderBy(ingestItems.ingested_at, ingestItems.id)
          .limit(10)
          .all();
        if (batch.length === 0) break;
        for (const row of batch) seen.push(row.item_id);
        cursor = ingestOrderCursor(batch[batch.length - 1]);
      }

      expect(seen).toHaveLength(25);
      expect(probes.length).toBeGreaterThanOrEqual(3);
      for (const probe of probes) {
        expect(probe.plan).toContain('USING INDEX ingest_items_ingested_at_id_idx');
        expect(probe.plan).not.toMatch(/TEMP B-TREE/);
        expect(probe.plan).not.toContain('ingest_items_item_type_item_id_idx');
      }
    } finally {
      sqlite.close();
    }
  });
});

describe('message history paging and recent reads', () => {
  it('seeks messages in id order without a temp B-tree sort across page boundaries', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      applyMigrations(sqlite);
      const insert = sqlite.prepare(
        'INSERT INTO ingest_items (item_id, item_type, item_data, ingested_at) VALUES (?, ?, ?, ?)'
      );
      for (let i = 1; i <= 25; i++) {
        insert.run(`message/msg_${i}`, 'message', '{}', i * 10);
        insert.run(`part/msg_${i}/prt_1`, 'part', '{}', i * 10 + 1);
      }

      const probes: Probe[] = [];
      const db = sqliteDrizzle(sqlite, probes);
      const bounded = db
        .select({
          id: ingestItems.id,
          item_id: ingestItems.item_id,
          item_data_r2_key: ingestItems.item_data_r2_key,
        })
        .from(ingestItems)
        .where(boundedMessagePageWhere(getMessageItemIdentityRange(), 20))
        .orderBy(desc(ingestItems.id))
        .limit(64)
        .all();
      const unbounded = db
        .select({
          id: ingestItems.id,
          item_id: ingestItems.item_id,
          item_data_r2_key: ingestItems.item_data_r2_key,
        })
        .from(ingestItems)
        .where(unboundedMessagePageWhere(10))
        .orderBy(ingestItems.id)
        .limit(64)
        .all();

      expect(bounded.map(row => row.item_id)).toEqual(
        Array.from({ length: 10 }, (_, index) => `message/msg_${10 - index}`)
      );
      expect(unbounded).toHaveLength(20);
      expect(unbounded[0]?.item_id).toBe('message/msg_6');
      expect(unbounded.at(-1)?.item_id).toBe('message/msg_25');
      expect(probes).toHaveLength(2);
      for (const probe of probes) {
        expect(probe.plan).toContain('USING INDEX ingest_items_item_type_id_item_id_idx');
        expect(probe.plan).not.toMatch(/TEMP B-TREE/);
        expect(probe.plan).not.toMatch(/\bSCAN\b/);
      }
    } finally {
      sqlite.close();
    }
  });

  it('seeks recent messages in descending ingest order without scanning intervening rows', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      applyMigrations(sqlite);
      const insert = sqlite.prepare(
        'INSERT INTO ingest_items (item_id, item_type, item_data, item_data_r2_key, ingested_at) VALUES (?, ?, ?, ?, ?)'
      );
      for (let i = 1; i <= 25; i++) {
        insert.run(`message/msg_${i}`, 'message', '{}', i % 5 === 0 ? `r2/${i}` : null, i * 10);
        insert.run(`part/msg_${i}/prt_1`, 'part', '{}', null, i * 10 + 1);
        insert.run(`session/${i}`, 'session', '{}', null, i * 10 + 2);
      }

      const probes: Probe[] = [];
      const db = sqliteDrizzle(sqlite, probes);
      const latestAssistant = db
        .select({
          itemId: ingestItems.item_id,
          role: sql<string | null>`json_extract(${ingestItems.item_data}, '$.role')`,
          r2Key: ingestItems.item_data_r2_key,
        })
        .from(ingestItems)
        .where(eq(ingestItems.item_type, 'message'))
        .orderBy(desc(ingestItems.ingested_at), desc(ingestItems.id))
        .limit(33)
        .all();
      const completed = db
        .select({ itemData: ingestItems.item_data })
        .from(ingestItems)
        .where(and(eq(ingestItems.item_type, 'message'), isNull(ingestItems.item_data_r2_key)))
        .orderBy(desc(ingestItems.ingested_at), desc(ingestItems.id))
        .limit(32)
        .all();

      expect(latestAssistant[0]?.itemId).toBe('message/msg_25');
      expect(completed[0]?.itemData).toBe('{}');
      expect(probes).toHaveLength(2);
      for (const probe of probes) {
        expect(probe.plan).toContain('USING INDEX ingest_items_item_type_ingested_at_id_idx');
        expect(probe.plan).not.toContain('ingest_items_ingested_at_id_idx');
        expect(probe.plan).not.toMatch(/TEMP B-TREE/);
        expect(probe.plan).not.toMatch(/\bSCAN\b/);
      }
    } finally {
      sqlite.close();
    }
  });
});

describe('R2 key index and terminal upload marker cleanup', () => {
  it('looks up R2 key references and cleanup rows through the partial covering index', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      applyMigrations(sqlite);
      for (let index = 0; index < 40; index++) {
        insertItem(sqlite, {
          itemId: `part/msg_${index}/prt_1`,
          itemType: 'part',
          itemData: '{"inline":true}',
        });
        insertItem(sqlite, {
          itemId: `message/msg_${index}`,
          itemType: 'message',
          itemData: '{"inline":true}',
          itemDataR2Key: index % 4 === 0 ? `r2/${index}` : null,
        });
      }

      const probes: Probe[] = [];
      const db = sqliteDrizzle(sqlite, probes);
      const referenced = db
        .select({ key: ingestItems.item_data_r2_key })
        .from(ingestItems)
        .where(r2KeyReferenceWhere(['r2/0', 'r2/8', 'r2/missing']))
        .all();
      const storedKeys = db
        .select({ key: ingestItems.item_data_r2_key })
        .from(ingestItems)
        .where(isNotNull(ingestItems.item_data_r2_key))
        .all();

      expect(referenced.map(row => row.key).sort()).toEqual(['r2/0', 'r2/8']);
      expect(storedKeys).toHaveLength(10);
      expect(storedKeys.every(row => row.key !== null)).toBe(true);
      expect(probes).toHaveLength(2);
      for (const probe of probes) {
        expect(probe.plan).toContain('USING COVERING INDEX ingest_items_item_data_r2_key_idx');
        expect(probe.plan).not.toMatch(/\bSCAN\b/);
      }
    } finally {
      sqlite.close();
    }
  });

  it('deletes only expired exact-case terminal markers through a bounded primary-key range', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      applyMigrations(sqlite);
      const insert = sqlite.prepare('INSERT INTO ingest_meta (key, value) VALUES (?, ?)');
      const rows: Array<[string, string]> = [
        ['terminalIngestUpload/expired', '100'],
        ['terminalIngestUpload/', '200'],
        ['terminalIngestUpload/active', '1000'],
        ['terminalIngestUpload0/sibling', '100'],
        ['terminalIngestUpload1/sibling', '100'],
        ['terminalIngestUpload!/sibling', '100'],
        ['TerminalIngestUpload/wrongcase', '100'],
        ['other', '100'],
      ];
      for (const [key, value] of rows) insert.run(key, value);

      const dialect = new SQLiteSyncDialect();
      const compiled = dialect.sqlToQuery(expiredTerminalUploadMarkerWhere(500));
      const statement = `DELETE FROM ingest_meta WHERE ${compiled.sql}`;
      const plan = (
        sqlite.prepare(`EXPLAIN QUERY PLAN ${statement}`).all() as Array<{ detail: string }>
      )
        .map(row => row.detail)
        .join('\n');
      expect(plan).toContain('USING INDEX sqlite_autoindex_ingest_meta_1');
      expect(plan).not.toMatch(/\bSCAN\b/);

      sqlite.prepare(statement).run(...(compiled.params as SQLInputValue[]));
      const remaining = (
        sqlite.prepare('SELECT key FROM ingest_meta ORDER BY key').all() as Array<{ key: string }>
      ).map(row => row.key);
      expect(remaining).toEqual([
        'TerminalIngestUpload/wrongcase',
        'other',
        'terminalIngestUpload!/sibling',
        'terminalIngestUpload/active',
        'terminalIngestUpload0/sibling',
        'terminalIngestUpload1/sibling',
      ]);
    } finally {
      sqlite.close();
    }
  });
});
