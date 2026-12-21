/**
 * English wire-contract messages the web backend returns for store purchases.
 *
 * Shared by the web backend (which emits them) and the mobile store-purchase
 * classifier (which matches them verbatim to decide pending, terminal, or
 * retryable outcomes). Keeping one definition keeps the client recognition in
 * lockstep with the server; the strings are never shown or translated on mobile.
 */

export const APP_STORE_ACCOUNT_TOKEN_MISMATCH_MESSAGE =
  'App Store purchase account token does not match the signed-in user.';
export const APP_STORE_PURCHASE_NOT_LINKED_TO_ACCOUNT_MESSAGE =
  "This App Store purchase isn't linked to your Kilo account. Make sure you're signed in to the Apple ID that made the purchase, then try again.";

export const GOOGLE_PLAY_ACCOUNT_TOKEN_MISMATCH_MESSAGE =
  'Google Play purchase account token does not match the signed-in user.';
export const GOOGLE_PLAY_PURCHASE_NOT_LINKED_TO_ACCOUNT_MESSAGE =
  "This Google Play purchase isn't linked to your Kilo account. Make sure you're signed in to the Google account that made the purchase, then try again.";

export const STORE_PURCHASE_OWNED_BY_ANOTHER_ACCOUNT_MESSAGE =
  'This purchase is already linked to another Kilo account.';

export const STORE_PURCHASE_PENDING_MESSAGE = 'This Google Play purchase is still pending.';

export const STORE_PURCHASE_REFUNDED_MESSAGE =
  'This store purchase has been refunded, so Kilo cannot credit it.';

export const STORE_PURCHASE_VERIFICATION_FAILED_MESSAGE =
  'We could not verify this store purchase. Please try again.';
