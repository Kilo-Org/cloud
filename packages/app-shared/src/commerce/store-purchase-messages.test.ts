import { describe, expect, it } from 'vitest';

import {
  APP_STORE_ACCOUNT_TOKEN_MISMATCH_MESSAGE,
  APP_STORE_PURCHASE_NOT_LINKED_TO_ACCOUNT_MESSAGE,
  GOOGLE_PLAY_ACCOUNT_TOKEN_MISMATCH_MESSAGE,
  GOOGLE_PLAY_PURCHASE_NOT_LINKED_TO_ACCOUNT_MESSAGE,
  STORE_PURCHASE_OWNED_BY_ANOTHER_ACCOUNT_MESSAGE,
  STORE_PURCHASE_PENDING_MESSAGE,
  STORE_PURCHASE_REFUNDED_MESSAGE,
  STORE_PURCHASE_VERIFICATION_FAILED_MESSAGE,
} from './store-purchase-messages';

// The mobile client matches these backend strings verbatim. Pin each one so an
// edit to the shared contract cannot silently break client-side classification
// without also updating the wire-compatibility expectation here.
describe('store purchase wire messages', () => {
  it('keeps each backend message byte-for-byte stable', () => {
    expect(APP_STORE_ACCOUNT_TOKEN_MISMATCH_MESSAGE).toBe(
      'App Store purchase account token does not match the signed-in user.'
    );
    expect(APP_STORE_PURCHASE_NOT_LINKED_TO_ACCOUNT_MESSAGE).toBe(
      "This App Store purchase isn't linked to your Kilo account. Make sure you're signed in to the Apple ID that made the purchase, then try again."
    );
    expect(GOOGLE_PLAY_ACCOUNT_TOKEN_MISMATCH_MESSAGE).toBe(
      'Google Play purchase account token does not match the signed-in user.'
    );
    expect(GOOGLE_PLAY_PURCHASE_NOT_LINKED_TO_ACCOUNT_MESSAGE).toBe(
      "This Google Play purchase isn't linked to your Kilo account. Make sure you're signed in to the Google account that made the purchase, then try again."
    );
    expect(STORE_PURCHASE_OWNED_BY_ANOTHER_ACCOUNT_MESSAGE).toBe(
      'This purchase is already linked to another Kilo account.'
    );
    expect(STORE_PURCHASE_PENDING_MESSAGE).toBe('This Google Play purchase is still pending.');
    expect(STORE_PURCHASE_REFUNDED_MESSAGE).toBe(
      'This store purchase has been refunded, so Kilo cannot credit it.'
    );
    expect(STORE_PURCHASE_VERIFICATION_FAILED_MESSAGE).toBe(
      'We could not verify this store purchase. Please try again.'
    );
  });
});
