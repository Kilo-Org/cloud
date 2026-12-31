import { describe, expect, it } from 'vitest';

import {
  CREDIT_PURCHASE_CHANNELS,
  creditPurchaseChannel,
  type CreditPurchaseChannel,
} from './credit-purchase-channel';

describe('creditPurchaseChannel', () => {
  it('exposes every purchase channel', () => {
    expect(CREDIT_PURCHASE_CHANNELS).toEqual(['card', 'app_store', 'google_play', 'other']);
  });

  it.each([
    ['apple', 'app_store'],
    ['google_play', 'google_play'],
    ['stripe', 'card'],
    [null, 'card'],
    ['pass', 'other'],
    ['admin', 'other'],
    ['unknown', 'other'],
  ] satisfies Array<[string | null, CreditPurchaseChannel]>)(
    'maps %s to %s',
    (source, expected) => {
      expect(creditPurchaseChannel(source)).toBe(expected);
    }
  );
});
