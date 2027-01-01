import { describe, expect, it } from 'vitest';

import {
  CREDIT_PURCHASE_CHANNELS,
  creditPurchaseChannel,
  type CreditPurchaseChannel,
} from './credit-purchase-channel';

describe('CREDIT_PURCHASE_CHANNELS', () => {
  it('lists the canonical purchase channels', () => {
    expect(CREDIT_PURCHASE_CHANNELS).toEqual(['card', 'app_store', 'google_play', 'other']);
  });
});

describe('creditPurchaseChannel', () => {
  it.each([
    ['apple', 'app_store'],
    ['google_play', 'google_play'],
    ['stripe', 'card'],
    [null, 'card'],
    ['pass', 'other'],
    ['', 'other'],
  ] as const)('maps %o to %s', (source, expected) => {
    const channel: CreditPurchaseChannel = creditPurchaseChannel(source);
    expect(channel).toBe(expected);
    expect(CREDIT_PURCHASE_CHANNELS).toContain(channel);
  });
});
