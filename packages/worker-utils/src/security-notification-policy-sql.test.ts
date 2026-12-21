import { describe, expect, it } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  LOWEST_SECURITY_SEVERITY_RANK,
  SECURITY_SEVERITIES,
  SECURITY_SEVERITY_RANKS,
} from './security-severity';
import {
  getSecurityNotificationSeverityRankSql,
  meetsSecurityNotificationSeverityMinimumSql,
} from './security-notification-policy-sql';

const dialect = new PgDialect();

function render(query: SQL): { sql: string; params: unknown[] } {
  const rendered = dialect.sqlToQuery(query);
  return { sql: rendered.sql, params: rendered.params };
}

describe('security notification policy SQL', () => {
  it('ranks known severities and falls back above the lowest severity for unknown and NULL values', () => {
    const { sql: rendered, params } = render(
      getSecurityNotificationSeverityRankSql(sql.identifier('severity'))
    );
    const fallbackRank = LOWEST_SECURITY_SEVERITY_RANK + 1;

    expect(rendered).toBe(
      `CASE WHEN "severity" = 'critical' THEN 0 WHEN "severity" = 'high' THEN 1 WHEN "severity" = 'medium' THEN 2 WHEN "severity" = 'low' THEN 3 ELSE ${fallbackRank} END`
    );
    expect(params).toEqual([]);
    expect(fallbackRank).toBeGreaterThan(LOWEST_SECURITY_SEVERITY_RANK);
  });

  it.each(SECURITY_SEVERITIES)(
    'keeps unknown and NULL severities ineligible when minimum severity is %s',
    minimumSeverity => {
      const { sql: rendered, params } = render(
        meetsSecurityNotificationSeverityMinimumSql(sql.identifier('severity'), minimumSeverity)
      );
      const fallbackRank = LOWEST_SECURITY_SEVERITY_RANK + 1;
      const minimumRank = SECURITY_SEVERITY_RANKS[minimumSeverity];

      expect(rendered).toContain(`ELSE ${fallbackRank} END <= $1`);
      expect(params).toEqual([minimumRank]);
      expect(fallbackRank).toBeGreaterThan(minimumRank);
    }
  );

  it.each([
    ['unknown severity', sql`'unexpected'`, `'unexpected'`],
    ['NULL severity', sql`NULL`, 'NULL'],
  ])('pins the full rank expression and fallback for %s', (_label, severity, renderedSeverity) => {
    const fallbackRank = LOWEST_SECURITY_SEVERITY_RANK + 1;
    const expectedRankSql =
      `CASE WHEN ${renderedSeverity} = 'critical' THEN 0 ` +
      `WHEN ${renderedSeverity} = 'high' THEN 1 ` +
      `WHEN ${renderedSeverity} = 'medium' THEN 2 ` +
      `WHEN ${renderedSeverity} = 'low' THEN 3 ` +
      `ELSE ${fallbackRank} END`;

    const rank = render(getSecurityNotificationSeverityRankSql(severity));
    expect(rank.sql).toBe(expectedRankSql);
    expect(rank.params).toEqual([]);
    expect(fallbackRank).toBeGreaterThan(LOWEST_SECURITY_SEVERITY_RANK);
    for (const minimumRank of Object.values(SECURITY_SEVERITY_RANKS)) {
      expect(fallbackRank).toBeGreaterThan(minimumRank);
    }

    for (const minimumSeverity of SECURITY_SEVERITIES) {
      const eligible = render(
        meetsSecurityNotificationSeverityMinimumSql(severity, minimumSeverity)
      );
      expect(eligible.sql).toBe(`${expectedRankSql} <= $1`);
      expect(eligible.params).toEqual([SECURITY_SEVERITY_RANKS[minimumSeverity]]);
    }
  });
});
