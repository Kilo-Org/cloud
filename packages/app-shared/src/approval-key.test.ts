import { describe, expect, it } from 'vitest';

import {
  WIDGET_APPROVAL_KEY_BATCH_LIMIT,
  approvalKeySchema,
  deriveApprovalKey,
  encodeApprovalKeyPayload,
} from './approval-key';

describe('approval key', () => {
  it('encodes the session and permission ids as an ordered JSON tuple', () => {
    expect(encodeApprovalKeyPayload('ses_1', 'perm_1')).toBe('["ses_1","perm_1"]');
    expect(encodeApprovalKeyPayload('perm_1', 'ses_1')).toBe('["perm_1","ses_1"]');
  });

  it('derives the lowercase SHA-256 hex of the canonical payload', async () => {
    const key = await deriveApprovalKey('ses_1', 'perm_1');
    expect(key).toBe('22797c2ab13ee87d05cd55a11032df7dd8411b7eff6c8037766ceb1b271c5cc4');
    expect(approvalKeySchema.parse(key)).toBe(key);
  });

  it('delegates to a caller-supplied sha256 adapter with the canonical payload', async () => {
    const seen: string[] = [];
    const key = await deriveApprovalKey('ses_2', 'perm_2', async payload => {
      seen.push(payload);
      return 'f'.repeat(64);
    });
    expect(seen).toEqual(['["ses_2","perm_2"]']);
    expect(key).toBe('f'.repeat(64));
  });

  it('caps one batched approval-key request at 100 sessions', () => {
    expect(WIDGET_APPROVAL_KEY_BATCH_LIMIT).toBe(100);
  });
});
