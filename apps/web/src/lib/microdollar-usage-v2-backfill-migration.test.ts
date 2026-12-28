import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { sql } from 'drizzle-orm';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';

const MIGRATION_PATH = resolve(
  __dirname,
  '../../../../packages/db/src/migrations/0557_usage_v2_backfill.sql'
);
const ORGANIZATION_INDEX = 'IDX_microdollar_usage_v2_org_created_at';
const MISSING_INDEX_MESSAGE =
  'Missing valid v2 organization UUID index; check attribution before retiring organization_id';
const UUID_ONLY_ROWS_MESSAGE =
  'Resolve UUID-only microdollar_usage_v2 rows before retiring organization_id';

type MigrationStatement = {
  text: string;
  kind: 'sql' | 'commit' | 'begin';
};

type Migration = {
  statements: MigrationStatement[];
  transactions: string[][];
};

function firstKeyword(statement: string): string {
  return (
    statement
      .replace(/^--.*$/gm, '')
      .trim()
      .split(/\s+/)[0]
      ?.replace(/;$/, '')
      .toUpperCase() ?? ''
  );
}

function parseMigration(text: string): Migration {
  const statements = text
    .split('--> statement-breakpoint')
    .map(raw => raw.trim())
    .filter(Boolean)
    .map((statementText): MigrationStatement => {
      const keyword = firstKeyword(statementText);
      if (keyword === 'COMMIT') return { text: statementText, kind: 'commit' };
      if (keyword === 'BEGIN') return { text: statementText, kind: 'begin' };
      return { text: statementText, kind: 'sql' };
    });

  const transactions: string[][] = [];
  let current: string[] = [];
  for (const statement of statements) {
    if (statement.kind === 'commit') {
      transactions.push(current);
      current = [];
      continue;
    }
    if (statement.kind === 'begin') {
      if (current.length > 0) throw new Error('BEGIN inside an unterminated transaction');
      continue;
    }
    current.push(statement.text);
  }
  if (current.length > 0) throw new Error('Migration ended inside an unterminated transaction');

  return { statements, transactions };
}

const migration = parseMigration(readFileSync(MIGRATION_PATH, 'utf8'));

async function runStatements(tx: DrizzleTransaction, statements: string[]): Promise<void> {
  for (const statement of statements) {
    await tx.execute(sql.raw(statement));
  }
}

async function restoreOrganizationColumn(tx: DrizzleTransaction): Promise<void> {
  await tx.execute(sql`
    ALTER TABLE public.microdollar_usage_v2
    ADD COLUMN "organization_id" uuid
  `);
}

async function createValidOrganizationIndex(tx: DrizzleTransaction): Promise<void> {
  await tx.execute(sql`
    CREATE INDEX ${sql.identifier(ORGANIZATION_INDEX)}
    ON public.microdollar_usage_v2 USING btree ("organization_id", "created_at")
    WHERE "organization_id" IS NOT NULL
  `);
}

async function organizationColumnExists(tx: DrizzleTransaction): Promise<boolean> {
  const { rows } = await tx.execute<{ present: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM pg_attribute
      WHERE attrelid = 'public.microdollar_usage_v2'::regclass
        AND attname = 'organization_id'
        AND NOT attisdropped
    ) AS present
  `);
  return rows[0]?.present === true;
}

async function organizationIndexExists(tx: DrizzleTransaction): Promise<boolean> {
  const { rows } = await tx.execute<{ present: boolean }>(sql`
    SELECT to_regclass('public."IDX_microdollar_usage_v2_org_created_at"') IS NOT NULL AS present
  `);
  return rows[0]?.present === true;
}

async function insertUsageRow(
  tx: DrizzleTransaction,
  values: {
    id: string;
    createdAt: string;
    organizationId: string | null;
    organizationNumericId: number | null;
  }
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO public.microdollar_usage_v2 (
      id,
      created_at,
      cost,
      input_tokens,
      output_tokens,
      cache_write_tokens,
      cache_hit_tokens,
      organization_id,
      organization_numeric_id
    ) VALUES (
      ${values.id}::uuid,
      ${values.createdAt}::timestamptz,
      1,
      1,
      1,
      1,
      1,
      ${values.organizationId}::uuid,
      ${values.organizationNumericId}::integer
    )
  `);
}

function findRaiseError(error: unknown): { code: string; message: string } {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth++) {
    const candidate = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (candidate.code === 'P0001') {
      return {
        code: candidate.code,
        message: typeof candidate.message === 'string' ? candidate.message : '',
      };
    }
    current = candidate.cause;
  }
  throw error;
}

async function expectDropGuardRejected(
  tx: DrizzleTransaction,
  expectedMessage: string
): Promise<void> {
  const guardTransaction = migration.transactions[1];
  if (!guardTransaction) throw new Error('Migration has no drop-guard transaction');

  let caught: unknown;
  try {
    await tx.transaction(async savepoint => {
      await runStatements(savepoint, guardTransaction);
    });
  } catch (error) {
    caught = error;
  }

  if (caught === undefined) {
    throw new Error('Expected the drop-guard transaction to be rejected');
  }
  const pgError = findRaiseError(caught);
  expect(pgError.code).toBe('P0001');
  expect(pgError.message).toContain(expectedMessage);
}

describe('0557 usage v2 backfill migration', () => {
  it('isolates the busy-table DDL and keeps lock_timeout inside the drop-guard transaction', () => {
    expect(migration.statements.map(statement => statement.kind)).toEqual([
      'sql',
      'commit',
      'begin',
      'sql',
      'sql',
      'commit',
      'begin',
    ]);
    expect(migration.transactions).toHaveLength(2);
    expect(migration.transactions[0]).toHaveLength(1);
    expect(firstKeyword(migration.transactions[0]?.[0] ?? '')).toBe('DO');
    expect(migration.transactions[1]).toHaveLength(2);
    expect(migration.transactions[1]?.[0]).toMatch(/^SET LOCAL lock_timeout = '250ms';?$/);
    expect(migration.transactions[1]?.[1]).toContain('DROP COLUMN "organization_id"');
    expect(migration.statements.at(-1)?.text.trim()).toMatch(/^BEGIN;?$/);
  });

  it('refuses to drop organization_id while UUID-only rows remain and preserves column and index', async () => {
    const rollback = new Error('rollback UUID-only guard check');
    await expect(
      db.transaction(async tx => {
        await restoreOrganizationColumn(tx);
        await createValidOrganizationIndex(tx);
        const rowId = randomUUID();
        await insertUsageRow(tx, {
          id: rowId,
          createdAt: '2025-06-01 00:00:00+00',
          organizationId: randomUUID(),
          organizationNumericId: null,
        });

        await expectDropGuardRejected(tx, UUID_ONLY_ROWS_MESSAGE);

        expect(await organizationColumnExists(tx)).toBe(true);
        expect(await organizationIndexExists(tx)).toBe(true);
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });

  it('refuses to retire organization_id when the organization UUID index is missing or invalid', async () => {
    const rollback = new Error('rollback missing/invalid index guard check');
    await expect(
      db.transaction(async tx => {
        await restoreOrganizationColumn(tx);
        expect(await organizationIndexExists(tx)).toBe(false);

        await expectDropGuardRejected(tx, MISSING_INDEX_MESSAGE);
        expect(await organizationColumnExists(tx)).toBe(true);

        await tx.execute(sql`
          CREATE INDEX ${sql.identifier(ORGANIZATION_INDEX)}
          ON ONLY public.microdollar_usage_v2 USING btree ("organization_id", "created_at")
          WHERE "organization_id" IS NOT NULL
        `);
        const { rows } = await tx.execute<{ valid: boolean }>(sql`
          SELECT i.indisvalid AS valid
          FROM pg_index i
          JOIN pg_class c ON c.oid = i.indexrelid
          WHERE i.indrelid = 'public.microdollar_usage_v2'::regclass
            AND c.relname = ${ORGANIZATION_INDEX}
        `);
        expect(rows).toEqual([{ valid: false }]);

        await expectDropGuardRejected(tx, MISSING_INDEX_MESSAGE);
        expect(await organizationColumnExists(tx)).toBe(true);
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });

  it('drops the organization column and index while preserving all usage rows when it is safe', async () => {
    const rollback = new Error('rollback safe-drop check');
    await expect(
      db.transaction(async tx => {
        await restoreOrganizationColumn(tx);
        await createValidOrganizationIndex(tx);
        const attributedId = randomUUID();
        const personalId = randomUUID();
        const numericOnlyId = randomUUID();
        await insertUsageRow(tx, {
          id: attributedId,
          createdAt: '2025-06-01 00:00:00+00',
          organizationId: randomUUID(),
          organizationNumericId: 101,
        });
        await insertUsageRow(tx, {
          id: personalId,
          createdAt: '2025-06-02 00:00:00+00',
          organizationId: null,
          organizationNumericId: null,
        });
        await insertUsageRow(tx, {
          id: numericOnlyId,
          createdAt: '2025-06-03 00:00:00+00',
          organizationId: null,
          organizationNumericId: 202,
        });

        for (const transaction of migration.transactions) {
          await runStatements(tx, transaction);
        }

        expect(await organizationColumnExists(tx)).toBe(false);
        expect(await organizationIndexExists(tx)).toBe(false);

        const { rows } = await tx.execute<{
          id: string;
          organization_numeric_id: number | null;
        }>(sql`
          SELECT id::text, organization_numeric_id
          FROM public.microdollar_usage_v2
          WHERE id IN (${attributedId}::uuid, ${personalId}::uuid, ${numericOnlyId}::uuid)
          ORDER BY created_at
        `);
        expect(rows).toEqual([
          {
            id: attributedId,
            organization_numeric_id: 101,
          },
          {
            id: personalId,
            organization_numeric_id: null,
          },
          {
            id: numericOnlyId,
            organization_numeric_id: 202,
          },
        ]);
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });

  it('retries both transactions as a no-op without an AccessExclusiveLock on an already-migrated schema', async () => {
    const rollback = new Error('rollback retry check');
    await expect(
      db.transaction(async tx => {
        const { rows: preconditions } = await tx.execute<{
          backfill_present: boolean;
          organization_column_present: boolean;
        }>(sql`
          SELECT
            to_regclass('public.microdollar_usage_v2_backfill') IS NOT NULL
              AS backfill_present,
            EXISTS (
              SELECT 1 FROM pg_attribute
              WHERE attrelid = 'public.microdollar_usage_v2'::regclass
                AND attname = 'organization_id'
                AND NOT attisdropped
            ) AS organization_column_present
        `);
        expect(preconditions).toEqual([
          { backfill_present: true, organization_column_present: false },
        ]);

        for (const transaction of migration.transactions) {
          await runStatements(tx, transaction);
        }

        const { rows: exclusiveLocks } = await tx.execute<{ mode: string }>(sql`
          SELECT mode
          FROM pg_locks
          WHERE pid = pg_backend_pid()
            AND relation = 'public.microdollar_usage_v2'::regclass
            AND mode = 'AccessExclusiveLock'
        `);
        expect(exclusiveLocks).toEqual([]);
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });
});
