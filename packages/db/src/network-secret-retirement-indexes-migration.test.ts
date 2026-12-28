/**
 * Guards the partial concurrent expression indexes backing EC2 network secret
 * retirement. Like `migration-journal.test.ts` this reads generated files and
 * schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0600_environment_network_secret_retirement_indexes';
const VAR_INDEX = 'IDX_cloud_agent_environment_vars_aws_parameter';
const RUN_INDEX = 'IDX_env_setup_runs_previous_config_aws_parameters';

function indexDefinitions(table: PgTable) {
  const dialect = new PgDialect();
  return new Map(
    getTableConfig(table).indexes.map(index => {
      const name = index.config.name;
      if (!name) throw new Error('index is missing a name');
      return [
        name,
        {
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            return typeof name === 'string'
              ? name
              : dialect.sqlToQuery(column as SQL).sql.toLowerCase();
          }),
          concurrently: index.config.concurrently,
          where: index.config.where
            ? dialect.sqlToQuery(index.config.where).sql.toLowerCase()
            : null,
        },
      ];
    })
  );
}

type VarRow = { isSecret: boolean; delivery: 'env' | 'network'; value: string };
type RunRow = { hasPreviousConfiguration: boolean; vars: { isSecret: boolean; value: string }[] };

const PARAMETER_PATH = String.raw`/kilo/[0-9a-f-]{36}/secrets/[0-9a-f-]{36}`;

/**
 * Mirrors the indexed expression: it extracts exact parameter paths from each
 * secret value string whether the value is a bare path or a JSON-encoded AWS
 * envelope, without parsing surrounding quotes.
 */
function extractRunParameters(value: string): string[] {
  return value.match(new RegExp(PARAMETER_PATH, 'g')) ?? [];
}

/**
 * Models the structural work of retiring one parameter. Without both partial
 * expression indexes the owner's rows are scanned and decoded in full; with
 * them only matching rows are read.
 */
type RetirementIndexes = ReturnType<typeof indexDefinitions>;

function planRetirementWork(
  indexes: { vars: RetirementIndexes; runs: RetirementIndexes },
  vars: VarRow[],
  runs: RunRow[],
  parameter: string
) {
  const varsWhere = indexes.vars.get(VAR_INDEX)?.where ?? null;
  const runsWhere = indexes.runs.get(RUN_INDEX)?.where ?? null;
  const varsIndexed =
    varsWhere !== null &&
    varsWhere.includes('"is_secret" = true') &&
    varsWhere.includes('"delivery" = \'network\'') &&
    varsWhere.includes('substring(') &&
    varsWhere.includes('is not null');
  const runsIndexed =
    runsWhere !== null &&
    runsWhere.includes("->>'previous_configuration' is not null") &&
    runsWhere.includes('jsonb_typeof(') &&
    runsWhere.includes("= 'array'");
  const matchedVars = vars.filter(
    row =>
      row.isSecret && row.delivery === 'network' && row.value.includes(`"parameter":"${parameter}"`)
  );
  const matchedRuns = runs.filter(
    row =>
      row.hasPreviousConfiguration &&
      row.vars.some(
        variable => variable.isSecret && extractRunParameters(variable.value).includes(parameter)
      )
  );
  return {
    scannedVars: varsIndexed ? matchedVars.length : vars.length,
    scannedRuns: runsIndexed ? matchedRuns.length : runs.length,
  };
}

describe('EC2 network secret retirement indexes', () => {
  it('declares indexed expressions and partial predicates matching the queries', () => {
    const varIndexes = indexDefinitions(schema.cloud_agent_environment_vars);
    const runIndexes = indexDefinitions(schema.cloud_agent_environment_setup_runs);
    const varIndex = varIndexes.get(VAR_INDEX);
    const runIndex = runIndexes.get(RUN_INDEX);
    expect(varIndex).toBeDefined();
    expect(runIndex).toBeDefined();
    if (!varIndex || !runIndex) throw new Error('missing retirement indexes');

    expect(varIndex.concurrently).toBe(true);
    expect(varIndex.columns).toHaveLength(1);
    expect(varIndex.columns[0]).toContain('substring(');
    expect(varIndex.columns[0]).toContain('[0-9a-f-]{36}');
    expect(varIndex.where).toContain('"is_secret" = true');
    expect(varIndex.where).toContain('"delivery" = \'network\'');
    expect(varIndex.where).toContain('substring(');
    expect(varIndex.where).toContain('is not null');
    expect(varIndex.where).not.toContain('strpos');
    expect(varIndex.where).not.toContain('::json');

    expect(runIndex.concurrently).toBe(true);
    expect(runIndex.columns).toHaveLength(1);
    expect(runIndex.columns[0]).toContain('jsonb_path_query_array(');
    expect(runIndex.columns[0]).toContain('@.issecret == true');
    expect(runIndex.columns[0]).not.toContain('@.delivery');
    expect(runIndex.columns[0]).toContain('regexp_replace(');
    expect(runIndex.columns[0]).toContain('string_to_array(');
    expect(runIndex.columns[0]).toContain('array_remove(');
    expect(runIndex.columns[0]).toContain('chr(1)');
    expect(runIndex.columns[0]).toContain(`(${PARAMETER_PATH})`);
    expect(runIndex.columns[0]).not.toContain('[^"]*');
    expect(runIndex.columns[0]).toContain('[0-9a-f-]');
    expect(runIndex.where).toContain('"data"->>\'previous_configuration\' is not null');
    expect(runIndex.where).toContain('jsonb_typeof(');
    expect(runIndex.where).toContain("= 'array'");
    expect(runIndex.where).not.toContain('strpos');
  });

  it('reads only matching owner rows instead of scanning full payloads', () => {
    const parameter = `/kilo/${'a'.repeat(36)}/secrets/${'b'.repeat(36)}`;
    const vars: VarRow[] = Array.from({ length: 6 }, (_, index) => ({
      isSecret: true,
      delivery: 'network',
      value:
        index === 3
          ? JSON.stringify({ aws: { installation: 'a'.repeat(36), parameter, version: 1 } })
          : JSON.stringify({ network: { encryptedData: 'x'.repeat(200) } }),
    }));
    const runs: RunRow[] = Array.from({ length: 6 }, (_, index) => ({
      hasPreviousConfiguration: true,
      vars: Array.from({ length: 8 }, (__, position) => ({
        isSecret: true,
        value:
          index === 4 && position === 0
            ? 'secret value with an odd " quote'
            : index === 4 && position === 2
              ? JSON.stringify({
                  key: 'NPM_TOKEN',
                  value: JSON.stringify({ aws: { parameter, version: 1 } }),
                  isSecret: true,
                })
              : JSON.stringify({ network: { encryptedData: 'y'.repeat(200) } }),
      })),
    }));
    const indexes = {
      vars: indexDefinitions(schema.cloud_agent_environment_vars),
      runs: indexDefinitions(schema.cloud_agent_environment_setup_runs),
    };
    expect(planRetirementWork(indexes, vars, runs, parameter)).toEqual({
      scannedVars: 1,
      scannedRuns: 1,
    });
  });

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = fs.readFileSync(
      path.join(__dirname, 'migrations', `${MIGRATION_TAG}.sql`),
      'utf-8'
    );
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toHaveLength(10);
    expect(tokens[0]).toBe('COMMIT;');
    expect(tokens[1]).toBe('SET statement_timeout = 0;');
    expect(tokens[2]).toBe('SET lock_timeout = 0;');
    expect(tokens[3]).toBe(`DROP INDEX CONCURRENTLY IF EXISTS "${RUN_INDEX}";`);
    expect(tokens[4]).toMatch(
      new RegExp(
        `^CREATE INDEX CONCURRENTLY "${RUN_INDEX}" ON "cloud_agent_environment_setup_runs" USING gin \\(array_remove\\(string_to_array\\(regexp_replace\\(`
      )
    );
    expect(tokens[4]).toContain(
      `WHERE "cloud_agent_environment_setup_runs"."data"->>'previous_configuration' IS NOT NULL AND jsonb_typeof("cloud_agent_environment_setup_runs"."data"->'previous_configuration'->'vars') = 'array'`
    );
    expect(tokens[5]).toBe(`DROP INDEX CONCURRENTLY IF EXISTS "${VAR_INDEX}";`);
    expect(tokens[6]).toMatch(
      new RegExp(
        `^CREATE INDEX CONCURRENTLY "${VAR_INDEX}" ON "cloud_agent_environment_vars" USING btree \\(substring\\("value" FROM`
      )
    );
    expect(tokens[6]).toContain(
      `WHERE "cloud_agent_environment_vars"."is_secret" = true AND "cloud_agent_environment_vars"."delivery" = 'network'`
    );
    expect(tokens[7]).toBe('RESET lock_timeout;');
    expect(tokens[8]).toBe('RESET statement_timeout;');
    expect(tokens[9]).toBe('BEGIN;');

    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('chains the snapshot to 0599 and records both indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(600);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '0599_snapshot.json'), 'utf-8')
    ) as { id: string };
    const currentSnapshot = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '0600_snapshot.json'), 'utf-8')
    ) as {
      prevId: string;
      tables: Record<
        string,
        { indexes: Record<string, { concurrently: boolean; where?: string; method: string }> }
      >;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);

    const varSnapshotIndex =
      currentSnapshot.tables['public.cloud_agent_environment_vars']?.indexes[VAR_INDEX];
    const runSnapshotIndex =
      currentSnapshot.tables['public.cloud_agent_environment_setup_runs']?.indexes[RUN_INDEX];
    if (!varSnapshotIndex || !runSnapshotIndex)
      throw new Error('missing snapshot retirement index');
    expect(varSnapshotIndex.concurrently).toBe(true);
    expect(varSnapshotIndex.method).toBe('btree');
    expect(varSnapshotIndex.where).toContain('"delivery" = \'network\'');
    expect(runSnapshotIndex.concurrently).toBe(true);
    expect(runSnapshotIndex.method).toBe('gin');
    expect(runSnapshotIndex.where).toContain('jsonb_typeof(');
  });
});
