import { describe, expect, it } from '@jest/globals';
import {
  ANONYMIZED_DELETED_USER_ID,
  DELETION_IN_PROGRESS_BLOCK_REASON_PREFIX,
  RETIRED_INTERNAL_BOT_BLOCK_REASON_PREFIX,
  SERVICE_ACCOUNT_DELETED_REASON,
  SOFT_DELETED_BLOCK_REASON_PREFIX,
  SOFT_DELETED_EMAIL_PREFIX,
  SOFT_DELETED_EMAIL_SUFFIX,
  createDeletionInProgressBlockedReason,
  createRetiredInternalBotBlockedReason,
  createSoftDeletedBlockedReason,
  createSoftDeletedEmail,
  isDeletionInProgressBlockedReason,
  isGoneOrDeletingBlockedReason,
  isRetiredInternalBotBlockedReason,
  isSoftDeletedBlockedReason,
} from './user-soft-delete';

describe('user-soft-delete blocked-reason helpers', () => {
  const at = new Date('2026-08-11T12:00:00.000Z');

  it('pins the canonical anonymized deleted-user sentinel', () => {
    expect(ANONYMIZED_DELETED_USER_ID).toBe('deleted-user');
  });

  it('pins the canonical deleted service-account blocked reason', () => {
    expect(SERVICE_ACCOUNT_DELETED_REASON).toBe('service-account-deleted');
  });

  it('pins the canonical soft-deleted tombstone email format', () => {
    expect(SOFT_DELETED_EMAIL_PREFIX).toBe('deleted+');
    expect(SOFT_DELETED_EMAIL_SUFFIX).toBe('@deleted.invalid');
    expect(createSoftDeletedEmail('user-123')).toBe('deleted+user-123@deleted.invalid');
    expect(createSoftDeletedEmail('OAuth.Style-User_ID')).toBe(
      'deleted+OAuth.Style-User_ID@deleted.invalid'
    );
  });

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
