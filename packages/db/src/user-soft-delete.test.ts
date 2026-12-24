import { describe, expect, it } from '@jest/globals';
import {
  DELETION_IN_PROGRESS_BLOCK_REASON_PREFIX,
  RETIRED_INTERNAL_BOT_BLOCK_REASON_PREFIX,
  SOFT_DELETED_BLOCK_REASON_PREFIX,
  SOFT_DELETED_USER_EMAIL_LIKE_PATTERN,
  SOFT_DELETED_USER_EMAIL_SUFFIX,
  createDeletionInProgressBlockedReason,
  createRetiredInternalBotBlockedReason,
  createSoftDeletedBlockedReason,
  createSoftDeletedUserEmail,
  isDeletionInProgressBlockedReason,
  isGoneOrDeletingBlockedReason,
  isRetiredInternalBotBlockedReason,
  isSoftDeletedBlockedReason,
  isSoftDeletedUserEmail,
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
});

describe('soft-deleted user tombstone email helpers', () => {
  it('creates canonical deleted user emails', () => {
    expect(createSoftDeletedUserEmail('user-123')).toBe('deleted+user-123@deleted.invalid');
  });

  it('detects tombstone emails by suffix', () => {
    expect(isSoftDeletedUserEmail(createSoftDeletedUserEmail('user-123'))).toBe(true);
    expect(isSoftDeletedUserEmail('legacy@deleted.invalid')).toBe(true);
    expect(isSoftDeletedUserEmail('user@example.com')).toBe(false);
    expect(isSoftDeletedUserEmail(null)).toBe(false);
    expect(isSoftDeletedUserEmail(undefined)).toBe(false);
  });

  it('derives the SQL LIKE pattern from the canonical suffix', () => {
    expect(SOFT_DELETED_USER_EMAIL_SUFFIX).toBe('@deleted.invalid');
    expect(SOFT_DELETED_USER_EMAIL_LIKE_PATTERN).toBe('%@deleted.invalid');
  });
});
