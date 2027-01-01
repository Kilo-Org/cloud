import { describe, expect, it } from '@jest/globals';
import { isBlockedAccount } from '@kilocode/app-shared/auth';
import { alias, PgDialect } from 'drizzle-orm/pg-core';

import { evaluateSqlPredicate } from './__tests__/sql-predicate-helpers';
import { unblockedAccountSql } from './account-blocked';
import { kilocode_users } from './schema';

const dialect = new PgDialect();

type Row = { blocked_at: string | null; blocked_reason: string | null };

/** Evaluates the compiled predicate for one row. */
function evaluate(sqlText: string, row: Row): boolean {
  return evaluateSqlPredicate(sqlText, {
    '"kilocode_users"."blocked_at"': row.blocked_at,
    '"kilocode_users"."blocked_reason"': row.blocked_reason,
  });
}

describe('unblockedAccountSql', () => {
  it('emits outer-parenthesized lowercase SQL with no bind parameters', () => {
    const query = dialect.sqlToQuery(unblockedAccountSql());
    expect(query.sql).toBe(
      '("kilocode_users"."blocked_at" is null and ("kilocode_users"."blocked_reason" is null or "kilocode_users"."blocked_reason" = \'\'))'
    );
    expect(query.params).toEqual([]);
  });

  it('reads blocked columns from an aliased users relation', () => {
    const aliased = alias(kilocode_users, 'account');
    const query = dialect.sqlToQuery(unblockedAccountSql(aliased));
    expect(query.sql).toBe(
      '("account"."blocked_at" is null and ("account"."blocked_reason" is null or "account"."blocked_reason" = \'\'))'
    );
    expect(query.params).toEqual([]);
  });

  it('matches isBlockedAccount for null, empty, and non-empty blocked_reason values', () => {
    const rows: Row[] = [
      { blocked_at: null, blocked_reason: null },
      { blocked_at: null, blocked_reason: '' },
      { blocked_at: null, blocked_reason: 'abuse' },
      { blocked_at: '2026-01-01T00:00:00.000Z', blocked_reason: null },
      { blocked_at: '2026-01-01T00:00:00.000Z', blocked_reason: '' },
      { blocked_at: '2026-01-01T00:00:00.000Z', blocked_reason: 'abuse' },
    ];
    const { sql: predicate } = dialect.sqlToQuery(unblockedAccountSql());
    for (const row of rows) {
      expect(evaluate(predicate, row)).toBe(!isBlockedAccount(row));
    }
    expect(evaluate(predicate, { blocked_at: null, blocked_reason: '' })).toBe(true);
  });
});
