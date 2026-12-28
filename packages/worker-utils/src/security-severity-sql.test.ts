import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { getSecuritySeverityRankSql } from './security-severity-sql';

describe('security severity rank SQL', () => {
  it('generates SQL rank branches from the shared rank map', () => {
    const dialect = new PgDialect();
    const rendered = dialect.sqlToQuery(getSecuritySeverityRankSql(sql.identifier('severity'))).sql;
    expect(rendered).toBe(
      `CASE WHEN "severity" = 'critical' THEN 0 ` +
        `WHEN "severity" = 'high' THEN 1 ` +
        `WHEN "severity" = 'medium' THEN 2 ` +
        `WHEN "severity" = 'low' THEN 3 ` +
        `ELSE 4 END`
    );
  });

  it('reverses rank order for ascending severity sorts while keeping the queued fallback', () => {
    const dialect = new PgDialect();
    const rendered = dialect.sqlToQuery(
      getSecuritySeverityRankSql(sql.identifier('severity'), {
        reversed: true,
        fallbackRank: 0,
      })
    ).sql;
    expect(rendered).toBe(
      `CASE WHEN "severity" = 'critical' THEN 4 ` +
        `WHEN "severity" = 'high' THEN 3 ` +
        `WHEN "severity" = 'medium' THEN 2 ` +
        `WHEN "severity" = 'low' THEN 1 ` +
        `ELSE 0 END`
    );
  });
});
