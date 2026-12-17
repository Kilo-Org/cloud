import { describe, expect, it } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import { kilocode_users } from './schema';
import {
  DELETION_IN_PROGRESS_BLOCK_REASON_PREFIX,
  GONE_OR_DELETING_BLOCK_REASON_PREFIXES,
  RETIRED_INTERNAL_BOT_BLOCK_REASON_PREFIX,
  SOFT_DELETED_BLOCK_REASON_PREFIX,
  createDeletionInProgressBlockedReason,
  createRetiredInternalBotBlockedReason,
  createSoftDeletedBlockedReason,
  goneOrDeletingBlockedReasonSql,
  isDeletionInProgressBlockedReason,
  isGoneOrDeletingBlockedReason,
  isRetiredInternalBotBlockedReason,
  isSoftDeletedBlockedReason,
} from './user-soft-delete';

describe('user-soft-delete blocked-reason helpers', () => {
  const at = new Date('2026-08-11T12:00:00.000Z');

  it('creates and detects fully-gone soft-deleted reasons only', () => {
    const reason = createSoftDeletedBlockedReason(at);
    expect(reason).toBe(`${SOFT_DELETED_BLOCK_REASON_PREFIX}2026-08-11T12:00:00.000Z`);
    expect(isSoftDeletedBlockedReason(reason)).toBe(true);
    expect(isSoftDeletedBlockedReason(null)).toBe(false);
    expect(isSoftDeletedBlockedReason('abuse')).toBe(false);
    expect(isSoftDeletedBlockedReason(createDeletionInProgressBlockedReason(at))).toBe(false);
  });

  it('creates and detects deletion-in-progress reasons', () => {
    const reason = createDeletionInProgressBlockedReason(at);
    expect(reason).toBe(`${DELETION_IN_PROGRESS_BLOCK_REASON_PREFIX}2026-08-11T12:00:00.000Z`);
    expect(isDeletionInProgressBlockedReason(reason)).toBe(true);
    expect(isDeletionInProgressBlockedReason(null)).toBe(false);
    expect(isDeletionInProgressBlockedReason('abuse')).toBe(false);
    expect(isDeletionInProgressBlockedReason(createSoftDeletedBlockedReason(at))).toBe(false);
  });

  it('creates and detects retired internal bot reasons', () => {
    const withNote = createRetiredInternalBotBlockedReason('legacy KWF', at);
    expect(withNote).toBe(
      `${RETIRED_INTERNAL_BOT_BLOCK_REASON_PREFIX}2026-08-11T12:00:00.000Z: legacy KWF`
    );
    expect(isRetiredInternalBotBlockedReason(withNote)).toBe(true);
    expect(
      isRetiredInternalBotBlockedReason(createRetiredInternalBotBlockedReason(undefined, at))
    ).toBe(true);
    expect(isRetiredInternalBotBlockedReason(createSoftDeletedBlockedReason(at))).toBe(false);
    expect(isRetiredInternalBotBlockedReason(null)).toBe(false);
  });

  it('treats only soft-deleted and deleting prefixes as gone-or-deleting', () => {
    expect(isGoneOrDeletingBlockedReason(createSoftDeletedBlockedReason(at))).toBe(true);
    expect(isGoneOrDeletingBlockedReason(createDeletionInProgressBlockedReason(at))).toBe(true);
    expect(
      isGoneOrDeletingBlockedReason(createRetiredInternalBotBlockedReason('retired', at))
    ).toBe(false);
    expect(isGoneOrDeletingBlockedReason(null)).toBe(false);
    expect(isGoneOrDeletingBlockedReason('abuse')).toBe(false);
  });

  it('emits the gone-or-deleting SQL predicate as literals with zero bind parameters', () => {
    const dialect = new PgDialect();
    const compiled = dialect.sqlToQuery(
      goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason)
    );

    expect(compiled.params).toEqual([]);
    expect(compiled.sql).toBe(
      `("kilocode_users"."blocked_reason" LIKE 'soft-deleted at %' OR "kilocode_users"."blocked_reason" LIKE 'deletion-in-progress at %')`
    );
    for (const prefix of GONE_OR_DELETING_BLOCK_REASON_PREFIXES) {
      expect(compiled.sql).toContain(`LIKE '${prefix}%'`);
    }
  });
});
