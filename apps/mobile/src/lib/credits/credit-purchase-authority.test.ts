import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  admitCreditPurchaseIntent,
  canAttributeNativePurchaseOutcome,
  currentCreditPurchaseIntent,
  currentCreditPurchaseIntentFor,
  markCreditPurchaseIntentDispatched,
  registerCreditPurchaseDispatch,
  resetCreditPurchaseAuthorityForTests,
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
    dispatchIntent('account-a');

    const next = dispatchIntent('account-b');

    expect(canAttributeNativePurchaseOutcome(next)).toBe(true);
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
    expect(canAttributeNativePurchaseOutcome(intent)).toBe(false);
  });
});
