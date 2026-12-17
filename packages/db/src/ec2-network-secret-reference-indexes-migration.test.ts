/**
 * Guards the concurrent partial indexes for EC2 network secret retirement:
 * `IDX_cloud_agent_environment_vars_aws_ssm_parameter` on
 * `cloud_agent_environment_vars (substring(value from '<SSM parameter path>'))`
 * and `IDX_env_setup_runs_previous_aws_ssm_parameters` on
 * `cloud_agent_environment_setup_runs` (GIN over the normalized SSM parameter
 * paths in `data.previous_configuration.vars`). Like `migration-journal.test.ts`
 * this reads the generated files and schema definitions only, so it runs
 * without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0496_ec2_network_secret_reference_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const VARS_INDEX = 'IDX_cloud_agent_environment_vars_aws_ssm_parameter';
const RUNS_INDEX = 'IDX_env_setup_runs_previous_aws_ssm_parameters';
const PATH_PATTERN = '/kilo/[0-9a-f-]{36}/secrets/[0-9a-f-]{36}';
const SENTINEL =
  '/kilo/00000000-0000-0000-0000-000000000000/secrets/00000000-0000-0000-0000-000000000000';
const RUNS_PATH_PATTERN = `(?:.|\\n)*?(${PATH_PATTERN})`;
const RUNS_PATH_REPLACEMENT = ',"\\1"';
const RUNS_SNAPSHOT_EXPRESSION = `(('[' || substr(regexp_replace(regexp_replace(coalesce(("data" -> 'previous_configuration' -> 'vars')::text, '') || ' ${SENTINEL}', '${RUNS_PATH_PATTERN}', '${RUNS_PATH_REPLACEMENT}', 'g'), ',"${SENTINEL}"$', ''), 2) || ']')::jsonb)`;
const RUNS_QUERY_EXPRESSION = RUNS_SNAPSHOT_EXPRESSION.replace(
  '("data" ->',
  '("cloud_agent_environment_setup_runs"."data" ->'
);
const VARS_SNAPSHOT_EXPRESSION = `substring("value" from '${PATH_PATTERN}')`;
const VARS_QUERY_EXPRESSION = `substring("cloud_agent_environment_vars"."value" from '${PATH_PATTERN}')`;
const RUNS_WHERE = `jsonb_typeof("cloud_agent_environment_setup_runs"."data" -> 'previous_configuration') = 'object'`;
const VARS_WHERE = '"cloud_agent_environment_vars"."is_secret" = true';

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
          where: where ? dialect.sqlToQuery(where) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

describe('ec2 network secret reference indexes', () => {
  it('declares both partial indexes as concurrent expression indexes in the schema', () => {
    const vars = indexDefinitions(schema.cloud_agent_environment_vars);
    expect(vars.get(VARS_INDEX)).toEqual({
      columns: [VARS_QUERY_EXPRESSION],
      unique: false,
      concurrently: true,
      where: { sql: VARS_WHERE, params: [] },
    });
    expect(vars.get('IDX_cloud_agent_environment_vars_environment_id')).toEqual({
      columns: ['environment_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    const runs = indexDefinitions(schema.cloud_agent_environment_setup_runs);
    expect(runs.get(RUNS_INDEX)).toEqual({
      columns: [RUNS_QUERY_EXPRESSION],
      unique: false,
      concurrently: true,
      where: { sql: RUNS_WHERE, params: [] },
    });
    expect([...runs.keys()]).toEqual([
      RUNS_INDEX,
      'IDX_env_setup_runs_user_id',
      'IDX_env_setup_runs_org_id',
      'IDX_env_setup_runs_target',
      'IDX_env_setup_runs_published',
      'UQ_env_setup_runs_session',
      'UQ_env_setup_runs_draft',
      'UQ_env_setup_runs_open_target',
    ]);
  });

  it('extracts normalized SSM parameter paths from setup run revert snapshots', () => {
    const evaluate = (varsText: string): unknown => {
      const pattern = new RegExp(RUNS_PATH_PATTERN, 'g');
      const replacement = RUNS_PATH_REPLACEMENT.replace(/\\1/g, '$1');
      const extracted = `${varsText} ${SENTINEL}`.replace(pattern, replacement);
      const withoutSentinel = extracted.replace(new RegExp(`,"${SENTINEL}"$`), '');
      return JSON.parse(`[${withoutSentinel.slice(1)}]`);
    };
    const secret =
      '/kilo/0b7d1c9e-2f4a-4c8b-9e1d-3a5f7c9b1d2e/secrets/7c1e9a3b-5d2f-4e8a-9b1c-2d4f6a8c0e3c';
    const other =
      '/kilo/0b7d1c9e-2f4a-4c8b-9e1d-3a5f7c9b1d2e/secrets/7c1e9a3b-5d2f-4e8a-9b1c-2d4f6a8c0e4d';
    const snapshot = (vars: unknown[]) => JSON.stringify({ previous_configuration: { vars } });

    expect(evaluate('')).toEqual([]);
    expect(evaluate(snapshot([{ key: 'PLAIN', value: 'malformed {json' }]))).toEqual([]);
    expect(
      evaluate(
        snapshot([
          { key: 'PLAIN', value: 'plain text' },
          { key: 'SECRET', value: JSON.stringify({ aws: { parameter: secret, version: 1 } }) },
        ])
      )
    ).toEqual([secret]);
    expect(
      evaluate(
        snapshot([
          { key: 'ONE', value: JSON.stringify({ aws: { parameter: secret, version: 1 } }) },
          { key: 'TWO', value: JSON.stringify({ aws: { parameter: other, version: 2 } }) },
        ])
      )
    ).toEqual([secret, other]);
  });

  it('matches normalized SSM parameter paths exactly without substring scans', () => {
    const dialect = new PgDialect();
    const varsExpression = dialect.sqlToQuery(
      schema.awsSsmParameterPath(schema.cloud_agent_environment_vars.value)
    ).sql;
    const runsExpression = dialect.sqlToQuery(
      schema.awsSsmParametersInSetupRunPreviousVars(schema.cloud_agent_environment_setup_runs.data)
    ).sql;
    expect(varsExpression).toBe(VARS_QUERY_EXPRESSION);
    expect(runsExpression).toBe(RUNS_QUERY_EXPRESSION);
    expect(varsExpression).not.toMatch(/strpos/i);
    expect(runsExpression).not.toMatch(/strpos/i);
    expect(runsExpression).not.toMatch(/\bdata"?\s*::text/);
    expect(varsExpression).not.toMatch(/\bdata"?\s*::text/);
  });

  it('links the generated snapshot to the previous migration and records both indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(496);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0495_web_session_revoked_sessions_kilo_user_id_index');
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
      fs.readFileSync(path.join(migrationsDir, 'meta', '0496_snapshot.json'), 'utf-8')
    ) as {
      prevId: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(
      currentSnapshot.tables['public.cloud_agent_environment_vars']?.indexes[VARS_INDEX]
    ).toEqual({
      name: VARS_INDEX,
      columns: [
        { expression: VARS_SNAPSHOT_EXPRESSION, asc: true, isExpression: true, nulls: 'last' },
      ],
      isUnique: false,
      where: VARS_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(
      currentSnapshot.tables['public.cloud_agent_environment_setup_runs']?.indexes[RUNS_INDEX]
    ).toEqual({
      name: RUNS_INDEX,
      columns: [
        { expression: RUNS_SNAPSHOT_EXPRESSION, asc: true, isExpression: true, nulls: 'last' },
      ],
      isUnique: false,
      where: RUNS_WHERE,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${VARS_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${VARS_INDEX}" ON "cloud_agent_environment_vars" USING btree (${VARS_SNAPSHOT_EXPRESSION}) WHERE ${VARS_WHERE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${RUNS_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${RUNS_INDEX}" ON "cloud_agent_environment_setup_runs" USING gin (${RUNS_SNAPSHOT_EXPRESSION}) WHERE ${RUNS_WHERE};`,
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
});
