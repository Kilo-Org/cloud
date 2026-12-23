import { describe, expect, it } from 'vitest';
import { ROW_MAINTENANCE_BATCH, errorFields } from '../../src/audit/maintenance';
import { ROW_MAINTENANCE_KINDS } from '../../src/audit/outbox';
import { ROW_MAINTENANCE_BATCH as CANONICAL_BATCH } from '../../src/audit/row-maintenance';
import { IdentityStoreError } from '../../src/db/client';

describe('row-maintenance contract', () => {
  it('derives the cron step list from the handler map in the stable order', () => {
    expect(ROW_MAINTENANCE_KINDS).toEqual([
      'oauth_rows',
      'sign_in_rows',
      'provider_sign_in_rows',
      'subject_operation_rows',
      'attestation_rows',
      'third_party_client_rows',
      'runtime_delegations',
      'bot_runtime_delegations',
      'workspace_grants',
    ]);
  });

  it('re-exports the single batch constant used by the deleters', () => {
    expect(ROW_MAINTENANCE_BATCH).toBe(CANONICAL_BATCH);
  });
});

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
