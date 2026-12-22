import { customerBillingFailureSchema } from '@kilocode/session-ingest-contracts';
import { describe, expect, it } from 'vitest';
import { billingFailureFromAdmission } from './billing-failure.js';

describe('billingFailureFromAdmission', () => {
  it('projects additive payer fields before strict validation', () => {
    const payer = { type: 'user' as const, id: 'user-1', futureField: 'extra' };

    const failure = billingFailureFromAdmission(payer, { code: 'insufficient_credits' });

    expect(failure.payer).toEqual({ type: 'user', id: 'user-1' });
    expect(customerBillingFailureSchema.parse(failure)).toEqual(failure);
  });
});
