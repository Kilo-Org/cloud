import { describe, expect, it } from 'vitest';
import { chargeAccountRouteQuota } from '../../src/account/routes';
import { chargeBotProvisionQuota } from '../../src/bot-token/ci-account';

/**
 * The bounded caller/account quotas charged before primary database work (F-1949be04 /
 * X-40250e9245): one account or workload+bot gets a minute's allowance per isolate, further
 * calls answer a retry delay, and a different caller or a new window is unaffected.
 */

const NOW = 1_700_000_000_000;

describe('account route quota', () => {
  it('allows a minute of calls, then refuses the same account only', () => {
    const accountId = `quota-account-${NOW}`;
    for (let index = 0; index < 120; index += 1) {
      expect(chargeAccountRouteQuota(accountId, NOW)).toBeNull();
    }
    const retryAfter = chargeAccountRouteQuota(accountId, NOW);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(chargeAccountRouteQuota('quota-other-account', NOW)).toBeNull();
    expect(chargeAccountRouteQuota(accountId, NOW + 60_000)).toBeNull();
  });
});

describe('bot provision quota', () => {
  it('allows a minute of calls per workload and bot, then refuses that pair only', () => {
    for (let index = 0; index < 120; index += 1) {
      expect(chargeBotProvisionQuota('web', 'benchmark', NOW)).toBeNull();
    }
    expect(chargeBotProvisionQuota('web', 'benchmark', NOW)).toBeGreaterThanOrEqual(1);
    expect(chargeBotProvisionQuota('web', 'bouncer-watch', NOW)).toBeNull();
    expect(chargeBotProvisionQuota('web', 'benchmark', NOW + 60_000)).toBeNull();
  });
});
