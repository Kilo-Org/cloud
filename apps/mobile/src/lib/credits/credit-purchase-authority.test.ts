import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  admitCreditPurchaseIntent,
  canAttributeNativePurchaseOutcome,
  currentCreditPurchaseIntent,
  currentCreditPurchaseIntentFor,
  markCreditPurchaseIntentDispatched,
  registerCreditPurchaseDispatch,
  resetCreditPurchaseAuthorityForTests,
  resetCreditPurchaseIntentForTests,
  retireCreditPurchaseIntent,
  settleCreditPurchaseDispatch,
} from './credit-purchase-authority';

vi.mock('./use-store-credit-purchase', () => ({
  getPurchaseCompletionId: () => 'purchase-completion-id',
}));

function dispatchIntent(accountToken: string, productId = 'credits.usd10.v1') {
  const { intent } = admitCreditPurchaseIntent(productId, accountToken);
  markCreditPurchaseIntentDispatched(intent);
  registerCreditPurchaseDispatch(intent);
  return intent;
}

describe('credit purchase authority', () => {
  beforeEach(() => {
    resetCreditPurchaseAuthorityForTests();
  });

  it('clears foreign intent, dispatches, and ambiguity atomically on account change', () => {
    const first = dispatchIntent('account-a');
    retireCreditPurchaseIntent(first);
    const second = dispatchIntent('account-b');
    settleCreditPurchaseDispatch(first);

    const { intent, droppedForeign } = currentCreditPurchaseIntentFor('account-c');
    expect(intent).toBeNull();
    expect(droppedForeign).toBe(true);
    expect(currentCreditPurchaseIntent()).toBeNull();

    const next = dispatchIntent('account-c');
    expect(canAttributeNativePurchaseOutcome(next)).toBe(true);
    expect(canAttributeNativePurchaseOutcome(second)).toBe(false);
  });

  it('clears foreign dispatch state when admitting a request for another account', () => {
    const first = dispatchIntent('account-a');

    const next = dispatchIntent('account-b');

    expect(next).not.toBe(first);
    expect(next.accountToken).toBe('account-b');
    expect(canAttributeNativePurchaseOutcome(next)).toBe(true);
  });

  it('clears foreign dispatch state when only a retired intent remains', () => {
    const first = dispatchIntent('account-a');
    retireCreditPurchaseIntent(first);

    expect(currentCreditPurchaseIntentFor('account-b')).toEqual({
      intent: null,
      droppedForeign: true,
    });
    const next = dispatchIntent('account-b');

    expect(canAttributeNativePurchaseOutcome(next)).toBe(true);
  });

  it('clears a foreign admitted intent that was never dispatched', () => {
    const { intent } = admitCreditPurchaseIntent('credits.usd10.v1', 'account-a');

    expect(currentCreditPurchaseIntentFor('account-b')).toEqual({
      intent: null,
      droppedForeign: true,
    });
    expect(currentCreditPurchaseIntent()).toBeNull();
    expect(intent.dispatched).toBe(false);
  });

  it('keeps pooled dispatch ambiguity when retiring only the intent', () => {
    const first = dispatchIntent('account-a');
    retireCreditPurchaseIntent(first);

    expect(currentCreditPurchaseIntent()).toBeNull();
    const second = dispatchIntent('account-a');
    expect(canAttributeNativePurchaseOutcome(second)).toBe(false);
  });

  it('resets intent, sequence, dispatches, and ambiguity together', () => {
    dispatchIntent('account-a');
    resetCreditPurchaseAuthorityForTests();

    const { intent } = admitCreditPurchaseIntent('credits.usd10.v1', 'account-b');
    expect(intent.id).toBe('purchase-request-1');
    const dispatched = dispatchIntent('account-b');
    expect(dispatched).toBe(intent);
    expect(canAttributeNativePurchaseOutcome(dispatched)).toBe(true);
  });

  it('keeps the dispatch pool when the legacy intent reset runs', () => {
    dispatchIntent('account-a');
    resetCreditPurchaseIntentForTests();

    const next = dispatchIntent('account-a');
    expect(next.id).toBe('purchase-request-1');
    expect(canAttributeNativePurchaseOutcome(next)).toBe(false);
  });
});
