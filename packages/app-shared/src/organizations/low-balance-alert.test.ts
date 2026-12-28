import { describe, expect, it } from 'vitest';

import {
  MINIMUM_BALANCE_ALERT_EMAIL_MAX_LENGTH,
  MINIMUM_BALANCE_ALERT_MAX_RECIPIENTS,
  minimumBalanceAlertEmailSchema,
  minimumBalanceAlertEmailsSchema,
} from './low-balance-alert';

function addressOfLength(length: number): string {
  const domain = 'b'.repeat(63) + '.' + 'c'.repeat(63) + '.' + 'd'.repeat(63) + '.com';
  const padding = 'f'.repeat(length - 'a@'.length - domain.length);
  return `a@${padding}${domain}`;
}

describe('minimum balance alert recipient schema', () => {
  it('accepts a valid address and rejects a malformed one', () => {
    expect(minimumBalanceAlertEmailSchema.safeParse('owner@example.com').success).toBe(true);
    expect(minimumBalanceAlertEmailSchema.safeParse('not-an-address').success).toBe(false);
  });

  it('accepts an address at the length limit and rejects one past it', () => {
    const atLimit = addressOfLength(MINIMUM_BALANCE_ALERT_EMAIL_MAX_LENGTH);
    expect(atLimit).toHaveLength(MINIMUM_BALANCE_ALERT_EMAIL_MAX_LENGTH);
    expect(minimumBalanceAlertEmailSchema.safeParse(atLimit).success).toBe(true);

    const overLimit = addressOfLength(MINIMUM_BALANCE_ALERT_EMAIL_MAX_LENGTH + 1);
    expect(minimumBalanceAlertEmailSchema.safeParse(overLimit).success).toBe(false);
  });

  it('accepts the recipient limit and rejects a longer list', () => {
    const atLimit = Array.from(
      { length: MINIMUM_BALANCE_ALERT_MAX_RECIPIENTS },
      (_, i) => `owner${i}@example.com`
    );
    expect(minimumBalanceAlertEmailsSchema.safeParse(atLimit).success).toBe(true);
    expect(
      minimumBalanceAlertEmailsSchema.safeParse([...atLimit, 'extra@example.com']).success
    ).toBe(false);
  });
});
