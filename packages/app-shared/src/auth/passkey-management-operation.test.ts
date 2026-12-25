import { describe, expect, it } from 'vitest';

import {
  PASSKEY_MANAGEMENT_OPERATION_SQL,
  PASSKEY_MANAGEMENT_OPERATIONS,
} from './passkey-management-operation';

describe('passkey management operation contract', () => {
  it('keeps the exact ordered wire values', () => {
    expect(PASSKEY_MANAGEMENT_OPERATIONS).toEqual(['enroll', 'rename', 'remove']);
  });

  it('derives the SQL list literal from the operation list', () => {
    expect(PASSKEY_MANAGEMENT_OPERATION_SQL).toBe("'enroll', 'rename', 'remove'");
  });
});
