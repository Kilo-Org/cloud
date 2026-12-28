import { describe, expect, it } from 'vitest';

import {
  PASSKEY_MANAGEMENT_OPERATION_SQL,
  PASSKEY_MANAGEMENT_OPERATIONS,
  passkeyManagementOperationSchema,
} from './passkey-management-operation';

describe('passkey management operation contract', () => {
  it('keeps the ordered operation list canonical', () => {
    expect(PASSKEY_MANAGEMENT_OPERATIONS).toEqual(['enroll', 'rename', 'remove']);
  });

  it('accepts only the canonical operations', () => {
    for (const operation of PASSKEY_MANAGEMENT_OPERATIONS) {
      expect(passkeyManagementOperationSchema.safeParse(operation).success).toBe(true);
    }
    for (const invalid of ['', 'delete', 'ENROLL', 'remove ']) {
      expect(passkeyManagementOperationSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('derives the SQL list literal from the canonical operation list', () => {
    expect(PASSKEY_MANAGEMENT_OPERATION_SQL).toBe("'enroll', 'rename', 'remove'");
  });
});
