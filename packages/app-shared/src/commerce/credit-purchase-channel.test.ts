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
    // A legacy top-up recorded before the column existed is still a card
    // purchase; the receipt lookup decides whether a receipt exists.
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
