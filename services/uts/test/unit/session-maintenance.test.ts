import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { SQL, is } from 'drizzle-orm';
import { PgDialect, PgTable, getTableConfig } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { DRIZZLE_DIR, loadMigrations } from '../../scripts/migrator';
import { maintainSignInRows } from '../../src/bff/session-maintenance';
import { createUtsDb } from '../../src/db/client';
import * as schema from '../../src/db/schema';
import {
  BROWSER_SESSION_RETENTION_CLOCK,
  GATE_PASS_PROVENANCE_TABLES,
  browserSessions,
} from '../../src/db/tables';

const dialect = new PgDialect();
const CLEANUP_DELETE = /delete from "uts"\."browser_sessions"/i;

function normalizeClock(sql: string): string {
  return sql
    .toLowerCase()
    .replace(/\bold\./g, '')
    .replace(/::timestamp with time zone/g, '')
    .replace(/\s+/g, '');
}

async function latestRetentionGuardBody(): Promise<string> {
  const migrations = await loadMigrations();
  const pattern =
    /CREATE (?:OR REPLACE )?FUNCTION uts\.guard_browser_session_retention\(\)[\s\S]*?\$\$([\s\S]*?)\$\$;/g;
  let body: string | undefined;
  for (const migration of migrations) {
    for (const match of migration.sql.matchAll(pattern)) {
      body = match[1];
    }
  }
  if (body === undefined) throw new Error('guard_browser_session_retention() is missing');
  return body;
}

async function maintainSignInRowsSql(): Promise<string[]> {
  const queries: string[] = [];
  const client = {
    query: async (config: string | { text: string; values?: unknown[] }) => {
      queries.push(typeof config === 'string' ? config : config.text);
      return { rows: [{ count: 0 }], fields: [], rowCount: 0, command: 'SELECT' };
    },
  };
  await maintainSignInRows(createUtsDb(client as unknown as pg.Client));
  return queries;
}

function provenanceTableNames(): string[] {
  return GATE_PASS_PROVENANCE_TABLES.map(([table]) => getTableConfig(table).name);
}

describe('session maintenance single-source-of-truth parity', () => {
  it('keeps retention clock and maintenance SQL aligned', async () => {
    const clock = dialect.sqlToQuery(BROWSER_SESSION_RETENTION_CLOCK).sql;
    expect(clock).toBe(
      "GREATEST(LEAST(idle_expires_at, expires_at, COALESCE(revoked_at, 'infinity'::timestamp with time zone)), COALESCE(cleanup_kept_at, '-infinity'::timestamp with time zone))"
    );

    const index = getTableConfig(browserSessions).indexes.find(
      ({ config }) => config.name === 'browser_sessions_cleanup_idx'
    )?.config;
    expect(index).toBeDefined();
    const indexed = index!.columns.map(column =>
      is(column, SQL) ? dialect.sqlToQuery(column).sql : (column as { name: string }).name
    );
    expect(indexed).toEqual([clock]);

    const baseline = await readFile(path.join(DRIZZLE_DIR, '0000_baseline.sql'), 'utf8');
    expect(baseline).toContain(
      `CREATE INDEX "browser_sessions_cleanup_idx" ON "uts"."browser_sessions" USING btree (${clock});`
    );

    const guard = await latestRetentionGuardBody();
    expect(normalizeClock(guard)).toContain(`${normalizeClock(clock)}>=now()-interval'1day'`);

    const queries = await maintainSignInRowsSql();
    const cleanup = queries.find(query => CLEANUP_DELETE.test(query));
    expect(cleanup).toBeDefined();
    expect(cleanup!.split(clock)).toHaveLength(4);
    expect(cleanup!.split("now() - interval '1 day'")).toHaveLength(4);
  });

  it('keeps provenance tables aligned with schema, triggers, and cleanup SQL', async () => {
    const provenance = provenanceTableNames();
    expect(provenance).toHaveLength(9);

    const schemaTables = Object.values(schema)
      .filter(value => is(value, PgTable))
      .map(table => getTableConfig(table as PgTable))
      .filter(
        config =>
          config.schema === 'uts' && config.columns.some(column => column.name === 'gate_pass_id')
      )
      .map(config => config.name)
      .sort();
    expect([...provenance].sort()).toEqual(schemaTables);

    const guard = await latestRetentionGuardBody();
    const guardTables = [
      ...guard.matchAll(
        /EXISTS \(SELECT 1 FROM uts\.(\w+) AS row WHERE row\.gate_pass_id = pass\.id\)/g
      ),
    ].map(match => match[1]);
    expect(guardTables).toEqual(provenance);

    const queries = await maintainSignInRowsSql();
    const cleanup = queries.find(query => CLEANUP_DELETE.test(query));
    expect(cleanup).toBeDefined();
    for (const name of provenance) {
      expect(cleanup).toContain(`"uts"."${name}"."gate_pass_id" = "uts"."gate_passes"."id"`);
    }
    expect(cleanup!.split('"gate_pass_id" = "uts"."gate_passes"."id"')).toHaveLength(
      provenance.length + 1
    );
  });
});
