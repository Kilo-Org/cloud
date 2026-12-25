import { describe, expect, it } from 'vitest';

import {
  PASSKEY_MANAGEMENT_OPERATIONS,
  PasskeyManagementOperationSchema,
} from './passkey-management';

describe('passkey management operation contract', () => {
  it('keeps the wire vocabulary and ordering', () => {
    expect(PASSKEY_MANAGEMENT_OPERATIONS).toEqual(['enroll', 'rename', 'remove']);
  });

  it('accepts exactly the canonical operations', () => {
    expect(PasskeyManagementOperationSchema.options).toEqual([...PASSKEY_MANAGEMENT_OPERATIONS]);
    for (const operation of PASSKEY_MANAGEMENT_OPERATIONS) {
      expect(PasskeyManagementOperationSchema.safeParse(operation).success).toBe(true);
    }
    for (const operation of ['ENROLL', 'delete', '', 'add']) {
      expect(PasskeyManagementOperationSchema.safeParse(operation).success).toBe(false);
    }
  });
});
