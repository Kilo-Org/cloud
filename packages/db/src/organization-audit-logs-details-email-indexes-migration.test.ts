/**
 * Guards the concurrent partial JSONB indexes used when anonymizing user
 * details in organization_audit_logs:
 * - `IDX_organization_audit_logs_details_email` on `(("details"->>'email'))`
 *   `WHERE "organization_audit_logs"."details"->>'email' IS NOT NULL`
 * - `IDX_organization_audit_logs_details_emails` on `(("details"->'emails'))`
 *   using gin `WHERE jsonb_typeof("organization_audit_logs"."details"->'emails') = 'array'`
 * The suite reads generated files and schema definitions only, so it runs
 * without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0512_organization_audit_logs_details_email_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const EMAIL_INDEX_NAME = 'IDX_organization_audit_logs_details_email';
const EMAILS_INDEX_NAME = 'IDX_organization_audit_logs_details_emails';

type DeclaredIndexColumn = {
  expression: string;
  isExpression: boolean;
  order: string;
  nulls: string;
};

type DeclaredIndex = {
  columns: DeclaredIndexColumn[];
  unique: boolean;
  concurrently: boolean | undefined;
  method: string;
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
          const isExpression = typeof columnName !== 'string';
          return {
            expression: isExpression
              ? dialect.sqlToQuery(column as SQL).sql
              : (columnName as string),
            isExpression,
            order: indexConfig?.order ?? 'asc',
            nulls: indexConfig?.nulls ?? 'last',
          };
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently,
        method: index.config.method ?? 'btree',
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
  details: { email?: string; emails?: string[]; other?: string } | null;
};

/**
 * Deterministic structural work model for the two softDeleteUser redaction
 * UPDATEs. The partial indexes narrow each update to candidate rows instead of
 * scanning the append-only table's full history.
 */
function redactionWork(
  indexes: Map<string, DeclaredIndex>,
  rows: AuditRow[],
  address: string
): { emailWork: number; emailsWork: number; total: number } {
  const emailIndex = [...indexes.values()].find(
    index =>
      index.concurrently === true &&
      index.method === 'btree' &&
      index.columns.length === 1 &&
      index.columns[0]?.isExpression === true &&
      index.columns[0].expression.includes(`"details"->>'email'`) &&
      index.where?.sql === `"organization_audit_logs"."details"->>'email' IS NOT NULL`
  );
  const emailsIndex = [...indexes.values()].find(
    index =>
      index.concurrently === true &&
      index.method === 'gin' &&
      index.columns.length === 1 &&
      index.columns[0]?.isExpression === true &&
      index.columns[0].expression.includes(`"details"->'emails'`) &&
      index.where?.sql === `jsonb_typeof("organization_audit_logs"."details"->'emails') = 'array'`
  );

  const emailRows = rows.filter(row => row.details?.email !== undefined);
  const emailMatches = emailRows.filter(row => row.details?.email === address);
  const arrayRows = rows.filter(row => Array.isArray(row.details?.emails));
  const emailArrayMatches = arrayRows.filter(row => row.details?.emails?.includes(address));

  const emailWork = emailIndex ? emailMatches.length + 1 : rows.length;
  const emailsWork = emailsIndex ? emailArrayMatches.length + 1 : rows.length;
  return { emailWork, emailsWork, total: emailWork + emailsWork };
}

describe('organization_audit_logs details email JSONB indexes', () => {
  it('declares the concurrent partial expression indexes', () => {
    const indexes = indexDefinitions(schema.organization_audit_logs);
    expect(indexes.get(EMAIL_INDEX_NAME)).toEqual({
      columns: [
        {
          expression: `("organization_audit_logs"."details"->>'email')`,
          isExpression: true,
          order: 'asc',
          nulls: 'last',
        },
      ],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: {
        sql: `"organization_audit_logs"."details"->>'email' IS NOT NULL`,
        params: [],
      },
    });
    expect(indexes.get(EMAILS_INDEX_NAME)).toEqual({
      columns: [
        {
          expression: `("organization_audit_logs"."details"->'emails')`,
          isExpression: true,
          order: 'asc',
          nulls: 'last',
        },
      ],
      unique: false,
      concurrently: true,
      method: 'gin',
      where: {
        sql: `jsonb_typeof("organization_audit_logs"."details"->'emails') = 'array'`,
        params: [],
      },
    });
  });

  it('keeps existing organization_audit_logs columns and indexes unchanged', () => {
    const indexes = indexDefinitions(schema.organization_audit_logs);
    expect([...indexes.keys()]).toEqual([
      'IDX_organization_audit_logs_organization_id',
      'IDX_organization_audit_logs_action',
      'IDX_organization_audit_logs_actor_id',
      'IDX_organization_audit_logs_created_at',
      EMAIL_INDEX_NAME,
      EMAILS_INDEX_NAME,
    ]);
    const tableConfig = getTableConfig(schema.organization_audit_logs);
    expect(tableConfig.columns.map(column => column.name)).toEqual([
      'id',
      'action',
      'actor_id',
      'actor_email',
      'actor_name',
      'organization_id',
      'message',
      'details',
      'created_at',
    ]);
  });

  it('links the generated snapshot to the previous migration and records both indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(512);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0511_blocked_openai_identities');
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
    const indexes = currentSnapshot.tables['public.organization_audit_logs']?.indexes;
    expect(indexes?.[EMAIL_INDEX_NAME]).toEqual({
      name: EMAIL_INDEX_NAME,
      columns: [
        { expression: `("details"->>'email')`, isExpression: true, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: `"organization_audit_logs"."details"->>'email' IS NOT NULL`,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(indexes?.[EMAILS_INDEX_NAME]).toEqual({
      name: EMAILS_INDEX_NAME,
      columns: [
        { expression: `("details"->'emails')`, isExpression: true, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: `jsonb_typeof("organization_audit_logs"."details"->'emails') = 'array'`,
      concurrently: true,
      method: 'gin',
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${EMAIL_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${EMAIL_INDEX_NAME}" ON "organization_audit_logs" USING btree (("details"->>'email')) WHERE "organization_audit_logs"."details"->>'email' IS NOT NULL;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${EMAILS_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${EMAILS_INDEX_NAME}" ON "organization_audit_logs" USING gin (("details"->'emails')) WHERE jsonb_typeof("organization_audit_logs"."details"->'emails') = 'array';`,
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
  });

  it('matches the production softDeleteUser redaction predicates', () => {
    const root = path.join(__dirname, '..', '..', '..');
    const source = fs.readFileSync(path.join(root, 'apps/web/src/lib/user/index.ts'), 'utf-8');
    expect(source).toContain(
      ".where(eq(sql`${organization_audit_logs.details}->>'email'`, address))"
    );
    expect(source).toContain(
      "WHERE jsonb_typeof(${organization_audit_logs.details}->'emails') = 'array'"
    );
    expect(source).toContain("AND ${organization_audit_logs.details}->'emails' ? ${address}::text");
  });

  it('reduces structural redaction work by excluding non-matching audit history', () => {
    const address = 'deleted@example.com';
    const rows: AuditRow[] = [];
    for (let i = 0; i < 10000; i++) {
      rows.push({ details: i % 2 === 0 ? null : { other: `event-${i}` } });
    }
    for (let i = 0; i < 2; i++) {
      rows.push({ details: { email: address } });
    }
    for (let i = 0; i < 3; i++) {
      rows.push({ details: { emails: [address, `other-${i}@example.com`] } });
    }

    const indexes = indexDefinitions(schema.organization_audit_logs);
    const indexed = redactionWork(indexes, rows, address);
    const unindexed = redactionWork(new Map(), rows, address);

    expect(indexes.get(EMAIL_INDEX_NAME)?.concurrently).toBe(true);
    expect(indexes.get(EMAILS_INDEX_NAME)?.concurrently).toBe(true);
    expect(indexed.emailWork).toBe(3);
    expect(indexed.emailsWork).toBe(4);
    expect(indexed.total).toBe(7);
    expect(unindexed.total).toBe(rows.length * 2);
    expect(indexed.total).toBeLessThan(unindexed.total / 1000);
  });
});
