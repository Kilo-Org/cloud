import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import {
  isLeasedUserDataExportStatus,
  USER_DATA_EXPORT_ACTIVE_STATUSES,
  USER_DATA_EXPORT_ACTIVE_STATUS_SQL,
  USER_DATA_EXPORT_LEASED_STATUSES,
  USER_DATA_EXPORT_LEASED_STATUS_SQL,
  USER_DATA_EXPORT_STATUSES,
  USER_DATA_EXPORT_STATUS_SQL,
} from '@kilocode/app-shared/control-plane';
import { user_data_exports } from './schema';

const dialect = new PgDialect();

function sqlText(value: SQL | undefined): string {
  return value ? dialect.sqlToQuery(value).sql : '';
}

describe('user data export schema status contract', () => {
  it('keeps the shared ordered and active status lists canonical', () => {
    expect(USER_DATA_EXPORT_STATUSES).toEqual([
      'queued',
      'processing',
      'finalizing',
      'ready',
      'failed',
      'expired',
    ]);
    expect(USER_DATA_EXPORT_ACTIVE_STATUSES).toEqual(['queued', 'processing', 'finalizing']);
    expect(USER_DATA_EXPORT_LEASED_STATUSES).toEqual(['processing', 'finalizing']);
    expect(isLeasedUserDataExportStatus('processing')).toBe(true);
    expect(isLeasedUserDataExportStatus('finalizing')).toBe(true);
    expect(isLeasedUserDataExportStatus('queued')).toBe(false);
    expect(USER_DATA_EXPORT_STATUS_SQL).toBe(
      "'queued', 'processing', 'finalizing', 'ready', 'failed', 'expired'"
    );
    expect(USER_DATA_EXPORT_ACTIVE_STATUS_SQL).toBe("'queued', 'processing', 'finalizing'");
    expect(USER_DATA_EXPORT_LEASED_STATUS_SQL).toBe("'processing', 'finalizing'");
  });

  it('derives the status check constraint from the shared status list', () => {
    const config = getTableConfig(user_data_exports);
    const statusCheck = config.checks.find(
      check => check.name === 'user_data_exports_status_check'
    );
    expect(statusCheck).toBeDefined();
    expect(sqlText(statusCheck?.value as SQL | undefined)).toBe(
      `"user_data_exports"."status" IN (${USER_DATA_EXPORT_STATUS_SQL})`
    );
  });

  it('derives both single-active partial-index predicates from the active status list', () => {
    const config = getTableConfig(user_data_exports);
    const indexes = new Map(config.indexes.map(index => [index.config.name, index]));

    expect(
      sqlText(indexes.get('UQ_user_data_exports_single_active')?.config.where as SQL | undefined)
    ).toBe(
      `"user_data_exports"."status" IN (${USER_DATA_EXPORT_ACTIVE_STATUS_SQL}) AND "user_data_exports"."subject_type" = 'user'`
    );
    expect(
      sqlText(
        indexes.get('UQ_user_data_exports_single_active_org')?.config.where as SQL | undefined
      )
    ).toBe(
      `"user_data_exports"."status" IN (${USER_DATA_EXPORT_ACTIVE_STATUS_SQL}) AND "user_data_exports"."subject_type" = 'organization'`
    );
  });

  it('derives the lease-expiry partial-index predicate from the leased status list', () => {
    const config = getTableConfig(user_data_exports);
    const index = config.indexes.find(
      candidate => candidate.config.name === 'IDX_user_data_exports_lease_expiry'
    );
    expect(sqlText(index?.config.where as SQL | undefined)).toBe(
      `"user_data_exports"."status" IN (${USER_DATA_EXPORT_LEASED_STATUS_SQL})`
    );
  });
});
