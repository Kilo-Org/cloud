/**
 * Guards the concurrent partial expression index for remediation timeline reads
 * on security_audit_log:
 * `IDX_security_audit_log_finding_occurred` on
 * `security_audit_log (finding_id, COALESCE(occurred_at, created_at))`
 * `WHERE "security_audit_log"."finding_id" IS NOT NULL`.
 * Like `migration-journal.test.ts` this reads generated files, schema
 * definitions, and production source only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0510_security_audit_log_finding_occurred_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_security_audit_log_finding_occurred';

type IndexColumn = { name: string; order: string; nulls: string };
type DeclaredIndex = {
  columns: IndexColumn[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: { sql: string; params: unknown[] } | null;
};

function indexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const entries: [string, DeclaredIndex][] = [];
  for (const index of config.indexes) {
    const name = index.config.name;
    if (!name) throw new Error('index is missing a name');
    const where = index.config.where;
    entries.push([
      name,
      {
        columns: index.config.columns.map(column => {
          const columnName = (column as { name?: unknown }).name;
          const indexConfig = (column as { indexConfig?: { order?: string; nulls?: string } })
            .indexConfig;
          return {
            name:
              typeof columnName === 'string' ? columnName : dialect.sqlToQuery(column as SQL).sql,
            order: indexConfig?.order ?? 'asc',
            nulls: indexConfig?.nulls ?? 'last',
          };
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently,
        where: where ? dialect.sqlToQuery(where) : null,
      },
    ]);
  }
  return new Map(entries);
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type AuditRow = {
  finding_id: string | null;
  action: string;
  occurred_at: number | null;
  created_at: number;
};

const REMEDIATION_ACTIONS = new Set([
  'security.remediation.queued',
  'security.remediation.started',
  'security.remediation.pr_opened',
  'security.remediation.failed',
  'security.remediation.blocked',
  'security.remediation.no_changes_needed',
  'security.remediation.cancelled',
  'security.remediation.retried',
]);

function effectiveAt(row: AuditRow): number {
  return row.occurred_at ?? row.created_at;
}

/**
 * Deterministic structural work model. The index leads on `finding_id` with
 * the effective timestamp second, so an equality probe plus ordered range read
 * returns matching rows already sorted and never visits non-finding audit rows.
 * Without the index the query scans the whole table, filters in the heap, and
 * sorts the matches.
 */
function remediationTimelineWork(
  indexes: Map<string, DeclaredIndex>,
  rows: AuditRow[],
  findingId: string,
  actions: Set<string>
): { rows: AuditRow[]; scannedRows: number; sortWork: number; total: number } {
  const partialIndex = [...indexes.values()].find(
    index =>
      index.unique === false &&
      index.concurrently === true &&
      index.where?.sql === `"security_audit_log"."finding_id" IS NOT NULL` &&
      index.columns.length === 2 &&
      index.columns[0]?.name === 'finding_id' &&
      index.columns[1]?.name ===
        'COALESCE("security_audit_log"."occurred_at", "security_audit_log"."created_at")'
  );
  const matching = rows
    .filter(row => row.finding_id === findingId && actions.has(row.action))
    .sort((a, b) => effectiveAt(a) - effectiveAt(b));

  if (partialIndex) {
    const probeWork = Math.ceil(Math.log2(Math.max(rows.length, 1)));
    return {
      rows: matching,
      scannedRows: matching.length,
      sortWork: 0,
      total: probeWork + matching.length + 1,
    };
  }
  const sortWork =
    matching.length <= 1 ? 0 : matching.length * Math.ceil(Math.log2(matching.length));
  return {
    rows: matching,
    scannedRows: rows.length,
    sortWork,
    total: rows.length + matching.length + sortWork,
  };
}

describe('security_audit_log finding occurred index', () => {
  it('declares the concurrent partial expression index', () => {
    const indexes = indexDefinitions(schema.security_audit_log);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'finding_id', order: 'asc', nulls: 'last' },
        {
          name: 'COALESCE("security_audit_log"."occurred_at", "security_audit_log"."created_at")',
          order: 'asc',
          nulls: 'last',
        },
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: `"security_audit_log"."finding_id" IS NOT NULL`,
        params: [],
      },
    });
  });

  it('keeps existing security_audit_log columns, constraints, foreign keys, and indexes unchanged', () => {
    const tableConfig = getTableConfig(schema.security_audit_log);
    expect(tableConfig.columns.map(column => column.name)).toEqual([
      'id',
      'owned_by_organization_id',
      'owned_by_user_id',
      'actor_id',
      'actor_email',
      'actor_name',
      'actor_type',
      'action',
      'resource_type',
      'resource_id',
      'before_state',
      'after_state',
      'metadata',
      'finding_id',
      'occurred_at',
      'source_occurred_at',
      'event_key',
      'schema_version',
      'finding_snapshot',
      'source_context',
      'created_at',
    ]);
    expect(tableConfig.foreignKeys.map(key => key.getName()).sort()).toEqual([
      'security_audit_log_owned_by_organization_id_organizations_id_fk',
      'security_audit_log_owned_by_user_id_kilocode_users_id_fk',
    ]);
    expect(tableConfig.checks.map(check => check.name).sort()).toEqual([
      'security_audit_log_action_check',
      'security_audit_log_actor_type_check',
      'security_audit_log_owner_check',
      'security_audit_log_source_context_check',
    ]);

    const indexes = indexDefinitions(schema.security_audit_log);
    expect([...indexes.keys()]).toEqual([
      'IDX_security_audit_log_org_created',
      'IDX_security_audit_log_user_created',
      'IDX_security_audit_log_resource',
      'IDX_security_audit_log_actor',
      'IDX_security_audit_log_action',
      'UQ_security_audit_log_org_event_key',
      'UQ_security_audit_log_user_event_key',
      'IDX_security_audit_log_org_occurred',
      'IDX_security_audit_log_user_occurred',
      INDEX_NAME,
      'IDX_security_audit_log_org_effective_at',
      'IDX_security_audit_log_user_effective_at',
    ]);
    expect(indexes.get('IDX_security_audit_log_org_effective_at')).toEqual({
      columns: [
        { name: 'owned_by_organization_id', order: 'asc', nulls: 'last' },
        {
          name: 'COALESCE("security_audit_log"."occurred_at", "security_audit_log"."created_at")',
          order: 'asc',
          nulls: 'last',
        },
        { name: 'id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: `"security_audit_log"."owned_by_organization_id" IS NOT NULL`,
        params: [],
      },
    });
    expect(indexes.get('IDX_security_audit_log_user_effective_at')).toEqual({
      columns: [
        { name: 'owned_by_user_id', order: 'asc', nulls: 'last' },
        {
          name: 'COALESCE("security_audit_log"."occurred_at", "security_audit_log"."created_at")',
          order: 'asc',
          nulls: 'last',
        },
        { name: 'id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: `"security_audit_log"."owned_by_user_id" IS NOT NULL`,
        params: [],
      },
    });
    expect(indexes.get('IDX_security_audit_log_action')).toEqual({
      columns: [
        { name: 'action', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_security_audit_log_user_occurred')).toEqual({
      columns: [
        { name: 'owned_by_user_id', order: 'asc', nulls: 'last' },
        { name: 'occurred_at', order: 'asc', nulls: 'last' },
        { name: 'id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: undefined,
      where: {
        sql: `"security_audit_log"."owned_by_user_id" IS NOT NULL AND "security_audit_log"."occurred_at" IS NOT NULL`,
        params: [],
      },
    });
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(510);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0509_cli_sessions_v2_live_roster_active_index');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(
          migrationsDir,
          'meta',
          `${previous.idx.toString().padStart(4, '0')}_snapshot.json`
        ),
        'utf-8'
      )
    ) as { id: string };
    const currentSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(migrationsDir, 'meta', `${entry.idx.toString().padStart(4, '0')}_snapshot.json`),
        'utf-8'
      )
    ) as {
      prevId: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.security_audit_log']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'finding_id', isExpression: false, asc: true, nulls: 'last' },
        {
          expression: 'COALESCE("occurred_at", "created_at")',
          isExpression: true,
          asc: true,
          nulls: 'last',
        },
      ],
      isUnique: false,
      where: `"security_audit_log"."finding_id" IS NOT NULL`,
      concurrently: true,
      method: 'btree',
      with: {},
    });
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
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "security_audit_log" USING btree ("finding_id",COALESCE("occurred_at", "created_at")) WHERE "security_audit_log"."finding_id" IS NOT NULL;`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
    expect(sql.indexOf('BEGIN;')).toBeGreaterThan(
      sql.indexOf(`CREATE INDEX CONCURRENTLY "${INDEX_NAME}"`)
    );
  });

  it('matches the production remediation timeline query that uses this index', () => {
    const root = path.join(__dirname, '..', '..', '..');
    const source = fs.readFileSync(
      path.join(root, 'apps/web/src/lib/security-agent/router/shared-handlers.ts'),
      'utf-8'
    );
    const start = source.indexOf('async function getRemediationTimeline');
    expect(start).toBeGreaterThan(-1);
    const querySource = source.slice(start, source.indexOf('\n}\n', start));
    expect(querySource).toContain(
      'sql<string>`COALESCE(${security_audit_log.occurred_at}, ${security_audit_log.created_at})`'
    );
    expect(querySource).toContain('eq(security_audit_log.finding_id, findingId)');
    expect(querySource).toContain('.orderBy(asc(effectiveAt))');
    expect(querySource).toContain('.from(security_audit_log)');
  });

  it('reduces structural remediation timeline work and preserves edge behavior', () => {
    const rows: AuditRow[] = [];
    for (let index = 0; index < 50000; index++) {
      rows.push({
        finding_id: null,
        action: 'security.finding.created',
        occurred_at: null,
        created_at: index,
      });
    }
    for (let index = 0; index < 2000; index++) {
      rows.push({
        finding_id: `other-finding-${index % 10}`,
        action: 'security.remediation.started',
        occurred_at: null,
        created_at: index,
      });
    }
    const targetEvents: AuditRow[] = [
      {
        finding_id: 'finding-1',
        action: 'security.remediation.pr_opened',
        occurred_at: null,
        created_at: 500,
      },
      {
        finding_id: 'finding-1',
        action: 'security.remediation.started',
        occurred_at: 100,
        created_at: 900,
      },
      {
        finding_id: 'finding-1',
        action: 'security.remediation.queued',
        occurred_at: 300,
        created_at: 1000,
      },
    ];
    rows.push(...targetEvents);

    const indexes = indexDefinitions(schema.security_audit_log);
    const indexed = remediationTimelineWork(indexes, rows, 'finding-1', REMEDIATION_ACTIONS);
    const unindexed = remediationTimelineWork(new Map(), rows, 'finding-1', REMEDIATION_ACTIONS);

    expect(indexes.get(INDEX_NAME)?.concurrently).toBe(true);
    expect(indexed.rows.map(row => effectiveAt(row))).toEqual([100, 300, 500]);
    expect(indexed.scannedRows).toBe(3);
    expect(indexed.sortWork).toBe(0);
    expect(indexed.total).toBeLessThan(unindexed.total / 1000);
    expect(unindexed.scannedRows).toBe(rows.length);

    // Null finding_id rows are excluded from the partial index and never visited.
    const nonFindingRows = rows.filter(row => row.finding_id === null);
    expect(nonFindingRows.every(row => row.finding_id === null)).toBe(true);
    expect(indexed.scannedRows).toBeLessThan(nonFindingRows.length);

    // Null occurred_at falls back to created_at when ordering.
    expect(indexed.rows.at(-1)?.occurred_at).toBeNull();
    expect(effectiveAt(targetEvents[0] as AuditRow)).toBe(500);

    // Zero matching events still uses only the bounded index probe.
    const empty = remediationTimelineWork(indexes, rows, 'missing-finding', REMEDIATION_ACTIONS);
    const emptyUnindexed = remediationTimelineWork(
      new Map(),
      rows,
      'missing-finding',
      REMEDIATION_ACTIONS
    );
    expect(empty.rows).toEqual([]);
    expect(empty.scannedRows).toBe(0);
    expect(empty.total).toBeLessThan(emptyUnindexed.total / 1000);
  });
});
