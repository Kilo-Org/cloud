import { describe, expect, it } from 'vitest';
import { errorFields } from '../../src/audit/maintenance';
import { IdentityStoreError } from '../../src/db/client';

describe('maintenance errorFields', () => {
  it('keeps the connection system code beside the SQLSTATE details', () => {
    const error = new IdentityStoreError('retryable', {
      sqlState: undefined,
      constraint: undefined,
      table: undefined,
      systemCode: 'ETIMEDOUT',
    });
    expect(errorFields(error)).toEqual({
      error: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: undefined,
      constraint: undefined,
      table: undefined,
      systemCode: 'ETIMEDOUT',
    });
  });
});
