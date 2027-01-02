/* eslint-disable max-lines -- One suite pins the whole store purchase lifecycle: request shapes, completion order, error mapping and recovery. */

import { type Purchase } from 'expo-iap';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { STORE_PURCHASE_PENDING_MESSAGE } from '@kilocode/app-shared/commerce';

import { type StoreCreditProduct } from './store-products';
import {
  createStoreCreditPurchaseActions,
  CREDIT_PURCHASE_FAILED_KEY,
  CREDIT_PURCHASE_OWNED_BY_ANOTHER_ACCOUNT_KEY,
  CREDIT_PURCHASE_OWNED_BY_ANOTHER_ACCOUNT_PLAY_KEY,
  getStoreCreditPurchaseErrorMessageKey,
  isRecoverableCreditPurchase,
  resetInlinePurchaseErrorOwnership,
  resetPurchaseErrorToastDedup,
  resetTerminalPurchaseRejections,
  showDedupedPurchaseError,
} from './use-store-credit-purchase';

vi.mock('expo-iap', () => ({
  ErrorCode: {
    AlreadyOwned: 'already-owned',
    BillingUnavailable: 'billing-unavailable',
    DeferredPayment: 'deferred-payment',
    Pending: 'pending',
    UserCancelled: 'user-cancelled',
  },
}));

const mockedToasts = vi.hoisted(() => ({
  error: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
}));
const announceForAccessibility = vi.hoisted(() => vi.fn());

vi.mock('sonner-native', () => ({ toast: mockedToasts }));

vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility },
}));

const APP_STORE_ACCOUNT_TOKEN_MISMATCH_MESSAGE =
  'App Store purchase account token does not match the signed-in user.';
const GOOGLE_PLAY_ACCOUNT_TOKEN_MISMATCH_MESSAGE =
  'Google Play purchase account token does not match the signed-in user.';
const STORE_PURCHASE_OWNED_BY_ANOTHER_ACCOUNT_MESSAGE =
  'This purchase is already linked to another Kilo account.';
const STORE_PURCHASE_VERIFICATION_FAILED_MESSAGE =
  'We could not verify this store purchase. Please try again.';
const STORE_PURCHASE_REFUNDED_MESSAGE =
  'This store purchase has been refunded, so Kilo cannot credit it.';

const APPLE_PRODUCT_ID = 'credits.usd10.v1';
const GOOGLE_PRODUCT_ID = 'credits_usd10';
const APP_ACCOUNT_TOKEN = '550e8400-e29b-41d4-a716-446655440000';

const creditPack: StoreCreditProduct = {
  backend: {
    amountUsd: 10,
    appleProductId: APPLE_PRODUCT_ID,
    googleProductId: GOOGLE_PRODUCT_ID,
  },
  storeProductId: APPLE_PRODUCT_ID,
  displayPrice: '$10.99',
};

function createPurchase(overrides: Partial<Purchase> = {}): Purchase {
  return {
    id: 'purchase-1',
    ids: null,
    isAutoRenewing: false,
    productId: APPLE_PRODUCT_ID,
    purchaseState: 'purchased',
    purchaseToken: 'signed-jws',
    quantity: 1,
    store: 'apple',
    storeId: 'apple',
    transactionDate: Date.now(),
    transactionId: 'tx-1',
    ...overrides,
  };
}

function createActions(
  overrides: Partial<Parameters<typeof createStoreCreditPurchaseActions>[0]> = {}
) {
  return createStoreCreditPurchaseActions({
    storefront: 'app_store',
    appAccountToken: APP_ACCOUNT_TOKEN,
    creditPackAppleProductIds: [APPLE_PRODUCT_ID],
    creditPackGoogleProductIds: [GOOGLE_PRODUCT_ID],
    completeAppStorePurchase: vi.fn().mockResolvedValue({ alreadyProcessed: false }),
    completePlayPurchase: vi.fn().mockResolvedValue({ alreadyProcessed: false }),
    finishTransaction: vi.fn().mockResolvedValue(undefined),
    invalidateAfterCompletion: vi.fn(),
    isAccountCurrent: () => true,
    requestPurchase: vi.fn().mockResolvedValue(null),
    showError: () => undefined,
    ...overrides,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetPurchaseErrorToastDedup();
  resetInlinePurchaseErrorOwnership();
  resetTerminalPurchaseRejections();
});

afterEach(() => {
  // The toast dedupe suite pins the clock with `vi.setSystemTime`; restore the
  // real one so no later case reads a frozen `Date.now()`.
  vi.useRealTimers();
});

/**
 * `showDedupedPurchaseError` is the one place a purchase failure becomes a
 * toast. Two rules are user-visible: a failure that repeats inside the dedupe
 * window must stay one toast (a retry storm must not stack them), and the same
 * failure after the window must toast again (a second, deliberate attempt is
 * not silence).
 */
describe('showDedupedPurchaseError', () => {
  // Mirrors `PURCHASE_ERROR_TOAST_DEDUPE_MS` in the module under test.
  const DEDUPE_WINDOW_MS = 1500;
  const FIRST_TOAST_AT = new Date('2026-01-01T00:00:00.000Z');

  function setClockAt(offsetMs: number) {
    vi.setSystemTime(new Date(FIRST_TOAST_AT.getTime() + offsetMs));
  }

  beforeEach(() => {
    vi.setSystemTime(FIRST_TOAST_AT);
    mockedToasts.error.mockClear();
    announceForAccessibility.mockClear();
  });

  it('toasts and announces the first purchase failure', () => {
    showDedupedPurchaseError(CREDIT_PURCHASE_FAILED_KEY);

    expect(mockedToasts.error).toHaveBeenCalledTimes(1);
    expect(mockedToasts.error).toHaveBeenCalledWith(CREDIT_PURCHASE_FAILED_KEY, undefined);
    expect(announceForAccessibility).toHaveBeenCalledTimes(1);
    expect(announceForAccessibility).toHaveBeenCalledWith(CREDIT_PURCHASE_FAILED_KEY);
  });

  it('swallows the same failure aimed at the user again inside the window', () => {
    showDedupedPurchaseError(CREDIT_PURCHASE_FAILED_KEY);
    setClockAt(500);
    showDedupedPurchaseError(CREDIT_PURCHASE_FAILED_KEY);

    expect(mockedToasts.error).toHaveBeenCalledTimes(1);
    expect(announceForAccessibility).toHaveBeenCalledTimes(1);
  });

  it('toasts the same failure again once the window has passed', () => {
    showDedupedPurchaseError(CREDIT_PURCHASE_FAILED_KEY);
    setClockAt(DEDUPE_WINDOW_MS + 100);
    showDedupedPurchaseError(CREDIT_PURCHASE_FAILED_KEY);

    expect(mockedToasts.error).toHaveBeenCalledTimes(2);
    expect(mockedToasts.error).toHaveBeenLastCalledWith(CREDIT_PURCHASE_FAILED_KEY, undefined);
    expect(announceForAccessibility).toHaveBeenCalledTimes(2);
    expect(announceForAccessibility).toHaveBeenLastCalledWith(CREDIT_PURCHASE_FAILED_KEY);
  });

  it('toasts a different failure inside the window', () => {
    showDedupedPurchaseError(CREDIT_PURCHASE_FAILED_KEY);
    setClockAt(500);
    showDedupedPurchaseError(CREDIT_PURCHASE_OWNED_BY_ANOTHER_ACCOUNT_KEY);

    expect(mockedToasts.error).toHaveBeenCalledTimes(2);
    expect(mockedToasts.error).toHaveBeenLastCalledWith(
      CREDIT_PURCHASE_OWNED_BY_ANOTHER_ACCOUNT_KEY,
      undefined
    );
    expect(announceForAccessibility).toHaveBeenCalledTimes(2);
    expect(announceForAccessibility).toHaveBeenLastCalledWith(
      CREDIT_PURCHASE_OWNED_BY_ANOTHER_ACCOUNT_KEY
    );
  });
});

describe('createStoreCreditPurchaseActions.purchase', () => {
  it('requests an App Store in-app purchase with the account token', async () => {
    const requestPurchase = vi.fn().mockResolvedValue(null);
    const actions = createActions({ requestPurchase });

    expect(await actions.purchase(creditPack)).toEqual({ started: true });
    expect(requestPurchase).toHaveBeenCalledWith({
      request: {
        apple: { appAccountToken: APP_ACCOUNT_TOKEN, sku: APPLE_PRODUCT_ID },
      },
      type: 'in-app',
    });
  });

  it('requests a Google Play in-app purchase with the obfuscated account id', async () => {
    const requestPurchase = vi.fn().mockResolvedValue(null);
    const actions = createActions({ storefront: 'play', requestPurchase });

    expect(await actions.purchase({ ...creditPack, storeProductId: GOOGLE_PRODUCT_ID })).toEqual({
      started: true,
    });
    expect(requestPurchase).toHaveBeenCalledWith({
      request: {
        google: {
          obfuscatedAccountId: APP_ACCOUNT_TOKEN,
          skus: [GOOGLE_PRODUCT_ID],
        },
      },
      type: 'in-app',
    });
  });

  it('does not request a purchase for a pack the store did not price', async () => {
    const requestPurchase = vi.fn();
    const actions = createActions({ requestPurchase });

    expect(await actions.purchase({ ...creditPack, storeProductId: null })).toEqual({
      started: false,
      failure: null,
    });
    expect(requestPurchase).not.toHaveBeenCalled();
  });

  it('reports a user cancel as no outcome rather than a failure', async () => {
    const showError = vi.fn();
    const actions = createActions({
      requestPurchase: vi.fn().mockRejectedValue({
        code: 'user-cancelled',
        message: 'User cancelled the purchase',
      }),
      showError: message => {
        showError(message);
      },
    });

    // A cancel is not a failure: the owner leaves the row idle instead of
    // inventing copy for a purchase the person chose not to make.
    expect(await actions.purchase(creditPack)).toEqual({ started: false, failure: null });
    expect(showError).not.toHaveBeenCalled();
  });

  it('returns the store-timeout failure with the storefront’s own copy key', async () => {
    vi.useFakeTimers();
    try {
      const actions = createActions({
        // A store call that never settles is what the deadline bounds.
        requestPurchase: vi.fn(() => new Promise(() => undefined)),
      });
      const pending = actions.purchase(creditPack);
      await vi.advanceTimersByTimeAsync(15_000);

      expect(await pending).toEqual({
        started: false,
        failure: { kind: 'store-timeout', messageKey: 'credits.storeTimedOut' },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns the Play timeout copy on the Play storefront', async () => {
    vi.useFakeTimers();
    try {
      const actions = createActions({
        storefront: 'play',
        requestPurchase: vi.fn(() => new Promise(() => undefined)),
      });
      const pending = actions.purchase({ ...creditPack, storeProductId: GOOGLE_PRODUCT_ID });
      await vi.advanceTimersByTimeAsync(15_000);

      expect(await pending).toEqual({
        started: false,
        failure: { kind: 'store-timeout', messageKey: 'credits.storeTimedOutPlay' },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers the outstanding transaction when the store says the pack is already owned', async () => {
    const recoverOwnedPurchase = vi.fn().mockResolvedValue(true);
    const showError = vi.fn();
    const actions = createActions({
      requestPurchase: vi.fn().mockRejectedValue({
        code: 'already-owned',
        message: 'Item already owned',
      }),
      recoverOwnedPurchase,
      showError: message => {
        showError(message);
      },
    });

    expect(await actions.purchase(creditPack)).toEqual({ started: false, failure: null });
    expect(recoverOwnedPurchase).toHaveBeenCalledTimes(1);
    // The recovery completed the purchase, so no failure is reported — and never
    // the different-account copy for a purchase the same user already made.
    expect(showError).not.toHaveBeenCalled();
  });

  it('reports a generic failure when the already-owned recovery finds nothing', async () => {
    const showError = vi.fn();
    const actions = createActions({
      requestPurchase: vi.fn().mockRejectedValue({
        code: 'already-owned',
        message: 'Item already owned',
      }),
      recoverOwnedPurchase: vi.fn().mockResolvedValue(false),
      showError: message => {
        showError(message);
      },
    });

    expect(await actions.purchase(creditPack)).toEqual({
      started: false,
      failure: { kind: 'purchase-refused', messageKey: CREDIT_PURCHASE_FAILED_KEY },
    });
    // The owner is the one place that toasts and publishes.
    expect(showError).not.toHaveBeenCalled();
  });
});

describe('createStoreCreditPurchaseActions completion', () => {
  it('completes an iOS purchase with the signed transaction JWS and then finishes it', async () => {
    const purchase = createPurchase();
    const completeAppStorePurchase = vi.fn().mockResolvedValue({ alreadyProcessed: false });
    const finishTransaction = vi.fn().mockResolvedValue(undefined);
    const invalidateAfterCompletion = vi.fn();
    const actions = createActions({
      completeAppStorePurchase,
      finishTransaction,
      invalidateAfterCompletion,
    });

    expect(await actions.handlePurchaseSuccess(purchase)).toEqual({ status: 'completed' });

    expect(completeAppStorePurchase).toHaveBeenCalledWith({ signedTransactionJws: 'signed-jws' });
    expect(finishTransaction).toHaveBeenCalledWith({ purchase, isConsumable: true });
    expect(invalidateAfterCompletion).toHaveBeenCalledTimes(1);
  });

  it('completes an Android purchase with productId and purchaseToken', async () => {
    const purchase = createPurchase({
      store: 'google',
      storeId: 'play',
      productId: GOOGLE_PRODUCT_ID,
      purchaseToken: 'play-token',
    });
    const completePlayPurchase = vi.fn().mockResolvedValue({ alreadyProcessed: false });
    const finishTransaction = vi.fn().mockResolvedValue(undefined);
    const actions = createActions({
      storefront: 'play',
      completePlayPurchase,
      finishTransaction,
    });

    expect(await actions.handlePurchaseSuccess(purchase)).toEqual({ status: 'completed' });

    expect(completePlayPurchase).toHaveBeenCalledWith({
      productId: GOOGLE_PRODUCT_ID,
      purchaseToken: 'play-token',
    });
    expect(finishTransaction).toHaveBeenCalledWith({ purchase, isConsumable: true });
  });

  it('keeps a pending purchase queued and completes the later approval once', async () => {
    // Play delivers a slow test card's purchase as `pending` immediately and
    // again as `purchased` once it is approved. The first delivery must not
    // reach the backend, finish the transaction, announce, or report a failure.
    const pending = createPurchase({
      store: 'google',
      storeId: 'play',
      productId: GOOGLE_PRODUCT_ID,
      purchaseToken: 'play-token',
      purchaseState: 'pending',
    });
    const completePlayPurchase = vi.fn().mockResolvedValue({ alreadyProcessed: false });
    const finishTransaction = vi.fn().mockResolvedValue(undefined);
    const invalidateAfterCompletion = vi.fn();
    const onPurchaseCompleted = vi.fn();
    const showError = vi.fn();
    const actions = createActions({
      storefront: 'play',
      completePlayPurchase,
      finishTransaction,
      invalidateAfterCompletion,
      onPurchaseCompleted: () => {
        onPurchaseCompleted();
      },
      showError: message => {
        showError(message);
      },
    });

    expect(await actions.handlePurchaseSuccess(pending)).toEqual({ status: 'pending' });
    expect(completePlayPurchase).not.toHaveBeenCalled();
    expect(finishTransaction).not.toHaveBeenCalled();
    expect(onPurchaseCompleted).not.toHaveBeenCalled();
    expect(showError).not.toHaveBeenCalled();

    // The store approves the same transaction and re-delivers it as purchased:
    // exactly one grant, one finish and one announcement.
    const approved = { ...pending, purchaseState: 'purchased' as const };
    expect(await actions.handlePurchaseSuccess(approved)).toEqual({ status: 'completed' });
    expect(completePlayPurchase).toHaveBeenCalledTimes(1);
    expect(finishTransaction).toHaveBeenCalledTimes(1);
    expect(onPurchaseCompleted).toHaveBeenCalledTimes(1);
    expect(invalidateAfterCompletion).toHaveBeenCalledTimes(1);
  });

  it('does not remember a pending purchase as terminally refused', async () => {
    const pending = createPurchase({ purchaseState: 'pending' });
    const completeAppStorePurchase = vi.fn().mockResolvedValue({ alreadyProcessed: false });
    const actions = createActions({ completeAppStorePurchase });

    await actions.handlePurchaseSuccess(pending);

    // The approved delivery of the same transaction id is still posted: a
    // pending purchase must never enter the terminal-refusal memory, or the
    // charge approved a moment later would be skipped forever.
    const approved = { ...pending, purchaseState: 'purchased' as const };
    expect(await actions.recoverPurchases([approved])).toEqual([approved]);
    expect(completeAppStorePurchase).toHaveBeenCalledTimes(1);
  });

  it('treats a still-pending Play refusal as retryable, not a failure', async () => {
    // A delivered purchase whose client state already reads purchased can still
    // meet Play's API before the store finishes the charge; the backend answers
    // a retryable pending refusal. It must stay queued and silent, never a
    // failure and never remembered.
    const purchase = createPurchase({
      store: 'google',
      storeId: 'play',
      productId: GOOGLE_PRODUCT_ID,
      purchaseToken: 'play-token',
    });
    const completePlayPurchase = vi
      .fn()
      .mockRejectedValueOnce({
        data: { code: 'CONFLICT', message: STORE_PURCHASE_PENDING_MESSAGE },
      })
      .mockResolvedValue({ alreadyProcessed: false });
    const finishTransaction = vi.fn().mockResolvedValue(undefined);
    const showError = vi.fn();
    const actions = createActions({
      storefront: 'play',
      completePlayPurchase,
      finishTransaction,
      showError: message => {
        showError(message);
      },
    });

    expect(await actions.handlePurchaseSuccess(purchase)).toEqual({
      status: 'retryable-refusal',
      messageKey: null,
    });
    expect(showError).not.toHaveBeenCalled();
    expect(finishTransaction).not.toHaveBeenCalled();

    // The store finishes the charge and the same token now verifies.
    expect(await actions.handlePurchaseSuccess(purchase)).toEqual({ status: 'completed' });
    expect(completePlayPurchase).toHaveBeenCalledTimes(2);
    expect(finishTransaction).toHaveBeenCalledTimes(1);
  });

  it('does not finish the transaction when backend completion fails', async () => {
    const finishTransaction = vi.fn();
    const showError = vi.fn();
    const actions = createActions({
      completeAppStorePurchase: vi.fn().mockRejectedValue(new Error('backend failed')),
      finishTransaction,
      showError: message => {
        showError(message);
      },
    });

    expect(await actions.handlePurchaseSuccess(createPurchase())).toEqual({
      status: 'retryable-refusal',
      messageKey: CREDIT_PURCHASE_FAILED_KEY,
    });

    expect(finishTransaction).not.toHaveBeenCalled();
    expect(showError).toHaveBeenCalledWith(CREDIT_PURCHASE_FAILED_KEY);
  });

  it('reports a granted purchase as completed when finishing the store transaction fails', async () => {
    const onPurchaseCompleted = vi.fn();
    const actions = createActions({
      finishTransaction: vi.fn().mockRejectedValue(new Error('StoreKit unavailable')),
      onPurchaseCompleted: () => {
        onPurchaseCompleted();
      },
    });

    // The backend already granted the credits, so a finish failure must not
    // read as a failed purchase: the store re-delivers the transaction and
    // recovery finishes it on the next launch.
    expect(await actions.handlePurchaseSuccess(createPurchase())).toEqual({ status: 'completed' });
    expect(onPurchaseCompleted).toHaveBeenCalledTimes(1);
  });

  it('reports a granted purchase as completed when the balance refresh fails', async () => {
    const onPurchaseCompleted = vi.fn();
    const actions = createActions({
      invalidateAfterCompletion: vi.fn().mockRejectedValue(new Error('offline')),
      onPurchaseCompleted: () => {
        onPurchaseCompleted();
      },
    });

    expect(await actions.handlePurchaseSuccess(createPurchase())).toEqual({ status: 'completed' });
    expect(onPurchaseCompleted).toHaveBeenCalledTimes(1);
  });

  it('reports a granted purchase as completed without waiting for the balance refresh', async () => {
    const purchase = createPurchase();
    const refreshGate = Promise.withResolvers<undefined>();
    const invalidateAfterCompletion = vi.fn().mockImplementation(() => refreshGate.promise);
    const onPurchaseCompleted = vi.fn();
    const actions = createActions({
      invalidateAfterCompletion,
      onPurchaseCompleted: () => {
        onPurchaseCompleted();
      },
    });

    // The refresh is still pending, yet completion and its announcement resolve.
    await expect(actions.handlePurchaseSuccess(purchase)).resolves.toEqual({
      status: 'completed',
    });
    expect(onPurchaseCompleted).toHaveBeenCalledTimes(1);
    expect(invalidateAfterCompletion).toHaveBeenCalledTimes(1);

    refreshGate.resolve(undefined);
  });

  it('completes when the balance refresh throws synchronously', async () => {
    const onPurchaseCompleted = vi.fn();
    const actions = createActions({
      invalidateAfterCompletion: vi.fn().mockImplementation(() => {
        throw new Error('offline');
      }),
      onPurchaseCompleted: () => {
        onPurchaseCompleted();
      },
    });

    await expect(actions.handlePurchaseSuccess(createPurchase())).resolves.toEqual({
      status: 'completed',
    });
    expect(onPurchaseCompleted).toHaveBeenCalledTimes(1);
  });

  it('announces a re-delivered transaction once while its completion is in flight', async () => {
    const purchase = createPurchase();
    const onPurchaseCompleted = vi.fn();
    const backendCompletionGate = Promise.withResolvers<undefined>();
    const completeAppStorePurchase = vi.fn().mockImplementation(async () => {
      await backendCompletionGate.promise;
      return { alreadyProcessed: false };
    });
    const actions = createActions({
      completeAppStorePurchase,
      onPurchaseCompleted: () => {
        onPurchaseCompleted();
      },
    });

    const firstDelivery = actions.handlePurchaseSuccess(purchase);
    // The store re-delivers the same transaction before the first backend
    // completion resolves; both deliveries await the same shared completion.
    const secondDelivery = actions.handlePurchaseSuccess(purchase);
    backendCompletionGate.resolve(undefined);

    await expect(firstDelivery).resolves.toEqual({ status: 'completed' });
    await expect(secondDelivery).resolves.toEqual({ status: 'completed' });

    expect(completeAppStorePurchase).toHaveBeenCalledTimes(1);
    expect(onPurchaseCompleted).toHaveBeenCalledTimes(1);
  });

  it('announces a live delivery that coalesces with the silent recovery pass', async () => {
    const purchase = createPurchase();
    const onPurchaseCompleted = vi.fn();
    const backendCompletionGate = Promise.withResolvers<undefined>();
    const completeAppStorePurchase = vi.fn().mockImplementation(async () => {
      await backendCompletionGate.promise;
      return { alreadyProcessed: false };
    });
    const actions = createActions({
      completeAppStorePurchase,
      onPurchaseCompleted: () => {
        onPurchaseCompleted();
      },
    });

    // The recovery pass starts the shared completion silently; the store then
    // delivers the same transaction live before it resolves. The live delivery
    // is that completion's first notifier, so it must still announce once.
    const recovery = actions.recoverPurchases([purchase]);
    const liveDelivery = actions.handlePurchaseSuccess(purchase);
    backendCompletionGate.resolve(undefined);

    await expect(recovery).resolves.toEqual([purchase]);
    await expect(liveDelivery).resolves.toEqual({ status: 'completed' });

    expect(completeAppStorePurchase).toHaveBeenCalledTimes(1);
    expect(onPurchaseCompleted).toHaveBeenCalledTimes(1);
  });

  it('does not announce when the recovery pass joins a live completion', async () => {
    const purchase = createPurchase();
    const onPurchaseCompleted = vi.fn();
    const backendCompletionGate = Promise.withResolvers<undefined>();
    const completeAppStorePurchase = vi.fn().mockImplementation(async () => {
      await backendCompletionGate.promise;
      return { alreadyProcessed: false };
    });
    const actions = createActions({
      completeAppStorePurchase,
      onPurchaseCompleted: () => {
        onPurchaseCompleted();
      },
    });

    const liveDelivery = actions.handlePurchaseSuccess(purchase);
    const recovery = actions.recoverPurchases([purchase]);
    backendCompletionGate.resolve(undefined);

    await expect(liveDelivery).resolves.toEqual({ status: 'completed' });
    await expect(recovery).resolves.toEqual([purchase]);

    expect(completeAppStorePurchase).toHaveBeenCalledTimes(1);
    expect(onPurchaseCompleted).toHaveBeenCalledTimes(1);
  });

  it('does not let another account join an unresolved completion', async () => {
    const purchase = createPurchase();
    const backendCompletionGate = Promise.withResolvers<undefined>();
    const completeForAccountA = vi.fn().mockImplementation(async () => {
      await backendCompletionGate.promise;
      return { alreadyProcessed: false };
    });
    // Account A is mid-completion when the account changes; the new account's
    // recovery finds the same transaction. It must submit its own request under
    // its own account token, not join A's and inherit its result.
    const completeForAccountB = vi
      .fn()
      .mockRejectedValue(new Error(STORE_PURCHASE_OWNED_BY_ANOTHER_ACCOUNT_MESSAGE));
    const showErrorForAccountB = vi.fn();
    const actionsForAccountA = createActions({
      appAccountToken: 'account-a-token',
      completeAppStorePurchase: completeForAccountA,
    });
    const actionsForAccountB = createActions({
      appAccountToken: 'account-b-token',
      completeAppStorePurchase: completeForAccountB,
      showError: message => {
        showErrorForAccountB(message);
      },
    });

    const accountACompletion = actionsForAccountA.handlePurchaseSuccess(purchase);
    const accountBCompletion = actionsForAccountB.handlePurchaseSuccess(purchase);
    backendCompletionGate.resolve(undefined);

    await expect(accountACompletion).resolves.toEqual({ status: 'completed' });
    await expect(accountBCompletion).resolves.toEqual({
      status: 'retryable-refusal',
      messageKey: CREDIT_PURCHASE_OWNED_BY_ANOTHER_ACCOUNT_KEY,
    });

    expect(completeForAccountA).toHaveBeenCalledTimes(1);
    expect(completeForAccountB).toHaveBeenCalledTimes(1);
    // B's own refusal is the explicit backend ownership refusal, so it is the
    // one that earns the different-account copy.
    expect(showErrorForAccountB).toHaveBeenCalledWith(CREDIT_PURCHASE_OWNED_BY_ANOTHER_ACCOUNT_KEY);
  });

  it('shares a completion within one account', async () => {
    const purchase = createPurchase();
    const backendCompletionGate = Promise.withResolvers<undefined>();
    const completeAppStorePurchase = vi.fn().mockImplementation(async () => {
      await backendCompletionGate.promise;
      return { alreadyProcessed: false };
    });
    const actions = createActions({ appAccountToken: 'account-a-token', completeAppStorePurchase });

    const first = actions.handlePurchaseSuccess(purchase);
    const second = actions.handlePurchaseSuccess(purchase);
    backendCompletionGate.resolve(undefined);

    await expect(first).resolves.toEqual({ status: 'completed' });
    await expect(second).resolves.toEqual({ status: 'completed' });
    expect(completeAppStorePurchase).toHaveBeenCalledTimes(1);
  });

  it('announces a recovery the user triggered, unlike the background pass', async () => {
    const purchase = createPurchase();
    const onPurchaseCompleted = vi.fn();
    const actions = createActions({
      onPurchaseCompleted: () => {
        onPurchaseCompleted();
      },
    });

    await actions.recoverPurchases([purchase], { notifyCompletion: true });

    expect(onPurchaseCompleted).toHaveBeenCalledTimes(1);
  });

  it('does not post a receipt whose account is already gone', async () => {
    const completeAppStorePurchase = vi.fn();
    const showError = vi.fn();
    const actions = createActions({
      isAccountCurrent: () => false,
      completeAppStorePurchase,
      showError: message => {
        showError(message);
      },
    });

    expect(await actions.handlePurchaseSuccess(createPurchase())).toEqual({ status: 'stale' });
    expect(completeAppStorePurchase).not.toHaveBeenCalled();
    expect(showError).not.toHaveBeenCalled();
  });

  it('does not post a second receipt after the account changed under the first', async () => {
    let signedInAccount = 'account-a';
    const backendGate = Promise.withResolvers<undefined>();
    const completeAppStorePurchase = vi.fn().mockImplementation(async () => {
      await backendGate.promise;
      return { alreadyProcessed: false };
    });
    const invalidateAfterCompletion = vi.fn();
    const actions = createActions({
      appAccountToken: 'account-a-token',
      isAccountCurrent: () => signedInAccount === 'account-a',
      completeAppStorePurchase,
      invalidateAfterCompletion,
    });

    const firstPass = actions.recoverPurchases([createPurchase({ transactionId: 'tx-1' })]);
    // The account changes while the first receipt's backend call is in flight.
    signedInAccount = 'account-b';

    // The second receipt is recovered by the same, now old, session: it must not
    // be posted under the new one.
    await expect(
      actions.recoverPurchases([createPurchase({ transactionId: 'tx-2' })])
    ).resolves.toEqual([]);
    expect(completeAppStorePurchase).toHaveBeenCalledTimes(1);

    // The first receipt's grant belongs to the old session: it is not reported
    // as recovered and does not refresh the new account's balance.
    backendGate.resolve(undefined);
    await expect(firstPass).resolves.toEqual([]);
    expect(invalidateAfterCompletion).not.toHaveBeenCalled();
  });

  it('does not announce or refresh when the account changes while the backend answers', async () => {
    let signedInAccount = 'account-a';
    const backendGate = Promise.withResolvers<undefined>();
    const completeAppStorePurchase = vi.fn().mockImplementation(async () => {
      await backendGate.promise;
      return { alreadyProcessed: false };
    });
    const finishTransaction = vi.fn().mockResolvedValue(undefined);
    const invalidateAfterCompletion = vi.fn();
    const onPurchaseCompleted = vi.fn();
    const actions = createActions({
      isAccountCurrent: () => signedInAccount === 'account-a',
      completeAppStorePurchase,
      finishTransaction,
      invalidateAfterCompletion,
      onPurchaseCompleted: () => {
        onPurchaseCompleted();
      },
    });

    const completion = actions.handlePurchaseSuccess(createPurchase());
    signedInAccount = 'account-b';
    backendGate.resolve(undefined);

    await expect(completion).resolves.toEqual({ status: 'completed' });
    expect(onPurchaseCompleted).not.toHaveBeenCalled();
    expect(invalidateAfterCompletion).not.toHaveBeenCalled();
    // The store transaction is still finished: the store holds it for this
    // device whatever Kilo account is signed in, and leaving it queued would
    // only re-deliver it.
    expect(finishTransaction).toHaveBeenCalledTimes(1);
  });

  it('reports a missing signed transaction without completing', async () => {
    const completeAppStorePurchase = vi.fn();
    const finishTransaction = vi.fn();
    const showError = vi.fn();
    const actions = createActions({
      completeAppStorePurchase,
      finishTransaction,
      showError: message => {
        showError(message);
      },
    });

    expect(await actions.handlePurchaseSuccess(createPurchase({ purchaseToken: null }))).toEqual({
      status: 'retryable-refusal',
      messageKey: 'kiloPass.purchaseMissingSignedTransaction',
    });

    expect(completeAppStorePurchase).not.toHaveBeenCalled();
    expect(finishTransaction).not.toHaveBeenCalled();
    expect(showError).toHaveBeenCalledWith('kiloPass.purchaseMissingSignedTransaction');
  });

  it('reports a refunded receipt as a terminal refusal and never finishes it', async () => {
    const purchase = createPurchase();
    const completeAppStorePurchase = vi.fn().mockRejectedValue({
      data: { code: 'BAD_REQUEST', message: STORE_PURCHASE_REFUNDED_MESSAGE },
    });
    const finishTransaction = vi.fn();
    const showError = vi.fn();
    const actions = createActions({
      completeAppStorePurchase,
      finishTransaction,
      showError: message => {
        showError(message);
      },
    });

    expect(await actions.handlePurchaseSuccess(purchase)).toEqual({
      status: 'terminal-refusal',
      messageKey: CREDIT_PURCHASE_FAILED_KEY,
    });
    expect(finishTransaction).not.toHaveBeenCalled();
    expect(showError).toHaveBeenCalledWith(CREDIT_PURCHASE_FAILED_KEY);
  });

  it('keeps a remembered terminal refusal on re-delivery without posting it again', async () => {
    const purchase = createPurchase();
    const completeAppStorePurchase = vi.fn().mockRejectedValue({
      data: { code: 'BAD_REQUEST', message: STORE_PURCHASE_REFUNDED_MESSAGE },
    });
    const actions = createActions({ completeAppStorePurchase });

    expect(await actions.handlePurchaseSuccess(purchase)).toEqual({
      status: 'terminal-refusal',
      messageKey: CREDIT_PURCHASE_FAILED_KEY,
    });
    // The store re-delivers the receipt it cannot finish. The refusal is
    // remembered, so the backend is not asked again and the caller still learns
    // this purchase can never complete.
    expect(await actions.handlePurchaseSuccess(purchase)).toEqual({
      status: 'terminal-refusal',
      messageKey: CREDIT_PURCHASE_FAILED_KEY,
    });
    expect(completeAppStorePurchase).toHaveBeenCalledTimes(1);
  });

  it('names pending, retryable refusal and stale outcomes apart', async () => {
    const completeAppStorePurchase = vi.fn().mockRejectedValueOnce({
      data: { code: 'CONFLICT', message: STORE_PURCHASE_PENDING_MESSAGE },
    });
    let accountCurrent = true;
    const actions = createActions({
      completeAppStorePurchase,
      isAccountCurrent: () => accountCurrent,
    });

    // The store has not finished the charge: nothing is posted, nothing is said.
    expect(
      await actions.handlePurchaseSuccess(createPurchase({ purchaseState: 'pending' }))
    ).toEqual({ status: 'pending' });
    // The backend says the charge is not finished yet: retryable, silent.
    expect(await actions.handlePurchaseSuccess(createPurchase())).toEqual({
      status: 'retryable-refusal',
      messageKey: null,
    });

    // The account changed before the receipt could be posted: the outcome is not
    // this account's, so it is neither a failure nor a retry.
    accountCurrent = false;
    expect(
      await actions.handlePurchaseSuccess(createPurchase({ transactionId: 'tx-stale' }))
    ).toEqual({ status: 'stale' });
    expect(completeAppStorePurchase).toHaveBeenCalledTimes(1);
  });
});

describe('getStoreCreditPurchaseErrorMessageKey', () => {
  it('maps a store-side user cancellation to null', () => {
    expect(
      getStoreCreditPurchaseErrorMessageKey(
        { code: 'user-cancelled', message: 'User cancelled' },
        'app_store'
      )
    ).toBeNull();
  });

  it('maps an App Store account mismatch to the credit-pack key', () => {
    expect(
      getStoreCreditPurchaseErrorMessageKey(
        new Error(APP_STORE_ACCOUNT_TOKEN_MISMATCH_MESSAGE),
        'app_store'
      )
    ).toBe(CREDIT_PURCHASE_OWNED_BY_ANOTHER_ACCOUNT_KEY);
  });

  it('maps a Play account mismatch to the Play credit-pack key', () => {
    expect(
      getStoreCreditPurchaseErrorMessageKey(
        new Error(GOOGLE_PLAY_ACCOUNT_TOKEN_MISMATCH_MESSAGE),
        'play'
      )
    ).toBe(CREDIT_PURCHASE_OWNED_BY_ANOTHER_ACCOUNT_PLAY_KEY);
  });

  it('maps an already-credited store transaction to the owned-by-another-account key', () => {
    expect(
      getStoreCreditPurchaseErrorMessageKey(
        new Error(STORE_PURCHASE_OWNED_BY_ANOTHER_ACCOUNT_MESSAGE),
        'app_store'
      )
    ).toBe(CREDIT_PURCHASE_OWNED_BY_ANOTHER_ACCOUNT_KEY);
  });

  it('does not map a store AlreadyOwned error to the different-account key', () => {
    // A consumable the store still owns is usually this same user's unfinished
    // charge, so the different-account copy is reserved for the backend's own
    // ownership refusal (below).
    expect(
      getStoreCreditPurchaseErrorMessageKey(
        { code: 'already-owned', message: 'Item already owned' },
        'play'
      )
    ).toBe(CREDIT_PURCHASE_FAILED_KEY);
    expect(
      getStoreCreditPurchaseErrorMessageKey(
        { code: 'already-owned', message: 'Item already owned' },
        'app_store'
      )
    ).toBe(CREDIT_PURCHASE_FAILED_KEY);
  });

  it('maps an unknown failure to the generic purchase-failed key', () => {
    expect(getStoreCreditPurchaseErrorMessageKey(new Error('StoreKit failed'), 'app_store')).toBe(
      CREDIT_PURCHASE_FAILED_KEY
    );
  });

  it.each(['pending', 'deferred-payment'])(
    'maps a store %s purchase state to null, not a failure',
    code => {
      expect(getStoreCreditPurchaseErrorMessageKey({ code, message: 'not finished' }, 'play')).toBe(
        null
      );
      expect(
        getStoreCreditPurchaseErrorMessageKey({ code, message: 'not finished' }, 'app_store')
      ).toBeNull();
    }
  );

  it('maps the backend pending refusal to null, not a failure', () => {
    expect(
      getStoreCreditPurchaseErrorMessageKey(
        { data: { code: 'CONFLICT', message: STORE_PURCHASE_PENDING_MESSAGE } },
        'play'
      )
    ).toBeNull();
    // The client sees the server message as the error's own message too.
    expect(
      getStoreCreditPurchaseErrorMessageKey(new Error(STORE_PURCHASE_PENDING_MESSAGE), 'play')
    ).toBeNull();
  });

  it('surfaces the Play account-mismatch key on an Android completion failure', async () => {
    const showError = vi.fn();
    const actions = createActions({
      storefront: 'play',
      completePlayPurchase: vi
        .fn()
        .mockRejectedValue(new Error(GOOGLE_PLAY_ACCOUNT_TOKEN_MISMATCH_MESSAGE)),
      showError: message => {
        showError(message);
      },
    });

    await actions.handlePurchaseSuccess(
      createPurchase({ store: 'google', storeId: 'play', productId: GOOGLE_PRODUCT_ID })
    );

    expect(showError).toHaveBeenCalledWith(CREDIT_PURCHASE_OWNED_BY_ANOTHER_ACCOUNT_PLAY_KEY);
  });
});

describe('isRecoverableCreditPurchase', () => {
  it('matches only unfinished credit-pack transactions', () => {
    expect(
      isRecoverableCreditPurchase(createPurchase(), [APPLE_PRODUCT_ID], [GOOGLE_PRODUCT_ID])
    ).toBe(true);
    expect(
      isRecoverableCreditPurchase(
        createPurchase({ productId: 'other.product' }),
        [APPLE_PRODUCT_ID],
        [GOOGLE_PRODUCT_ID]
      )
    ).toBe(false);
    expect(
      isRecoverableCreditPurchase(
        createPurchase({ purchaseState: 'pending' }),
        [APPLE_PRODUCT_ID],
        [GOOGLE_PRODUCT_ID]
      )
    ).toBe(false);
  });
});

describe('createStoreCreditPurchaseActions.recoverPurchases', () => {
  it('recovers a completed purchase without waiting for the balance refresh', async () => {
    const purchase = createPurchase();
    const refreshGate = Promise.withResolvers<undefined>();
    const invalidateAfterCompletion = vi.fn().mockImplementation(() => refreshGate.promise);
    const actions = createActions({ invalidateAfterCompletion });

    // The refresh is still pending, yet recovery resolves with the purchase.
    await expect(actions.recoverPurchases([purchase])).resolves.toEqual([purchase]);
    expect(invalidateAfterCompletion).toHaveBeenCalledTimes(1);

    refreshGate.resolve(undefined);
  });

  it('recovers a completed purchase when the balance refresh rejects', async () => {
    const purchase = createPurchase();
    const actions = createActions({
      invalidateAfterCompletion: vi.fn().mockRejectedValue(new Error('offline')),
    });

    await expect(actions.recoverPurchases([purchase])).resolves.toEqual([purchase]);
  });

  it('completes an unfinished credit purchase once and never twice', async () => {
    const purchase = createPurchase();
    const completeAppStorePurchase = vi.fn().mockResolvedValue({ alreadyProcessed: false });
    const finishTransaction = vi.fn().mockResolvedValue(undefined);
    const invalidateAfterCompletion = vi.fn();
    const actions = createActions({
      completeAppStorePurchase,
      finishTransaction,
      invalidateAfterCompletion,
    });

    const recovered = await actions.recoverPurchases([
      purchase,
      // The same store transaction listed twice must not be completed twice.
      { ...purchase },
      createPurchase({ productId: 'other.product', transactionId: 'other-tx' }),
      createPurchase({ purchaseState: 'pending', transactionId: 'pending-tx' }),
    ]);

    expect(recovered).toEqual([purchase]);
    expect(completeAppStorePurchase).toHaveBeenCalledTimes(1);
    expect(finishTransaction).toHaveBeenCalledTimes(1);
    expect(finishTransaction).toHaveBeenCalledWith({ purchase, isConsumable: true });
    expect(invalidateAfterCompletion).toHaveBeenCalledTimes(1);
  });

  it('reposts a wrong-account refusal, so the owning account can complete it', async () => {
    const purchase = createPurchase();
    const completeAppStorePurchase = vi
      .fn()
      .mockRejectedValueOnce({
        data: { code: 'FORBIDDEN', message: APP_STORE_ACCOUNT_TOKEN_MISMATCH_MESSAGE },
      })
      .mockResolvedValue({ alreadyProcessed: false });
    const finishTransaction = vi.fn();
    const showError = vi.fn();
    const actions = createActions({
      completeAppStorePurchase,
      finishTransaction,
      showError: message => {
        showError(message);
      },
    });

    expect(await actions.recoverPurchases([purchase])).toEqual([]);
    expect(finishTransaction).not.toHaveBeenCalled();
    // Background recovery is silent: the purchase stays in the store queue.
    expect(showError).not.toHaveBeenCalled();

    // Another account refused this receipt, which is not a defect in it: the
    // account that owns it still signs in and completes the same purchase.
    expect(await actions.recoverPurchases([purchase])).toEqual([purchase]);
    expect(completeAppStorePurchase).toHaveBeenCalledTimes(2);
    expect(finishTransaction).toHaveBeenCalledWith({ purchase, isConsumable: true });
  });

  it.each([STORE_PURCHASE_VERIFICATION_FAILED_MESSAGE, STORE_PURCHASE_REFUNDED_MESSAGE])(
    'does not post the receipt the backend refused with %s a second time',
    async message => {
      const purchase = createPurchase();
      const completeAppStorePurchase = vi
        .fn()
        .mockRejectedValue({ data: { code: 'BAD_REQUEST', message } });
      const actions = createActions({ completeAppStorePurchase });

      expect(await actions.recoverPurchases([purchase])).toEqual([]);
      expect(await actions.recoverPurchases([purchase])).toEqual([]);
      expect(completeAppStorePurchase).toHaveBeenCalledTimes(1);
    }
  );

  it('reports a remembered terminal refusal on explicit recovery without reposting it', async () => {
    const purchase = createPurchase();
    const completeAppStorePurchase = vi.fn().mockRejectedValue({
      data: { code: 'BAD_REQUEST', message: STORE_PURCHASE_VERIFICATION_FAILED_MESSAGE },
    });
    const showError = vi.fn();
    const actions = createActions({
      completeAppStorePurchase,
      showError: message => {
        showError(message);
      },
    });

    // The first automatic pass posts the receipt once and learns it is terminal.
    expect(await actions.recoverPurchases([purchase])).toEqual([]);
    expect(completeAppStorePurchase).toHaveBeenCalledTimes(1);
    // Background recovery stays silent.
    expect(showError).not.toHaveBeenCalled();

    // The next automatic pass skips the remembered refusal silently.
    expect(await actions.recoverPurchases([purchase])).toEqual([]);
    expect(completeAppStorePurchase).toHaveBeenCalledTimes(1);
    expect(showError).not.toHaveBeenCalled();

    // An explicit recovery surfaces the remembered refusal — never a silent
    // no-op — and still does not post the refused receipt again.
    expect(await actions.recoverPurchases([purchase], { notifyErrors: true })).toEqual([]);
    expect(completeAppStorePurchase).toHaveBeenCalledTimes(1);
    expect(showError).toHaveBeenCalledTimes(1);
    expect(showError).toHaveBeenCalledWith(CREDIT_PURCHASE_FAILED_KEY);
  });

  it('retries after a session error, which is not about the receipt', async () => {
    const purchase = createPurchase();
    const completeAppStorePurchase = vi
      .fn()
      .mockRejectedValueOnce({ data: { code: 'UNAUTHORIZED', message: 'Not signed in' } })
      .mockResolvedValue({ alreadyProcessed: false });
    const actions = createActions({ completeAppStorePurchase });

    expect(await actions.recoverPurchases([purchase])).toEqual([]);
    expect(await actions.recoverPurchases([purchase])).toEqual([purchase]);
    expect(completeAppStorePurchase).toHaveBeenCalledTimes(2);
  });

  it('matches backend catalog ids, not the store-fetched list', async () => {
    const purchase = createPurchase({ productId: APPLE_PRODUCT_ID });
    const completeAppStorePurchase = vi.fn().mockResolvedValue({ alreadyProcessed: true });
    const actions = createActions({ completeAppStorePurchase });

    await actions.recoverPurchases([purchase], {
      creditPackAppleProductIds: [APPLE_PRODUCT_ID],
      creditPackGoogleProductIds: [],
    });

    expect(completeAppStorePurchase).toHaveBeenCalledTimes(1);
  });
});
