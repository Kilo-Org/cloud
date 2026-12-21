import {
  CREATION_IN_PROGRESS_MESSAGE as SHARED_CREATION_IN_PROGRESS_MESSAGE,
  OPERATION_KEY_REUSE_MISMATCH_MESSAGE as SHARED_OPERATION_KEY_REUSE_MISMATCH_MESSAGE,
} from '@kilocode/session-ingest-contracts';
import { describe, expect, it } from 'vitest';
import {
  CREATION_IN_PROGRESS_MESSAGE,
  OPERATION_KEY_REUSE_MISMATCH_MESSAGE,
} from '@/lib/operation-markers';
import { isSecuritySyncRetryable } from '@/lib/security-agent-ledger';

describe('operation marker contract', () => {
  it('pins the shared wire marker values', () => {
    expect(SHARED_CREATION_IN_PROGRESS_MESSAGE).toBe('creation_in_progress');
    expect(SHARED_OPERATION_KEY_REUSE_MISMATCH_MESSAGE).toBe('operation_key_reuse_mismatch');
  });

  it('keeps the mobile raw-marker re-exports on the shared wire values', () => {
    expect(CREATION_IN_PROGRESS_MESSAGE).toBe(SHARED_CREATION_IN_PROGRESS_MESSAGE);
    expect(OPERATION_KEY_REUSE_MISMATCH_MESSAGE).toBe(SHARED_OPERATION_KEY_REUSE_MISMATCH_MESSAGE);
  });

  it('treats the shared mismatch marker as non-retryable', () => {
    expect(isSecuritySyncRetryable(new Error(SHARED_OPERATION_KEY_REUSE_MISMATCH_MESSAGE))).toBe(
      false
    );
  });
});
