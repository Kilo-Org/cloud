import { describe, expect, it } from 'vitest';
import { SecuritySeverity } from '@kilocode/db/schema-types';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  getSecuritySeverityRank,
  getSecuritySeverityRankSql,
  getSecuritySeverityThresholdRank,
  isSecuritySeverity,
} from './security-severity';

describe('security severity rank', () => {
  it.each([
    [SecuritySeverity.CRITICAL, 0],
    [SecuritySeverity.HIGH, 1],
    [SecuritySeverity.MEDIUM, 2],
    [SecuritySeverity.LOW, 3],
  ] as const)('maps %s to rank %i', (severity, rank) => {
    expect(getSecuritySeverityRank(severity)).toBe(rank);
  });

  it.each([null, '', 'unknown', 'toString', 'constructor'] as const)(
    'returns null for non-severity %s',
    severity => {
      expect(getSecuritySeverityRank(severity)).toBeNull();
      expect(isSecuritySeverity(severity ?? '')).toBe(false);
    }
  );

  it.each([
    [SecuritySeverity.CRITICAL, 0],
    [SecuritySeverity.HIGH, 1],
    [SecuritySeverity.MEDIUM, 2],
    [SecuritySeverity.LOW, 3],
    ['all', 3],
  ] as const)('maps threshold %s to rank %i', (threshold, rank) => {
    expect(getSecuritySeverityThresholdRank(threshold)).toBe(rank);
  });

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
