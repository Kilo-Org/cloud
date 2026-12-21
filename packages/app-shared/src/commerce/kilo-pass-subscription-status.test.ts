import { describe, expect, it } from 'vitest';

import {
  KILO_PASS_ENDED_SUBSCRIPTION_STATUSES,
  KILO_PASS_TERMINAL_SUBSCRIPTION_STATUSES,
  isKiloPassSubscriptionEndedStatus,
  isKiloPassSubscriptionTerminalStatus,
  type KiloPassEndedSubscriptionStatus,
} from './kilo-pass-subscription-status';

describe('kilo pass ended subscription status', () => {
  it('contains exactly the ended provider statuses', () => {
    expect(KILO_PASS_ENDED_SUBSCRIPTION_STATUSES).toEqual([
      'canceled',
      'unpaid',
      'incomplete_expired',
    ]);
  });

  it('classifies the ended statuses and nothing else', () => {
    for (const status of ['canceled', 'unpaid', 'incomplete_expired']) {
      expect(isKiloPassSubscriptionEndedStatus(status)).toBe(true);
    }
    for (const status of [
      'active',
      'incomplete',
      'trialing',
      'past_due',
      'paused',
      'unknown-status',
    ]) {
      expect(isKiloPassSubscriptionEndedStatus(status)).toBe(false);
    }
  });

  it('narrows to the ended union', () => {
    const statuses = ['canceled', 'unpaid', 'incomplete_expired', 'active'];

    const ended = statuses.map(status =>
      isKiloPassSubscriptionEndedStatus(status) ? status : null
    ) satisfies (KiloPassEndedSubscriptionStatus | null)[];

    expect(ended).toEqual(['canceled', 'unpaid', 'incomplete_expired', null]);

    // @ts-expect-error 'active' is not an ended status.
    const notEnded: KiloPassEndedSubscriptionStatus = 'active';
    expect(isKiloPassSubscriptionEndedStatus(notEnded)).toBe(false);
  });
});

describe('kilo pass terminal subscription status', () => {
  it('keeps the narrower Subscription Center terminal subset', () => {
    expect(KILO_PASS_TERMINAL_SUBSCRIPTION_STATUSES).toEqual(['canceled', 'incomplete_expired']);
    expect(isKiloPassSubscriptionTerminalStatus('canceled')).toBe(true);
    expect(isKiloPassSubscriptionTerminalStatus('incomplete_expired')).toBe(true);
    expect(isKiloPassSubscriptionTerminalStatus('unpaid')).toBe(false);
    expect(isKiloPassSubscriptionTerminalStatus('active')).toBe(false);
  });

  it('only contains statuses from the canonical ended set', () => {
    for (const terminal of KILO_PASS_TERMINAL_SUBSCRIPTION_STATUSES) {
      expect(KILO_PASS_ENDED_SUBSCRIPTION_STATUSES).toContain(terminal);
    }
  });
});
