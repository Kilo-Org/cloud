import { describe, expect, test } from '@jest/globals';
import {
  isExpireFreeCreditsMutationsFile,
  parseExpireFreeCreditsMutationLine,
  serializeExpireFreeCreditsMutation,
  type CreditMutation,
  type UserMutation,
} from './expire-credits-script-utils';

describe('expire free credits mutation log contract', () => {
  test('selects only expire-free-credits mutation log files', () => {
    expect(isExpireFreeCreditsMutationsFile('expire-free-credits-2026.mutations.jsonl')).toBe(true);
    expect(
      isExpireFreeCreditsMutationsFile('expire-internal-free-credits-2026.internal-mutations.jsonl')
    ).toBe(false);
    expect(isExpireFreeCreditsMutationsFile('expire-free-credits-2026.errors.jsonl')).toBe(false);
  });

  test('round-trips a credit_transaction mutation', () => {
    const mutation: CreditMutation = {
      type: 'credit_transaction',
      id: 'credit-1',
      user_id: 'user-1',
      old: { expiry_date: null, expiration_baseline_microdollars_used: null },
      new: { expiry_date: '2026-01-01T00:00:00.000Z', expiration_baseline_microdollars_used: 100 },
    };

    const line = serializeExpireFreeCreditsMutation(mutation);

    expect(line.endsWith('\n')).toBe(true);
    expect(JSON.parse(line)).toEqual(mutation);
    expect(parseExpireFreeCreditsMutationLine(line)).toEqual(mutation);
  });

  test('round-trips a kilocode_user mutation', () => {
    const mutation: UserMutation = {
      type: 'kilocode_user',
      id: 'user-1',
      old: { next_credit_expiration_at: null },
      new: { next_credit_expiration_at_input: '2026-01-01T00:00:00.000Z' },
    };

    const line = serializeExpireFreeCreditsMutation(mutation);

    expect(parseExpireFreeCreditsMutationLine(line)).toEqual(mutation);
  });

  test('rejects malformed JSON', () => {
    expect(() => parseExpireFreeCreditsMutationLine('{not json')).toThrow(/Invalid JSON/);
  });

  test.each([
    ['credit_transaction_expiry', { type: 'credit_transaction_expiry', id: 'credit-1' }],
    ['accounting_adjustment_insert', { type: 'accounting_adjustment_insert', user_id: 'user-1' }],
  ])('rejects unknown mutation type %s', (_name, record) => {
    expect(() => parseExpireFreeCreditsMutationLine(JSON.stringify(record))).toThrow();
  });

  test('rejects credit_transaction records with invalid fields', () => {
    const invalid = {
      type: 'credit_transaction',
      id: 'credit-1',
      user_id: 'user-1',
      old: { expiry_date: 123, expiration_baseline_microdollars_used: null },
      new: { expiry_date: '2026-01-01T00:00:00.000Z', expiration_baseline_microdollars_used: 100 },
    };

    expect(() => parseExpireFreeCreditsMutationLine(JSON.stringify(invalid))).toThrow();
  });

  test('rejects kilocode_user records missing required fields', () => {
    const invalid = {
      type: 'kilocode_user',
      id: 'user-1',
      old: { next_credit_expiration_at: null },
    };

    expect(() => parseExpireFreeCreditsMutationLine(JSON.stringify(invalid))).toThrow();
  });
});
