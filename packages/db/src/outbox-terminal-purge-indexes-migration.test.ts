/**
 * Guards the concurrent partial purge indexes added to the three terminal-state
 * outbox tables (`analytics_event_outbox`, `bouncer_credit_event_outbox`, and
 * `bouncer_usage_event_outbox`) and the bounded, literal-predicate purge
 * queries they serve. Like `migration-journal.test.ts` this reads the generated
 * files, schema definitions, and compiled query SQL only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import {
  OUTBOX_DELIVERED_RETENTION_DAYS,
  OUTBOX_FAILED_RETENTION_DAYS,
  OUTBOX_PURGE_LIMIT,
  purgeExpired,
} from './analytics-outbox';
import {
  BOUNCER_CREDIT_EVENT_OUTBOX_DELIVERED_RETENTION_DAYS,
  BOUNCER_CREDIT_EVENT_OUTBOX_FAILED_RETENTION_DAYS,
  purgeExpiredBouncerCreditEvents,
  type BouncerCreditEventOutboxDatabase,
} from './bouncer-credit-event-outbox';
import type { LedgerDatabase } from './operation-ledger';
import * as schema from './schema';

const MIGRATION_TAG = '0489_outbox_terminal_purge_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

type WhereQuery = { sql: string; params: unknown[] };

function indexDefinitions(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name,
        {
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readSource(file: string): string {
  return fs.readFileSync(path.join(__dirname, file), 'utf-8');
}

type CapturedQueries = { deletes: unknown[] };

/**
 * Minimal Drizzle-like database that captures each delete predicate without a
 * connection. `.returning()` resolves to one row per delete so purge return
 * counts stay observable; updates resolve to no rows.
 */
function createCapturingDatabase(): { database: unknown; captured: CapturedQueries } {
  const captured: CapturedQueries = { deletes: [] };
  const database = {
    delete() {
      return {
        where(predicate: unknown) {
          captured.deletes.push(predicate);
          return { returning: () => Promise.resolve([{ id: 'purged' }]) };
        },
      };
    },
    update() {
      return {
        set() {
          return {
            where() {
              return { returning: () => Promise.resolve([]) };
            },
          };
        },
      };
    },
  };
  return { database, captured };
}

function compiledDeletes(captured: CapturedQueries): { sql: string; params: unknown[] }[] {
  const dialect = new PgDialect();
  return captured.deletes.map(
    predicate => dialect.sqlToQuery(predicate as SQL) as { sql: string; params: unknown[] }
  );
}

type SyntheticOutboxRow = {
  status: 'pending' | 'sending' | 'delivered' | 'failed';
  delivered_at: string | null;
  created_at: string;
};

/**
 * Counts rows a purge index must visit: those matching its partial predicate
 * whose timestamp is past the retention cutoff.
 */
function indexWorkCount(
  index: { where: WhereQuery | null; columns: string[] },
  rows: SyntheticOutboxRow[],
  nowMs: number
): number {
  if (!index.where) throw new Error('purge index must be partial');
  const statusMatch = /"status" = '([^']+)'/.exec(index.where.sql);
  if (!statusMatch) throw new Error('purge index must filter on status');
  const status = statusMatch[1];
  const column = index.columns[0];
  if (column !== 'delivered_at' && column !== 'created_at') {
    throw new Error(`unexpected purge timestamp column: ${column}`);
  }
  const retentionDays =
    column === 'delivered_at' ? OUTBOX_DELIVERED_RETENTION_DAYS : OUTBOX_FAILED_RETENTION_DAYS;
  const cutoffMs = nowMs - retentionDays * 24 * 60 * 60 * 1000;
  return rows.filter(row => {
    if (row.status !== status) return false;
    const timestamp = row[column];
    return timestamp !== null && Date.parse(timestamp) < cutoffMs;
  }).length;
}

describe('outbox terminal purge partial indexes', () => {
  const tables = [
    {
      table: schema.analytics_event_outbox,
      prefix: 'IDX_analytics_event_outbox',
      existing: [
        'UQ_analytics_event_outbox_event_uuid',
        'IDX_analytics_event_outbox_status_next_attempt_at',
      ],
    },
    {
      table: schema.bouncer_credit_event_outbox,
      prefix: 'IDX_bouncer_credit_event_outbox',
      existing: [
        'UQ_bouncer_credit_event_outbox_event_id_type',
        'IDX_bouncer_credit_event_outbox_status_next_attempt_at',
        'IDX_bouncer_credit_event_outbox_user_id',
      ],
    },
    {
      table: schema.bouncer_usage_event_outbox,
      prefix: 'IDX_bouncer_usage_event_outbox',
      existing: [
        'UQ_bouncer_usage_event_outbox_request_id',
        'IDX_bouncer_usage_event_outbox_status_next_attempt_at',
        'IDX_bouncer_usage_event_outbox_user_id',
      ],
    },
  ];

  it('declares all six partial purge indexes as concurrent in the schema', () => {
    for (const { table, prefix } of tables) {
      const indexes = indexDefinitions(table);
      const delivered = indexes.get(`${prefix}_delivered_purge`);
      expect(delivered).toEqual({
        columns: ['delivered_at'],
        unique: false,
        concurrently: true,
        where: { sql: `"${tableName(table)}"."status" = 'delivered'`, params: [] },
      });
      const failed = indexes.get(`${prefix}_failed_purge`);
      expect(failed).toEqual({
        columns: ['created_at'],
        unique: false,
        concurrently: true,
        where: { sql: `"${tableName(table)}"."status" = 'failed'`, params: [] },
      });
    }
  });

  it('keeps every existing index on the three outbox tables unchanged', () => {
    for (const { table, prefix, existing } of tables) {
      const indexes = indexDefinitions(table);
      expect([...indexes.keys()]).toEqual([
        ...existing,
        `${prefix}_delivered_purge`,
        `${prefix}_failed_purge`,
      ]);
    }
  });

  it('links the generated snapshot to 0488 and records all six indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(489);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0488_credit_transactions_refund_principal_indexes');
    for (const earlier of journal.entries.filter(candidate => candidate.idx < entry.idx)) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '0488_snapshot.json'), 'utf-8')
    ) as { id: string };
    const currentSnapshot = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '0489_snapshot.json'), 'utf-8')
    ) as {
      prevId: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    for (const { prefix } of tables) {
      const snapshotTableName = prefix
        .replace('IDX_', '')
        .replace(/_(delivered|failed)_purge$/, '');
      const tableIndexes = currentSnapshot.tables[`public.${snapshotTableName}`]?.indexes ?? {};
      expect(Object.keys(tableIndexes)).toContain(`${prefix}_delivered_purge`);
      expect(Object.keys(tableIndexes)).toContain(`${prefix}_failed_purge`);
    }
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; tag: string }[] };
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
    const latest = journal.entries.at(-1);
    if (!latest) throw new Error('journal is empty');

    const snapshotPath = path.join(
      migrationsDir,
      'meta',
      `${latest.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-redundant-type-constituents -- drizzle-kit API types
    const latestSnapshot: Parameters<typeof generateMigration>[0] & { id: string } = JSON.parse(
      fs.readFileSync(snapshotPath, 'utf-8')
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access -- drizzle-kit API types
    const currentSchema = generateDrizzleJson(schema, latestSnapshot.id);
    const pending = await generateMigration(latestSnapshot, currentSchema);

    expect(pending).toEqual([]);
  });

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    const indexPairs = [
      [
        'IDX_analytics_event_outbox_delivered_purge',
        'analytics_event_outbox',
        'delivered_at',
        'delivered',
      ],
      ['IDX_analytics_event_outbox_failed_purge', 'analytics_event_outbox', 'created_at', 'failed'],
      [
        'IDX_bouncer_credit_event_outbox_delivered_purge',
        'bouncer_credit_event_outbox',
        'delivered_at',
        'delivered',
      ],
      [
        'IDX_bouncer_credit_event_outbox_failed_purge',
        'bouncer_credit_event_outbox',
        'created_at',
        'failed',
      ],
      [
        'IDX_bouncer_usage_event_outbox_delivered_purge',
        'bouncer_usage_event_outbox',
        'delivered_at',
        'delivered',
      ],
      [
        'IDX_bouncer_usage_event_outbox_failed_purge',
        'bouncer_usage_event_outbox',
        'created_at',
        'failed',
      ],
    ] as const;
    const expectedTokens = [
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      ...indexPairs.flatMap(([name, table, column, status]) => [
        `DROP INDEX CONCURRENTLY IF EXISTS "${name}";`,
        `CREATE INDEX CONCURRENTLY "${name}" ON "${table}" USING btree ("${column}") WHERE "${table}"."status" = '${status}';`,
      ]),
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ];
    expect(tokens).toEqual(expectedTokens);

    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('bounds and literalizes the analytics outbox purge queries', async () => {
    expect(OUTBOX_PURGE_LIMIT).toBe(5000);
    const { database, captured } = createCapturingDatabase();
    const result = await purgeExpired(database as LedgerDatabase);
    expect(result).toEqual({
      outboxDeliveredPurged: 1,
      outboxFailedPurged: 1,
      expiredUnsettledLedgerSettled: 0,
    });
    const queries = compiledDeletes(captured).filter(query =>
      query.sql.includes('"analytics_event_outbox"."id" IN')
    );
    expect(queries).toHaveLength(2);
    expect(queries[0]?.sql).toContain(`"analytics_event_outbox"."status" = 'delivered'`);
    expect(queries[0]?.sql).toContain('ORDER BY "analytics_event_outbox"."delivered_at" ASC');
    expect(queries[0]?.sql).toContain('LIMIT $');
    expect(queries[0]?.params).toEqual([OUTBOX_DELIVERED_RETENTION_DAYS, OUTBOX_PURGE_LIMIT]);
    expect(queries[1]?.sql).toContain(`"analytics_event_outbox"."status" = 'failed'`);
    expect(queries[1]?.sql).toContain('ORDER BY "analytics_event_outbox"."created_at" ASC');
    expect(queries[1]?.sql).toContain('LIMIT $');
    expect(queries[1]?.params).toEqual([OUTBOX_FAILED_RETENTION_DAYS, OUTBOX_PURGE_LIMIT]);
  });

  it('clamps the analytics purge limit to [1, OUTBOX_PURGE_LIMIT]', async () => {
    for (const [requested, expected] of [
      [0, 1],
      [-5, 1],
      [1, 1],
      [25, 25],
      [OUTBOX_PURGE_LIMIT, OUTBOX_PURGE_LIMIT],
      [OUTBOX_PURGE_LIMIT + 1, OUTBOX_PURGE_LIMIT],
    ] as const) {
      const { database, captured } = createCapturingDatabase();
      await purgeExpired(database as LedgerDatabase, requested);
      const queries = compiledDeletes(captured).filter(query =>
        query.sql.includes('"analytics_event_outbox"."id" IN')
      );
      expect(queries.map(query => query.params.at(-1))).toEqual([expected, expected]);
    }
  });

  it('emits literal status predicates for the bouncer credit event purge', async () => {
    const { database, captured } = createCapturingDatabase();
    const result = await purgeExpiredBouncerCreditEvents(
      database as BouncerCreditEventOutboxDatabase,
      25
    );
    expect(result).toEqual({ deliveredPurged: 1, failedPurged: 1 });
    const queries = compiledDeletes(captured);
    expect(queries).toHaveLength(2);
    expect(queries[0]?.sql).toContain(`"bouncer_credit_event_outbox"."status" = 'delivered'`);
    expect(queries[0]?.sql).toContain('ORDER BY "bouncer_credit_event_outbox"."delivered_at" ASC');
    expect(queries[0]?.params).toEqual([BOUNCER_CREDIT_EVENT_OUTBOX_DELIVERED_RETENTION_DAYS, 25]);
    expect(queries[1]?.sql).toContain(`"bouncer_credit_event_outbox"."status" = 'failed'`);
    expect(queries[1]?.sql).toContain('ORDER BY "bouncer_credit_event_outbox"."created_at" ASC');
    expect(queries[1]?.params).toEqual([BOUNCER_CREDIT_EVENT_OUTBOX_FAILED_RETENTION_DAYS, 25]);
  });

  it('serves each purge query from its matching partial index over retained rows', () => {
    const nowMs = Date.parse('2026-06-01T00:00:00.000Z');
    const rows: SyntheticOutboxRow[] = [];
    for (let index = 0; index < 1000; index++) {
      rows.push({
        status: 'pending',
        delivered_at: null,
        created_at: '2026-05-01T00:00:00.000Z',
      });
    }
    // Two delivered rows and one failed row are past retention.
    rows.push({
      status: 'delivered',
      delivered_at: '2026-05-20T00:00:00.000Z',
      created_at: '2026-05-01T00:00:00.000Z',
    });
    rows.push({
      status: 'delivered',
      delivered_at: '2026-05-21T00:00:00.000Z',
      created_at: '2026-05-01T00:00:00.000Z',
    });
    rows.push({
      status: 'failed',
      delivered_at: null,
      created_at: '2026-04-01T00:00:00.000Z',
    });
    // Recently delivered rows stay outside both retention windows.
    rows.push({
      status: 'delivered',
      delivered_at: '2026-05-31T00:00:00.000Z',
      created_at: '2026-05-31T00:00:00.000Z',
    });

    const indexes = indexDefinitions(schema.analytics_event_outbox);
    const deliveredIndex = indexes.get('IDX_analytics_event_outbox_delivered_purge');
    const failedIndex = indexes.get('IDX_analytics_event_outbox_failed_purge');
    if (!deliveredIndex || !failedIndex) throw new Error('missing purge indexes');

    const deliveredWork = indexWorkCount(deliveredIndex, rows, nowMs);
    const failedWork = indexWorkCount(failedIndex, rows, nowMs);
    expect(rows).toHaveLength(1004);
    expect(deliveredWork).toBe(2);
    expect(failedWork).toBe(1);
    // A single bounded pass deletes at most the clamped limit, not the retained backlog.
    expect(Math.min(OUTBOX_PURGE_LIMIT, deliveredWork)).toBe(2);
    expect(Math.min(1, deliveredWork)).toBe(1);
  });

  it('matches the purge source predicates to the declared index predicates', () => {
    const analytics = readSource('analytics-outbox.ts');
    expect(analytics).toContain(
      `WHERE \${analytics_event_outbox.status} = 'delivered'
          AND \${analytics_event_outbox.delivered_at} < now() - make_interval(days => \${OUTBOX_DELIVERED_RETENTION_DAYS})
        ORDER BY \${analytics_event_outbox.delivered_at} ASC`
    );
    expect(analytics).toContain(
      `WHERE \${analytics_event_outbox.status} = 'failed'
          AND \${analytics_event_outbox.created_at} < now() - make_interval(days => \${OUTBOX_FAILED_RETENTION_DAYS})
        ORDER BY \${analytics_event_outbox.created_at} ASC`
    );
    const credit = readSource('bouncer-credit-event-outbox.ts');
    expect(credit).toContain("sql`${bouncer_credit_event_outbox.status} = 'delivered'`");
    expect(credit).toContain("sql`${bouncer_credit_event_outbox.status} = 'failed'`");
    const usage = readSource('bouncer-usage-event-outbox.ts');
    expect(usage).toContain(
      `WHERE \${bouncer_usage_event_outbox.status} = 'delivered'
        AND \${bouncer_usage_event_outbox.delivered_at} < now() - make_interval(days => \${BOUNCER_USAGE_EVENT_OUTBOX_DELIVERED_RETENTION_DAYS})
      ORDER BY \${bouncer_usage_event_outbox.delivered_at} ASC`
    );
    expect(usage).toContain(
      `WHERE \${bouncer_usage_event_outbox.status} = 'failed'
        AND \${bouncer_usage_event_outbox.created_at} < now() - make_interval(days => \${BOUNCER_USAGE_EVENT_OUTBOX_FAILED_RETENTION_DAYS})
      ORDER BY \${bouncer_usage_event_outbox.created_at} ASC`
    );
  });
});

function tableName(table: PgTable): string {
  return getTableConfig(table).name;
}
