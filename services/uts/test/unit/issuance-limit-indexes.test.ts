import { readFile } from 'node:fs/promises';
import { URL, fileURLToPath } from 'node:url';
import type pg from 'pg';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { MigrationStateError, type Migration, applyMigrations } from '../../scripts/migrator';
import {
  authorizationCodes,
  deviceCodes,
  refreshGrants,
  thirdPartyGrantFamilies,
} from '../../src/db/schema';

const dialect = new PgDialect();

function indexDefinitions(table: PgTable) {
  return new Map(
    getTableConfig(table).indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name,
        {
          method: index.config.method,
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            return typeof name === 'string' ? name : null;
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where === undefined ? null : dialect.sqlToQuery(where).sql,
        },
      ];
    })
  );
}

describe('issuance limit index declarations', () => {
  it('declares concurrent per-account indexes for code and grant issuance limits', () => {
    const authorizationCodeIndexes = indexDefinitions(authorizationCodes);
    expect(authorizationCodeIndexes.get('authorization_codes_account_expires_idx')).toEqual({
      method: 'btree',
      columns: ['account_id', 'expires_at'],
      unique: false,
      concurrently: true,
      where: null,
    });
    const deviceCodeIndexes = indexDefinitions(deviceCodes);
    expect(deviceCodeIndexes.get('device_codes_account_approved_idx')).toEqual({
      method: 'btree',
      columns: ['account_id', 'approved_at'],
      unique: false,
      concurrently: true,
      where: '(approved_at IS NOT NULL)',
    });
    const grantIndexes = indexDefinitions(refreshGrants);
    expect(grantIndexes.get('refresh_grants_account_revoked_idx')).toEqual({
      method: 'btree',
      columns: ['account_id', 'revoked_at'],
      unique: false,
      concurrently: true,
      where: '((parent_grant_id IS NULL) AND (revoked_at IS NOT NULL))',
    });
    const familyIndexes = indexDefinitions(thirdPartyGrantFamilies);
    expect(familyIndexes.get('third_party_grant_families_account_revoked_idx')).toEqual({
      method: 'btree',
      columns: ['account_id', 'revoked_at'],
      unique: false,
      concurrently: true,
      where: '(revoked_at IS NOT NULL)',
    });
  });

  it('ships only concurrent index builds in the registered Drizzle migration', async () => {
    const journal = JSON.parse(
      await readFile(
        fileURLToPath(new URL('../../drizzle/meta/_journal.json', import.meta.url)),
        'utf8'
      )
    ) as {
      entries: {
        idx: number;
        version: string;
        when: number;
        tag: string;
        breakpoints: boolean;
      }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 97);
    expect(entry).toEqual({
      idx: 97,
      version: '7',
      when: 1797520000000,
      tag: '0097_issuance_limit_indexes',
      breakpoints: true,
    });
    expect(entry?.when).toBeGreaterThan(1797515000000);

    const sql = await readFile(
      fileURLToPath(new URL('../../drizzle/0097_issuance_limit_indexes.sql', import.meta.url)),
      'utf8'
    );
    const statements = sql.split('--> statement-breakpoint').map(statement => statement.trim());
    expect(statements).toEqual([
      'CREATE INDEX CONCURRENTLY "authorization_codes_account_expires_idx" ON "uts"."authorization_codes" USING btree ("account_id","expires_at");',
      'CREATE INDEX CONCURRENTLY "device_codes_account_approved_idx" ON "uts"."device_codes" USING btree ("account_id","approved_at") WHERE (approved_at IS NOT NULL);',
      'CREATE INDEX CONCURRENTLY "refresh_grants_account_revoked_idx" ON "uts"."refresh_grants" USING btree ("account_id","revoked_at") WHERE ((parent_grant_id IS NULL) AND (revoked_at IS NOT NULL));',
      'CREATE INDEX CONCURRENTLY "third_party_grant_families_account_revoked_idx" ON "uts"."third_party_grant_families" USING btree ("account_id","revoked_at") WHERE (revoked_at IS NOT NULL);',
    ]);
    expect(sql).not.toMatch(/IF NOT EXISTS/i);
    expect(sql).not.toMatch(/\b(BEGIN|COMMIT|ROLLBACK|START|END)\b/i);
  });
});

type RecordedQuery = { text: string; params: readonly unknown[] | undefined };

function recordingClient(indexStates: Record<string, boolean>, failOn?: string) {
  const queries: RecordedQuery[] = [];
  const applied = new Map<string, string>();
  const client = {
    query: async (input: string | { text: string }, params?: readonly unknown[]) => {
      const text = typeof input === 'string' ? input : input.text;
      queries.push({ text, params });
      if (failOn !== undefined && text.startsWith(failOn)) {
        throw new Error(`failed: ${failOn}`);
      }
      if (text.startsWith('SELECT i.indisvalid')) {
        const name = params?.[1];
        if (typeof name === 'string' && name in indexStates) {
          return { rows: [{ valid: indexStates[name], schema: 'uts' }] };
        }
        return { rows: [] };
      }
      if (text.includes("to_regclass('uts_migrations.applied')")) {
        return { rows: [{ present: true }] };
      }
      if (text.startsWith('SELECT name, checksum FROM uts_migrations.applied')) {
        return {
          rows: [...applied]
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([name, checksum]) => ({ name, checksum })),
        };
      }
      if (text.startsWith('INSERT INTO uts_migrations.applied')) {
        const [name, checksum] = params ?? [];
        if (typeof name === 'string' && typeof checksum === 'string') {
          applied.set(name, checksum);
        }
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
  return { client: client as unknown as pg.Client, queries };
}

describe('concurrent Drizzle migrations', () => {
  const indexStatements = [
    'CREATE INDEX CONCURRENTLY "valid_idx" ON "uts"."authorization_codes" USING btree ("account_id");',
    'CREATE INDEX CONCURRENTLY "invalid_idx" ON "uts"."device_codes" USING btree ("account_id");',
    'CREATE UNIQUE INDEX CONCURRENTLY "missing_idx" ON "uts"."refresh_grants" USING btree ("account_id");',
  ];

  it('runs concurrent index builds outside a transaction, skips valid indexes and replaces invalid ones', async () => {
    const migration: Migration = {
      name: 'drizzle/0097_test.sql',
      sql: indexStatements.join('--> statement-breakpoint\n'),
      checksum: 'c',
    };
    const { client, queries } = recordingClient({ valid_idx: true, invalid_idx: false });

    expect(await applyMigrations(client, [migration])).toEqual({
      applied: [migration.name],
      alreadyApplied: [],
    });

    const texts = queries.map(({ text }) => text);
    const creates = texts.filter(text => text.startsWith('CREATE'));
    expect(creates).toEqual(indexStatements.slice(1));
    const drops = texts.filter(text => text.startsWith('DROP INDEX CONCURRENTLY'));
    expect(drops).toEqual(['DROP INDEX CONCURRENTLY IF EXISTS "uts"."invalid_idx"']);
    expect(texts).not.toContain('BEGIN');
    expect(texts).not.toContain('COMMIT');

    const setRole = texts.indexOf('SET ROLE uts_owner');
    const statementTimeout = texts.indexOf('SET statement_timeout = 0');
    const lockTimeout = texts.indexOf('SET lock_timeout = 0');
    const resetRole = texts.indexOf('RESET ROLE');
    const resetLockTimeout = texts.indexOf('RESET lock_timeout');
    const resetStatementTimeout = texts.indexOf('RESET statement_timeout');
    const recorded = texts.findIndex(text => text.startsWith('INSERT INTO uts_migrations.applied'));
    const lastCreate = texts.findLastIndex(text => text.startsWith('CREATE'));

    expect(setRole).toBeGreaterThanOrEqual(0);
    expect(statementTimeout).toBeGreaterThan(setRole);
    expect(lockTimeout).toBeGreaterThan(statementTimeout);
    expect(resetRole).toBeGreaterThan(lastCreate);
    expect(resetLockTimeout).toBeGreaterThan(resetRole);
    expect(resetStatementTimeout).toBeGreaterThan(resetLockTimeout);
    expect(recorded).toBeGreaterThan(resetStatementTimeout);
  });

  it('rejects migrations that mix concurrent index builds with other statements', async () => {
    const migration: Migration = {
      name: 'drizzle/0098_mixed.sql',
      sql: `${indexStatements[0]}--> statement-breakpoint
ALTER TABLE "uts"."refresh_grants" ADD COLUMN "extra" integer;`,
      checksum: 'm',
    };
    const { client, queries } = recordingClient({});
    await expect(applyMigrations(client, [migration])).rejects.toThrow(
      new MigrationStateError(
        'Drizzle migrations may not mix concurrent index builds with other statements'
      )
    );
    expect(queries.map(({ text }) => text)).not.toContain('SET ROLE uts_owner');
    expect(queries.map(({ text }) => text)).not.toContain('BEGIN');
  });

  it('continues rejecting explicit transaction control in Drizzle migrations', async () => {
    const migration: Migration = {
      name: 'drizzle/0099_transaction.sql',
      sql: `${indexStatements[0]}--> statement-breakpoint
COMMIT;`,
      checksum: 't',
    };
    const { client, queries } = recordingClient({});
    await expect(applyMigrations(client, [migration])).rejects.toThrow(
      new MigrationStateError('Drizzle migrations may not control transactions')
    );
    expect(queries.map(({ text }) => text)).not.toContain('SET ROLE uts_owner');
  });

  it('restores the role and timeout settings when a concurrent index build fails', async () => {
    const migration: Migration = {
      name: 'drizzle/0099_failing_index.sql',
      sql: indexStatements[0],
      checksum: 'f',
    };
    const { client, queries } = recordingClient({}, 'CREATE INDEX CONCURRENTLY "valid_idx"');
    await expect(applyMigrations(client, [migration])).rejects.toThrow(
      'failed: CREATE INDEX CONCURRENTLY "valid_idx"'
    );
    const texts = queries.map(({ text }) => text);
    expect(texts).toContain('SET ROLE uts_owner');
    expect(texts).toContain('RESET ROLE');
    expect(texts).toContain('RESET lock_timeout');
    expect(texts).toContain('RESET statement_timeout');
    expect(texts).not.toContain('BEGIN');
    expect(
      texts.find(text => text.startsWith('INSERT INTO uts_migrations.applied'))
    ).toBeUndefined();
  });

  it('keeps transactional Drizzle migrations inside BEGIN and COMMIT', async () => {
    const migration: Migration = {
      name: 'drizzle/0098_transactional.sql',
      sql: `CREATE TABLE uts.fixture (id integer);--> statement-breakpoint
GRANT SELECT ON uts.fixture TO uts_app;`,
      checksum: 'x',
    };
    const { client, queries } = recordingClient({});
    expect(await applyMigrations(client, [migration])).toEqual({
      applied: [migration.name],
      alreadyApplied: [],
    });
    const texts = queries.map(({ text }) => text);
    expect(texts).toContain('BEGIN');
    expect(texts).toContain('SET LOCAL ROLE uts_owner');
    expect(texts).toContain('CREATE TABLE uts.fixture (id integer);');
    expect(texts).toContain('GRANT SELECT ON uts.fixture TO uts_app;');
    expect(texts).toContain('COMMIT');
    expect(texts).not.toContain('SET ROLE uts_owner');
    expect(texts).not.toContain('SET statement_timeout = 0');
    expect(texts).not.toContain('SET lock_timeout = 0');
  });
});
