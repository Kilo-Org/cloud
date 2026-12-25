import { describe, expect, test } from '@jest/globals';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { compareOrganizationsForDefault, isSalesDemoOrganizationSettings } from './sales-demo-sort';
import { defaultOrganizationOrderBy, isSalesDemoSettings } from './sales-demo-settings';

describe('compareOrganizationsForDefault', () => {
  test('sorts a demo org created later before an older non-demo org', () => {
    const olderNonDemo = {
      organizationId: 'org-aaa',
      created_at: '2024-01-01T00:00:00.000Z',
    };
    const laterDemo = {
      organizationId: 'org-bbb',
      created_at: '2025-01-01T00:00:00.000Z',
      isSalesDemo: true,
    };

    expect([olderNonDemo, laterDemo].sort(compareOrganizationsForDefault)).toEqual([
      laterDemo,
      olderNonDemo,
    ]);
  });

  test('keeps created_at then organizationId order for two non-demo orgs', () => {
    const newer = {
      organizationId: 'org-bbb',
      created_at: '2025-01-01T00:00:00.000Z',
    };
    const older = {
      organizationId: 'org-aaa',
      created_at: '2024-01-01T00:00:00.000Z',
    };
    const sameAgeAfter = {
      organizationId: 'org-ccc',
      created_at: '2025-01-01T00:00:00.000Z',
    };

    expect([newer, older, sameAgeAfter].sort(compareOrganizationsForDefault)).toEqual([
      older,
      newer,
      sameAgeAfter,
    ]);
  });

  test('compares created_at and organizationId without locale-dependent collation', () => {
    const a = {
      organizationId: 'org-a',
      created_at: '2025-01-01T00:00:00.000Z',
    };
    const b = {
      organizationId: 'org-b',
      created_at: '2025-01-01T00:00:00.000Z',
    };

    expect(compareOrganizationsForDefault(a, b)).toBe(-1);
    expect(compareOrganizationsForDefault(b, a)).toBe(1);
    expect(compareOrganizationsForDefault(a, a)).toBe(0);
  });
});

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
    expect(compiled).toContain('->>');
    expect(compiled).toContain("'is_sales_demo'");
    expect(compiled).toContain("= 'true'");
    expect(compiled).toContain(', false)');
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
