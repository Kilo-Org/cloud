import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { SUPPORT_ACCESS_ACTION_CLASS_SQL } from '@kilocode/app-shared/support';
import {
  OPEN_SUPPORT_ACCESS_GRANT_STATUSES,
  SUPPORT_ACCESS_GRANT_STATUSES,
  support_access_grant_events,
  support_access_grants,
  supportAccessGrantStatusInSql,
  type SupportAccessGrantStatus,
} from './schema';

const dialect = new PgDialect();

function sqlText(value: SQL | undefined): string {
  return value ? dialect.sqlToQuery(value).sql : '';
}

describe('support access grant status contract', () => {
  it('keeps the canonical status lists ordered and open statuses derived from them', () => {
    expect(SUPPORT_ACCESS_GRANT_STATUSES).toEqual([
      'pending',
      'active',
      'expired',
      'denied',
      'revoked',
      'cancelled',
    ]);
    expect(OPEN_SUPPORT_ACCESS_GRANT_STATUSES).toEqual(['pending', 'active']);
  });

  it('emits a literal IN predicate and rejects empty or unknown statuses', () => {
    const column = support_access_grants.status;
    expect(
      dialect.sqlToQuery(supportAccessGrantStatusInSql(column, OPEN_SUPPORT_ACCESS_GRANT_STATUSES))
        .sql
    ).toBe(`"support_access_grants"."status" IN ('pending', 'active')`);
    expect(() => supportAccessGrantStatusInSql(column, [])).toThrow(/must not be empty/);
    const unknown = 'future_status' as unknown as SupportAccessGrantStatus;
    expect(() => supportAccessGrantStatusInSql(column, [unknown])).toThrow(
      /Unknown support access grant status/
    );
  });

  it('derives the status check constraint from the canonical status list', () => {
    const config = getTableConfig(support_access_grants);
    const statusCheck = config.checks.find(
      check => check.name === 'support_access_grants_status_check'
    );
    expect(sqlText(statusCheck?.value as SQL | undefined)).toBe(
      `"support_access_grants"."status" IN ('pending', 'active', 'expired', 'denied', 'revoked', 'cancelled')`
    );
  });

  it('derives the open-grant partial unique index predicate from the canonical open statuses', () => {
    const config = getTableConfig(support_access_grants);
    const openIndex = config.indexes.find(
      index => index.config.name === 'UQ_support_access_grants_open'
    );
    expect(openIndex?.config.unique).toBe(true);
    expect(sqlText(openIndex?.config.where as SQL | undefined)).toBe(
      `"support_access_grants"."status" IN ('pending', 'active')`
    );
  });

  it('derives both action-class check constraints from the canonical action-class SQL', () => {
    const grantCheck = getTableConfig(support_access_grants).checks.find(
      check => check.name === 'support_access_grants_action_class_check'
    );
    expect(sqlText(grantCheck?.value as SQL | undefined)).toBe(
      `"support_access_grants"."action_class" IN (${SUPPORT_ACCESS_ACTION_CLASS_SQL})`
    );
    const eventCheck = getTableConfig(support_access_grant_events).checks.find(
      check => check.name === 'support_access_grant_events_action_class_check'
    );
    expect(sqlText(eventCheck?.value as SQL | undefined)).toBe(
      `"support_access_grant_events"."action_class" IN (${SUPPORT_ACCESS_ACTION_CLASS_SQL})`
    );
  });
});
