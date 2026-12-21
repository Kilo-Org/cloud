/**
 * Guards the concurrent partial indexes for audit report owner effective-date reads
 * on security_audit_log:
 * `IDX_security_audit_log_org_effective` on
 * `security_audit_log (owned_by_organization_id, COALESCE(occurred_at, created_at), id)`
 * `WHERE "security_audit_log"."owned_by_organization_id" IS NOT NULL`, and
 * `IDX_security_audit_log_user_effective` on
 * `security_audit_log (owned_by_user_id, COALESCE(occurred_at, created_at), id)`
 * `WHERE "security_audit_log"."owned_by_user_id" IS NOT NULL`.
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

const MIGRATION_TAG = '0546_security_audit_log_owner_effective_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const ORG_INDEX_NAME = 'IDX_security_audit_log_org_effective';
const USER_INDEX_NAME = 'IDX_security_audit_log_user_effective';
const EFFECTIVE_AT_EXPRESSION =
  'COALESCE("security_audit_log"."occurred_at", "security_audit_log"."created_at")';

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

type ReportAuditRow = {
  id: string;
  owned_by_user_id: string | null;
  owned_by_organization_id: string | null;
  occurred_at: number | null;
  created_at: number;
};

function effectiveAt(row: ReportAuditRow): number {
  return row.occurred_at ?? row.created_at;
}

/**
 * Deterministic structural work model for the audit report event scan: filter
 * by owner and effective-date range, order by (effective date, id), then read
 * at most the report page limit. With the partial owner expression index the
 * planner walks only that owner's rows in effective-date order and stops once
 * the page is full; without it the whole table is scanned and sorted.
 */
function reportScanWork(
  indexes: Map<string, DeclaredIndex>,
  rows: ReportAuditRow[],
  ownerField: 'owned_by_user_id' | 'owned_by_organization_id',
  ownerId: string,
  start: number,
  endExclusive: number,
  limit: number
): { rows: ReportAuditRow[]; scannedRows: number; sortWork: number; total: number } {
  const supportingIndex = [...indexes.values()].find(
    index =>
      index.unique === false &&
      index.concurrently === true &&
      index.where?.sql === `"security_audit_log"."${ownerField}" IS NOT NULL` &&
      index.columns.length === 3 &&
      index.columns[0]?.name === ownerField &&
      index.columns[1]?.name === EFFECTIVE_AT_EXPRESSION &&
      index.columns[2]?.name === 'id'
  );
  const matching = rows
    .filter(row => row[ownerField] === ownerId)
    .filter(row => {
      const timestamp = effectiveAt(row);
      return timestamp >= start && timestamp < endExclusive;
    })
    .sort((left, right) => {
      const byTimestamp = effectiveAt(left) - effectiveAt(right);
      if (byTimestamp !== 0) return byTimestamp;
      return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    })
    .slice(0, limit);

  if (supportingIndex) {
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

describe('security_audit_log owner effective indexes', () => {
  it('declares the concurrent partial owner effective-date indexes', () => {
    const indexes = indexDefinitions(schema.security_audit_log);
    expect(indexes.get(ORG_INDEX_NAME)).toEqual({
      columns: [
        { name: 'owned_by_organization_id', order: 'asc', nulls: 'last' },
        { name: EFFECTIVE_AT_EXPRESSION, order: 'asc', nulls: 'last' },
        { name: 'id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: `"security_audit_log"."owned_by_organization_id" IS NOT NULL`,
        params: [],
      },
    });
    expect(indexes.get(USER_INDEX_NAME)).toEqual({
      columns: [
        { name: 'owned_by_user_id', order: 'asc', nulls: 'last' },
        { name: EFFECTIVE_AT_EXPRESSION, order: 'asc', nulls: 'last' },
        { name: 'id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: `"security_audit_log"."owned_by_user_id" IS NOT NULL`,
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
      ORG_INDEX_NAME,
      USER_INDEX_NAME,
      'IDX_security_audit_log_finding_occurred',
    ]);
  });

  it('links the generated snapshot to the previous migration and records both indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as {
      entries: {
        idx: number;
        version: string;
        when: number;
        tag: string;
        breakpoints: boolean;
      }[];
    };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(546);
    expect(entry.version).toBe('7');
    expect(entry.breakpoints).toBe(true);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0545_cli_sessions_v2_user_session_index');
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
    expect(currentSnapshot.tables['public.security_audit_log']?.indexes[ORG_INDEX_NAME]).toEqual({
      name: ORG_INDEX_NAME,
      columns: [
        { expression: 'owned_by_organization_id', isExpression: false, asc: true, nulls: 'last' },
        {
          expression: 'COALESCE("occurred_at", "created_at")',
          isExpression: true,
          asc: true,
          nulls: 'last',
        },
        { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: `"security_audit_log"."owned_by_organization_id" IS NOT NULL`,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(currentSnapshot.tables['public.security_audit_log']?.indexes[USER_INDEX_NAME]).toEqual({
      name: USER_INDEX_NAME,
      columns: [
        { expression: 'owned_by_user_id', isExpression: false, asc: true, nulls: 'last' },
        {
          expression: 'COALESCE("occurred_at", "created_at")',
          isExpression: true,
          asc: true,
          nulls: 'last',
        },
        { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: `"security_audit_log"."owned_by_user_id" IS NOT NULL`,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_INDEX_NAME}" ON "security_audit_log" USING btree ("owned_by_organization_id",COALESCE("occurred_at", "created_at"),"id") WHERE "security_audit_log"."owned_by_organization_id" IS NOT NULL;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${USER_INDEX_NAME}" ON "security_audit_log" USING btree ("owned_by_user_id",COALESCE("occurred_at", "created_at"),"id") WHERE "security_audit_log"."owned_by_user_id" IS NOT NULL;`,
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
      sql.indexOf(`CREATE INDEX CONCURRENTLY "${USER_INDEX_NAME}"`)
    );
  });

  it('matches the production audit report query that uses these indexes', () => {
    const root = path.join(__dirname, '..', '..', '..');
    const source = fs.readFileSync(
      path.join(root, 'apps/web/src/lib/security-agent/db/security-audit-report.ts'),
      'utf-8'
    );
    expect(source).toContain(
      'sql<string>`COALESCE(${security_audit_log.occurred_at}, ${security_audit_log.created_at})`'
    );
    expect(source).toContain('eq(security_audit_log.owned_by_user_id, owner.id)');
    expect(source).toContain('eq(security_audit_log.owned_by_organization_id, owner.id)');
    expect(source).toContain('.orderBy(asc(effectiveAt), asc(security_audit_log.id))');
    expect(source).toContain('.limit(SECURITY_AGENT_AUDIT_REPORT_MAX_EVENTS + 1)');
  });

  it('guards the single-query scan and per-transaction statement_timeout optimization', () => {
    const root = path.join(__dirname, '..', '..', '..');
    const source = fs.readFileSync(
      path.join(root, 'apps/web/src/lib/security-agent/db/security-audit-report.ts'),
      'utf-8'
    );
    expect(source).toContain(
      "import { and, asc, eq, gte, inArray, isNotNull, lt, lte, or, sql } from 'drizzle-orm';"
    );
    expect(source).toContain(
      "type SecurityAgentAuditReportFailureStage = 'data_through' | 'budget' | 'scan' | 'request';"
    );
    expect(source).toContain('appliedStatementTimeoutMs: number | null;');
    const functionBody = (startMarker: string, endMarker: string): string => {
      const start = source.indexOf(startMarker);
      const end = source.indexOf(endMarker, start + startMarker.length);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      return source.slice(start, end);
    };

    const createBudget = functionBody(
      'function createAuditReportBudget',
      'export const SecurityAgentAuditReportInputSchema'
    );
    expect(createBudget).toContain('appliedStatementTimeoutMs: null,');

    const assemble = functionBody(
      'async function assembleSecurityAgentAuditReport',
      'export function buildSecurityAgentAuditReportFromRows'
    );
    expect(assemble).toContain('const rows = await scanReportRows(');
    expect(assemble).toContain('params.onEventCount(rows.length);');
    expect(assemble).toContain('if (rows.length > SECURITY_AGENT_AUDIT_REPORT_MAX_EVENTS) {');
    expect(assemble).not.toMatch(/\bcountReportEvents\b/);
    expect(assemble).not.toMatch(/\bcount\s*\(/);
    expect(source).not.toMatch(/\bcountReportEvents\b/);
    expect(source).not.toMatch(/\bscanReportPage\b/);
    expect(source).not.toContain('AuditReportCursor');

    const scan = functionBody(
      'async function scanReportRows',
      'async function loadReportFindingCutoffStates'
    );
    expect(scan.match(/\.from\(security_audit_log\)/g)).toHaveLength(1);
    expect(scan).toContain('effective_at: effectiveAt,');
    expect(scan).toContain('.where(and(...baseReportConditions(owner, period)))');
    expect(scan).toContain('.orderBy(asc(effectiveAt), asc(security_audit_log.id))');
    expect(scan).toContain('.limit(SECURITY_AGENT_AUDIT_REPORT_MAX_EVENTS + 1)');
    expect(scan).not.toMatch(/\bwhile\b/);

    const runQuery = functionBody(
      'async function runAuditReportQuery',
      'async function getDatabaseNow'
    );
    expect(runQuery.match(/SET LOCAL statement_timeout/g)).toHaveLength(1);
    expect(runQuery).toContain(
      'if (budget.appliedStatementTimeoutMs === null || timeoutMs < budget.appliedStatementTimeoutMs) {'
    );
    expect(runQuery).toContain(
      "await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${timeoutMs}'`));"
    );
    expect(runQuery).toContain('budget.appliedStatementTimeoutMs = timeoutMs;');
    expect(runQuery).toContain('return await run();');
  });

  it('reduces structural report scan work and preserves ordered bounded results', () => {
    const rows: ReportAuditRow[] = [];
    for (let index = 0; index < 50000; index++) {
      rows.push({
        id: `other-${index.toString().padStart(5, '0')}`,
        owned_by_user_id: 'user-other',
        owned_by_organization_id: 'org-other',
        occurred_at: null,
        created_at: index,
      });
    }
    rows.push(
      {
        id: 'org-event-c',
        owned_by_user_id: null,
        owned_by_organization_id: 'org-target',
        occurred_at: null,
        created_at: 500,
      },
      {
        id: 'org-event-a',
        owned_by_user_id: null,
        owned_by_organization_id: 'org-target',
        occurred_at: 100,
        created_at: 900,
      },
      {
        id: 'org-event-b',
        owned_by_user_id: null,
        owned_by_organization_id: 'org-target',
        occurred_at: 300,
        created_at: 1000,
      },
      {
        id: 'user-event-b',
        owned_by_user_id: 'user-target',
        owned_by_organization_id: null,
        occurred_at: 400,
        created_at: 700,
      },
      {
        id: 'user-event-a',
        owned_by_user_id: 'user-target',
        owned_by_organization_id: null,
        occurred_at: 200,
        created_at: 800,
      }
    );

    const indexes = indexDefinitions(schema.security_audit_log);
    const cases = [
      {
        ownerField: 'owned_by_organization_id' as const,
        ownerId: 'org-target',
        expectedIds: ['org-event-a', 'org-event-b'],
      },
      {
        ownerField: 'owned_by_user_id' as const,
        ownerId: 'user-target',
        expectedIds: ['user-event-a', 'user-event-b'],
      },
    ];
    for (const { ownerField, ownerId, expectedIds } of cases) {
      const indexed = reportScanWork(indexes, rows, ownerField, ownerId, 0, 1000, 2);
      const unindexed = reportScanWork(new Map(), rows, ownerField, ownerId, 0, 1000, 2);

      expect(indexed.rows.map(row => row.id)).toEqual(expectedIds);
      expect(indexed.scannedRows).toBe(2);
      expect(indexed.sortWork).toBe(0);
      expect(indexed.total).toBeLessThan(unindexed.total / 1000);
    }

    const nonOwnerRows = rows.filter(
      row => row.owned_by_organization_id !== 'org-target' && row.owned_by_user_id !== 'user-target'
    );
    const orgWork = reportScanWork(
      indexes,
      rows,
      'owned_by_organization_id',
      'org-target',
      0,
      1000,
      2
    );
    expect(orgWork.scannedRows).toBeLessThan(nonOwnerRows.length);
    const nullOccurredRow = rows.find(row => row.id === 'org-event-c');
    if (!nullOccurredRow) throw new Error('missing null occurred_at fixture');
    expect(effectiveAt(nullOccurredRow)).toBe(500);

    const empty = reportScanWork(
      indexes,
      rows,
      'owned_by_organization_id',
      'missing-owner',
      0,
      1000,
      2
    );
    const emptyUnindexed = reportScanWork(
      new Map(),
      rows,
      'owned_by_organization_id',
      'missing-owner',
      0,
      1000,
      2
    );
    expect(empty.rows).toEqual([]);
    expect(empty.scannedRows).toBe(0);
    expect(empty.total).toBeLessThan(emptyUnindexed.total / 1000);
  });
});
