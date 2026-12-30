import { describe, expect, test } from '@jest/globals';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { isSalesDemoOrganizationSettings } from './sales-demo-sort';
import { defaultOrganizationOrderBy, isSalesDemoSettings } from './sales-demo-settings';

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

  test('isSalesDemoSettings matches only JSON boolean true via COALESCE', () => {
    const compiled = dialect.sqlToQuery(isSalesDemoSettings(sql`settings`)).sql;
    expect(compiled).toContain('COALESCE(');
    expect(compiled).toContain("->'is_sales_demo'");
    expect(compiled).toContain("= 'true'::jsonb");
    expect(compiled).toContain(', false)');
    expect(compiled).not.toContain('->>');
    expect(compiled).not.toContain('::boolean');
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
