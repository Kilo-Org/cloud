import { describe, expect, it } from 'vitest';

import {
  workspaceSnapshotRecoveryHint,
  workspaceSnapshotRecoveryOffered,
} from './workspace-snapshot-recovery';

const CAPTURED = { capturedAt: 1_700_000_000_000 };

describe('workspaceSnapshotRecoveryOffered', () => {
  it('offers the capture time only for a failed start with a fresh snapshot read', () => {
    expect(
      workspaceSnapshotRecoveryOffered({
        startFailed: true,
        recovery: CAPTURED,
        recoveryIsFresh: true,
        isReadOnly: false,
      })
    ).toEqual(CAPTURED);
  });

  it('offers it for a snapshot whose capture time cannot be trusted', () => {
    expect(
      workspaceSnapshotRecoveryOffered({
        startFailed: true,
        recovery: { capturedAt: null },
        recoveryIsFresh: true,
        isReadOnly: false,
      })
    ).toEqual({ capturedAt: null });
  });

  it('does not offer it when the start did not fail', () => {
    expect(
      workspaceSnapshotRecoveryOffered({
        startFailed: false,
        recovery: CAPTURED,
        recoveryIsFresh: true,
        isReadOnly: false,
      })
    ).toBeNull();
  });

  it('does not offer it without a workspace snapshot', () => {
    expect(
      workspaceSnapshotRecoveryOffered({
        startFailed: true,
        recovery: null,
        recoveryIsFresh: true,
        isReadOnly: false,
      })
    ).toBeNull();
    expect(
      workspaceSnapshotRecoveryOffered({
        startFailed: true,
        recovery: undefined,
        recoveryIsFresh: true,
        isReadOnly: false,
      })
    ).toBeNull();
  });

  it('does not offer retained recovery data that was not freshly read for this failure', () => {
    expect(
      workspaceSnapshotRecoveryOffered({
        startFailed: true,
        recovery: CAPTURED,
        recoveryIsFresh: false,
        isReadOnly: false,
      })
    ).toBeNull();
  });

  it('does not offer it to a read-only viewer', () => {
    expect(
      workspaceSnapshotRecoveryOffered({
        startFailed: true,
        recovery: CAPTURED,
        recoveryIsFresh: true,
        isReadOnly: true,
      })
    ).toBeNull();
    expect(
      workspaceSnapshotRecoveryOffered({
        startFailed: true,
        recovery: { capturedAt: null },
        recoveryIsFresh: true,
        isReadOnly: true,
      })
    ).toBeNull();
  });
});

describe('workspaceSnapshotRecoveryHint', () => {
  it('does not promise that Retry helps when the saved workspace blocks every start', () => {
    expect(workspaceSnapshotRecoveryHint({ capturedAt: null }, true)).toBe(
      'Retry cannot fix this. Start fresh discards the saved workspace.'
    );
  });

  it('suggests Retry for a snapshot with a trusted capture time', () => {
    expect(workspaceSnapshotRecoveryHint(CAPTURED, true)).toBe(
      'Retry usually fixes this. Start fresh discards the snapshot.'
    );
    expect(workspaceSnapshotRecoveryHint(CAPTURED, false)).toBe(
      'Send your message again to retry. Start fresh discards the snapshot.'
    );
  });
});
