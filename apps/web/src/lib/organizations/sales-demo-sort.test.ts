import { describe, expect, test } from '@jest/globals';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { isSalesDemoOrganizationSettings } from './sales-demo-sort';
import { pool } from '@kilocode/web-shared/lib/drizzle';
import {
  defaultOrganizationOrderBy,
  isLegacyTruthySalesDemoSettings,
  isSalesDemoSettings,
} from './sales-demo-settings';

describe('isSalesDemoOrganizationSettings', () => {
  test('only accepts the boolean true flag', () => {
    expect(isSalesDemoOrganizationSettings({ is_sales_demo: true })).toBe(true);
    expect(isSalesDemoOrganizationSettings({ is_sales_demo: false })).toBe(false);
    expect(isSalesDemoOrganizationSettings({ is_sales_demo: 'true' })).toBe(false);
    expect(isSalesDemoOrganizationSettings({})).toBe(false);
    expect(isSalesDemoOrganizationSettings(null)).toBe(false);
    expect(isSalesDemoOrganizationSettings(undefined)).toBe(false);
  });
});

describe('sales demo SQL helpers', () => {
  const dialect = new PgDialect();

  test('isSalesDemoSettings defaults missing flags to false via COALESCE', () => {
    const compiled = dialect.sqlToQuery(isSalesDemoSettings(sql`settings`)).sql;
    expect(compiled).toContain('COALESCE(');
    expect(compiled).toContain("->'is_sales_demo'");
    expect(compiled).toContain("= 'true'::jsonb");
    expect(compiled).toContain(', false)');
    expect(compiled).not.toContain('::boolean');
  });

  test('isLegacyTruthySalesDemoSettings matches legacy truthy flags without casting', () => {
    const compiled = dialect.sqlToQuery(isLegacyTruthySalesDemoSettings(sql`settings`)).sql;
    expect(compiled).toContain("->>'is_sales_demo'");
    expect(compiled).toContain('lower(btrim(');
    expect(compiled).not.toContain('::boolean');
    expect(compiled).not.toContain('pg_input_is_valid');
  });

  test('legacy truthy predicate tolerates malformed settings and matches legacy truthy text', async () => {
    const compiled = dialect.sqlToQuery(isLegacyTruthySalesDemoSettings(sql`settings`));
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`
        CREATE TEMP TABLE legacy_sales_demo_settings (
          id text PRIMARY KEY,
          settings jsonb
        )
      `);
      await client.query(`
        INSERT INTO legacy_sales_demo_settings (id, settings) VALUES
          ('json-true', '{"is_sales_demo": true}'),
          ('text-true', '{"is_sales_demo": "true"}'),
          ('text-yes', '{"is_sales_demo": "yes"}'),
          ('text-one', '{"is_sales_demo": "1"}'),
          ('text-padded-yes', '{"is_sales_demo": " YES "}'),
          ('text-tab-padded-true', E'{"is_sales_demo": "\\\\ttrue\\\\n"}'),
          ('text-false', '{"is_sales_demo": "false"}'),
          ('malformed-text', '{"is_sales_demo": "invalid"}'),
          ('empty-text', '{"is_sales_demo": ""}'),
          ('number-value', '{"is_sales_demo": 2}'),
          ('object-value', '{"is_sales_demo": {}}'),
          ('missing-flag', '{}'),
          ('null-settings', NULL)
      `);
      const { rows } = await client.query<{ id: string }>(
        `SELECT id FROM legacy_sales_demo_settings WHERE ${compiled.sql} ORDER BY id`
      );
      expect(rows.map(row => row.id)).toEqual([
        'json-true',
        'text-one',
        'text-padded-yes',
        'text-tab-padded-true',
        'text-true',
        'text-yes',
      ]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  test('defaultOrganizationOrderBy orders demos first then created_at and id', () => {
    const clauses = defaultOrganizationOrderBy().map(
      clause => dialect.sqlToQuery(clause as SQL).sql
    );
    expect(clauses).toHaveLength(3);
    expect(clauses[0].toLowerCase()).toMatch(/^coalesce\(/);
    expect(clauses[0].toLowerCase()).toMatch(/ desc$/);
    expect(clauses[0]).toContain('is_sales_demo');
    expect(clauses[1]).toContain('created_at');
    expect(clauses[1].toLowerCase()).toMatch(/ asc$/);
    expect(clauses[2]).toContain('id');
    expect(clauses[2].toLowerCase()).toMatch(/ asc$/);
  });
});
