import {
  EXPIRE_FREE_CREDITS_MUTATION_LOG_PREFIX,
  EXPIRE_FREE_CREDITS_MUTATION_LOG_SUFFIX,
  isExpireFreeCreditsMutationLogFile,
  parseExpireFreeCreditsMutationLine,
  serializeExpireFreeCreditsMutation,
  type ExpireFreeCreditsMutation,
} from './expire-credits-script-utils';

const creditMutation: ExpireFreeCreditsMutation = {
  type: 'credit_transaction',
  id: '00000000-0000-4000-8000-000000000001',
  user_id: 'user-1',
  old: {
    expiry_date: null,
    expiration_baseline_microdollars_used: null,
  },
  new: {
    expiry_date: '2026-04-17T00:00:00.000Z',
    expiration_baseline_microdollars_used: 500_000,
  },
};

const userMutation: ExpireFreeCreditsMutation = {
  type: 'kilocode_user',
  id: 'user-1',
  old: {
    next_credit_expiration_at: null,
  },
  new: {
    next_credit_expiration_at_input: '2026-04-17T00:00:00.000Z',
  },
};

describe('expire-free-credits mutation log contract', () => {
  it('round-trips supported mutation records', () => {
    for (const mutation of [creditMutation, userMutation]) {
      const serialized = serializeExpireFreeCreditsMutation(mutation);
      expect(parseExpireFreeCreditsMutationLine(serialized)).toEqual(mutation);
    }
  });

  it('rejects malformed JSON with the line number', () => {
    expect(() => parseExpireFreeCreditsMutationLine('{not json', 4)).toThrow(/line 4/);
  });

  it('rejects schema-invalid records with the line number', () => {
    const invalidBaseline = JSON.stringify({
      ...creditMutation,
      new: { expiry_date: '2026-04-17T00:00:00.000Z', expiration_baseline_microdollars_used: 1.5 },
    });
    expect(() => parseExpireFreeCreditsMutationLine(invalidBaseline, 7)).toThrow(/line 7/);

    const emptyId = JSON.stringify({ ...userMutation, id: '' });
    expect(() => parseExpireFreeCreditsMutationLine(emptyId, 8)).toThrow(/line 8/);
  });

  it('rejects sibling and unknown mutation types with the line number', () => {
    const siblingRecords = [
      {
        type: 'credit_transaction_expiry',
        id: 'credit-1',
        user_id: 'user-1',
        old: { expiry_date: null, expiration_baseline_microdollars_used: null },
        new: { expiry_date: '2026-04-17T00:00:00.000Z', expiration_baseline_microdollars_used: 0 },
      },
      {
        type: 'accounting_adjustment_insert',
        user_id: 'user-1',
        amount_microdollars: 1_000,
      },
    ];

    for (const record of siblingRecords) {
      expect(() => parseExpireFreeCreditsMutationLine(JSON.stringify(record), 2)).toThrow(/line 2/);
    }
  });

  it('validates records on the writer side', () => {
    expect(() =>
      serializeExpireFreeCreditsMutation({
        ...creditMutation,
        new: {
          expiry_date: '2026-04-17T00:00:00.000Z',
          expiration_baseline_microdollars_used: 1.5,
        },
      })
    ).toThrow();

    expect(() =>
      serializeExpireFreeCreditsMutation({
        type: 'credit_transaction_expiry',
      } as unknown as ExpireFreeCreditsMutation)
    ).toThrow();
  });

  it('matches only expire-free-credits mutation log filenames', () => {
    expect(EXPIRE_FREE_CREDITS_MUTATION_LOG_PREFIX).toBe('expire-free-credits-');
    expect(EXPIRE_FREE_CREDITS_MUTATION_LOG_SUFFIX).toBe('.mutations.jsonl');
    expect(
      isExpireFreeCreditsMutationLogFile(
        'expire-free-credits-2026-04-17T00-00-00.000Z.mutations.jsonl'
      )
    ).toBe(true);
    expect(
      isExpireFreeCreditsMutationLogFile(
        'expire-internal-free-credits-2026-04-17T00-00-00.000Z.mutations.jsonl'
      )
    ).toBe(false);
    expect(
      isExpireFreeCreditsMutationLogFile(
        'expire-internal-free-credits-2026-04-17T00-00-00.000Z.internal-mutations.jsonl'
      )
    ).toBe(false);
  });
});
