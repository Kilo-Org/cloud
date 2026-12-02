import { describe, expect, it, vi } from 'vitest';
import {
  ACCOUNT_IMPORT_BATCH_MAX_ACCOUNTS,
  AccountImportBatchRequestSchema,
  validateAccountImportBatchAnswer,
} from './account-import-batch';
import type { AccountImportRequest } from './subjects';

const accounts = Array.from(
  { length: ACCOUNT_IMPORT_BATCH_MAX_ACCOUNTS },
  (_, i): AccountImportRequest => ({
    app_user_id: `batch-account-${i}`,
    primary_email: `account-${i}@example.com`,
    status: 'active',
    verified_identities: [],
    sso_authority: null,
    passkeys: [],
    source_version: 1,
  })
);

const [first, second] = accounts;
const imported = {
  outcome: 'imported',
  app_user_id: first.app_user_id,
  account_id: first.app_user_id,
};
const stale = { outcome: 'refused', app_user_id: second.app_user_id, error: 'stale' };

describe('account import batches', () => {
  it('accepts 1 to 50 valid, distinct snapshots and rejects extras or duplicates', () => {
    expect(AccountImportBatchRequestSchema.safeParse({ accounts: [first] }).success).toBe(true);
    expect(AccountImportBatchRequestSchema.safeParse({ accounts }).success).toBe(true);
    for (const input of [
      { accounts: [] },
      { accounts: [...accounts, { ...first, app_user_id: 'extra-account' }] },
      { accounts: [first, { ...first, source_version: 2 }] },
      { accounts: [first, { ...second, source_version: -1 }] },
      { accounts: [first], environment: 'production' },
    ]) {
      expect(AccountImportBatchRequestSchema.safeParse(input).success).toBe(false);
    }
  });

  it('rejects an oversized batch without inspecting its snapshots', () => {
    const readId = vi.fn(() => first.app_user_id);
    const oversized = [
      {
        ...first,
        get app_user_id() {
          return readId();
        },
      },
      ...accounts,
    ];
    expect(AccountImportBatchRequestSchema.safeParse({ accounts: oversized }).success).toBe(false);
    expect(readId).not.toHaveBeenCalled();
  });

  it('accepts a full receipt in any order and rejects missing, duplicate, foreign or altered ids', () => {
    const sent = [first, second];
    const answer = { results: [stale, imported] };
    expect(validateAccountImportBatchAnswer(sent, answer)).toEqual(answer);
    for (const results of [
      [imported],
      [imported, imported],
      [imported, stale, { ...stale, app_user_id: 'extra-account' }],
      [imported, { ...stale, app_user_id: 'foreign-account' }],
      [{ ...imported, account_id: second.app_user_id }, stale],
      [imported, { ...stale, outcome: 'not_ready' }],
    ]) {
      expect(validateAccountImportBatchAnswer(sent, { results })).toBeUndefined();
    }
  });
});
