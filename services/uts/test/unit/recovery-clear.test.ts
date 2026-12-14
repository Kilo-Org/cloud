import { describe, expect, it } from 'vitest';
import { UTS_RECOVERY_CLEAR_REFUSAL_ERRORS } from '@kilocode/uts-contracts';
import { IdentityStoreError, type IdentityStore } from '../../src/db/client';
import { clearCredentialRecovery } from '../../src/recovery/store';

/** The 60-second block floor `uts.clear_credential_recovery` enforces in the database. */
const ENFORCED_BLOCK_FLOOR_SECONDS = 60;

function storeThrowing(constraint: string): IdentityStore {
  const failure = new IdentityStoreError('permanent', {
    sqlState: '23514',
    constraint,
    table: undefined,
    systemCode: undefined,
  });
  return {
    transaction: async (work: (tx: never) => Promise<unknown>) =>
      work({
        execute: async () => {
          throw failure;
        },
      } as never),
  } as unknown as IdentityStore;
}

const input = {
  environment: 'production' as const,
  subject: 'fixture-user',
  operationId: '00000000-0000-4000-8000-000000000001',
  sourceVersion: 1,
  accountId: 'operator-user',
  sessionId: '00000000-0000-4000-8000-000000000002',
};

describe('credential recovery clear refusals', () => {
  it('maps every database refusal constraint to its contract error', async () => {
    const mappings: readonly (readonly [string, string])[] = [
      ['credential_recovery_not_required', 'not_quarantined'],
      ['credential_recovery_no_account', 'unknown_subject'],
      ['credential_recovery_hold_active', 'hold_active'],
      ['credential_recovery_mailbox_pending', 'mailbox_pending'],
      ['credential_recovery_stale_version', 'stale_version'],
      ['credential_recovery_operation_conflict', 'operation_conflict'],
    ];
    expect(mappings.map(([, error]) => error).sort()).toEqual(
      [...UTS_RECOVERY_CLEAR_REFUSAL_ERRORS].sort()
    );
    for (const [constraint, error] of mappings) {
      expect(await clearCredentialRecovery(storeThrowing(constraint), input)).toEqual({
        status: 'refused',
        error,
      });
    }
  });

  it('reports a retry wait at or after the enforced block floor', async () => {
    const outcome = await clearCredentialRecovery(
      storeThrowing('credential_recovery_block_too_recent'),
      input
    );
    expect(outcome.status).toBe('block_too_recent');
    if (outcome.status === 'block_too_recent')
      expect(outcome.retryAfterSeconds).toBeGreaterThanOrEqual(ENFORCED_BLOCK_FLOOR_SECONDS);
  });
});
