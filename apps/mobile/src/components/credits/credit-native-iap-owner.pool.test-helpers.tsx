import { createElement } from 'react';
import { type Purchase, type RequestPurchaseResult } from 'expo-iap';
import { vi } from 'vitest';

import { resetCreditPurchaseAuthorityForTests } from '@/lib/credits/credit-purchase-authority';
import {
  resetInlinePurchaseErrorOwnership,
  resetPurchaseErrorToastDedup,
  resetTerminalPurchaseRejections,
} from '@/lib/credits/use-store-credit-purchase';
import { type StoreCreditProduct } from '@/lib/credits/store-products';
import { act, TestRenderer } from '@/test/renderer';
import {
  type CreditNativeIapContextValue,
  CreditNativeIapOwner,
  useCreditNativeIap,
} from './credit-native-iap-owner';

type PurchaseCallbacks = {
  onPurchaseSuccess?: (purchase: Purchase) => void;
  onPurchaseError?: (error: unknown) => void;
};
type NativePromise = {
  resolve: (purchase: RequestPurchaseResult) => void;
  reject: (error: unknown) => void;
};

const mockedIap = vi.hoisted(() => ({
  connected: false,
  fetchProducts: vi.fn(),
  finishTransaction: vi.fn(),
  getAvailablePurchases: vi.fn(),
  handlers: null as {
    onPurchaseError: (error: unknown) => void;
    onPurchaseSuccess: (purchase: Purchase) => void;
  } | null,
  pending: new Set<NativePromise>(),
  reconnect: vi.fn(),
  requestPurchase: vi.fn(),
  useIAP: vi.fn(),
}));
export { mockedIap };

const mockedPlatform = vi.hoisted(() => ({ OS: 'android' as string }));
export { mockedPlatform };

const mockedQuery = vi.hoisted(() => ({
  completePurchase: vi.fn(),
  invalidateQueries: vi.fn(),
  serverProductsData: undefined as
    | {
        appAccountToken: string;
        products: { appleProductId: string; googleProductId: string }[];
        recoveryGoogleProductIds?: string[];
      }
    | undefined,
}));
export { mockedQuery };

export const store = {
  get requestPurchase() {
    return mockedIap.requestPurchase;
  },
  pending: mockedIap.pending,
  get complete() {
    return mockedQuery.completePurchase;
  },
};

const mockedToasts = vi.hoisted(() => ({
  error: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
}));
export { mockedToasts };

const accessibilityWorld = vi.hoisted(() => ({ announceForAccessibility: vi.fn() }));
export const mockedAccessibility = accessibilityWorld;

export function resetPurchaseErrorToast(): void {
  resetPurchaseErrorToastDedup();
}

vi.mock('expo-crypto', () => {
  let sequence = 0;
  return {
    randomUUID: () => {
      sequence += 1;
      return `purchase-intent-${String(sequence)}`;
    },
  };
});

vi.mock('expo-iap', () => ({
  ErrorCode: {
    AlreadyOwned: 'already-owned',
    BillingUnavailable: 'billing-unavailable',
    DeferredPayment: 'deferred-payment',
    NotPrepared: 'not-prepared',
    Pending: 'pending',
    UserCancelled: 'user-cancelled',
  },
  fetchProducts: mockedIap.fetchProducts,
  // The owner reads unfinished purchases through the SDK's value-returning API,
  // not `useIAP().getAvailablePurchases`, which logs every failure to the dev
  // LogBox (see credit-native-iap-owner.tsx).
  getAvailablePurchases: mockedIap.getAvailablePurchases,
  useIAP: (handlers: PurchaseCallbacks) => {
    mockedIap.useIAP(handlers);
    mockedIap.handlers = {
      onPurchaseError: handlers.onPurchaseError ?? vi.fn<(error: unknown) => void>(),
      onPurchaseSuccess: handlers.onPurchaseSuccess ?? vi.fn<(purchase: Purchase) => void>(),
    };
    return {
      connected: mockedIap.connected,
      finishTransaction: mockedIap.finishTransaction,
      reconnect: mockedIap.reconnect,
      requestPurchase: mockedIap.requestPurchase,
    };
  },
}));

vi.mock('react-native', () => ({
  AccessibilityInfo: accessibilityWorld,
  Platform: mockedPlatform,
}));

vi.mock('@/lib/iap/pending-store-purchases', () => ({
  fetchPendingStorePurchases: mockedIap.getAvailablePurchases,
}));

vi.mock('sonner-native', () => ({ toast: mockedToasts }));

vi.mock('@tanstack/react-query', () => ({
  useMutation: () => ({ isPending: false, mutateAsync: mockedQuery.completePurchase }),
  useQuery: () => ({ data: mockedQuery.serverProductsData }),
  useQueryClient: () => ({ invalidateQueries: mockedQuery.invalidateQueries }),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    credits: {
      completeAppStorePurchase: { mutationOptions: () => ({}) },
      completePlayPurchase: { mutationOptions: () => ({}) },
      getMobileStoreProducts: { queryOptions: () => ({ queryKey: ['mobile-products'] }) },
    },
    user: {
      getContextBalance: { pathFilter: () => ({ queryKey: ['balance'] }) },
      getCreditBlocks: { pathFilter: () => ({ queryKey: ['credits'] }) },
      getCreditSummary: { pathFilter: () => ({ queryKey: ['credit-summary'] }) },
    },
  }),
}));

export const pack: StoreCreditProduct = {
  backend: {
    amountUsd: 10,
    appleProductId: 'credits.fake.apple',
    googleProductId: 'credits_fake_play',
  },
  storeProductId: 'credits_fake_play',
  displayPrice: '$10',
};

export function nativePurchase(transactionId: string): Purchase {
  return {
    id: transactionId,
    transactionId,
    productId: 'credits_fake_play',
    store: 'google',
    storeId: 'play',
    purchaseState: 'purchased',
    purchaseToken: `token-${transactionId}`,
    transactionDate: Date.now(),
    isAutoRenewing: false,
    quantity: 1,
  };
}

export function emitNativePurchase(purchase: Purchase): void {
  mockedIap.handlers?.onPurchaseSuccess(purchase);
  for (const request of mockedIap.pending) {
    request.resolve([purchase]);
  }
  mockedIap.pending.clear();
}

export function emitNativeError(error: unknown): void {
  mockedIap.handlers?.onPurchaseError(error);
  for (const request of mockedIap.pending) {
    request.reject(error);
  }
  mockedIap.pending.clear();
}

export function resetPool(): void {
  vi.clearAllMocks();
  mockedIap.pending.clear();
  resetCreditPurchaseAuthorityForTests();
  mockedIap.handlers = null;
  mockedIap.connected = false;
  mockedPlatform.OS = 'android';
  mockedIap.fetchProducts.mockResolvedValue([]);
  mockedIap.getAvailablePurchases.mockResolvedValue([]);
  mockedIap.reconnect.mockResolvedValue(true);
  mockedQuery.completePurchase.mockResolvedValue({ alreadyProcessed: false });
  mockedIap.finishTransaction.mockResolvedValue(undefined);
  mockedQuery.invalidateQueries.mockResolvedValue(undefined);
  mockedQuery.serverProductsData = {
    appAccountToken: 'pooled-fake-account',
    products: [{ appleProductId: 'credits.fake.apple', googleProductId: 'credits_fake_play' }],
  };
  mockedIap.requestPurchase.mockImplementation(async () => {
    const pending = Promise.withResolvers<RequestPurchaseResult>();
    mockedIap.pending.add(pending);
    const result = await pending.promise;
    return result;
  });
}

export function resetOwner(): void {
  vi.clearAllMocks();
  mockedIap.requestPurchase.mockReset();
  mockedIap.getAvailablePurchases.mockReset();
  mockedQuery.completePurchase.mockReset();
  resetCreditPurchaseAuthorityForTests();
  resetInlinePurchaseErrorOwnership();
  resetPurchaseErrorToastDedup();
  resetTerminalPurchaseRejections();
  mockedPlatform.OS = 'ios';
  mockedIap.connected = false;
  mockedIap.finishTransaction.mockResolvedValue(undefined);
  mockedIap.getAvailablePurchases.mockResolvedValue([]);
  mockedIap.handlers = null;
  mockedIap.reconnect.mockResolvedValue(true);
  mockedQuery.completePurchase.mockResolvedValue({ alreadyProcessed: false });
  mockedQuery.invalidateQueries.mockResolvedValue(undefined);
  mockedQuery.serverProductsData = undefined;
}

type Handle = { value: CreditNativeIapContextValue | null };
export type OwnerHandle = Handle;
type OwnerMount = { handle: Handle; renderer: TestRenderer.ReactTestRenderer };
export type PoolOwner = OwnerMount;
const mounted = new Set<TestRenderer.ReactTestRenderer>();

function Probe({ handle }: { handle: Handle }) {
  handle.value = useCreditNativeIap();
  return null;
}

export function ownerElement(handle: Handle) {
  return createElement(CreditNativeIapOwner, null, createElement(Probe, { handle }));
}

export async function mountOwner(): Promise<OwnerMount> {
  const handle: Handle = { value: null };
  const holder: { renderer?: TestRenderer.ReactTestRenderer } = {};
  await act(async () => {
    holder.renderer = TestRenderer.create(ownerElement(handle));
    await Promise.resolve();
  });
  if (!holder.renderer) {
    throw new Error('CreditNativeIapOwner did not mount');
  }
  mounted.add(holder.renderer);
  return { handle, renderer: holder.renderer };
}

export function mountPoolOwner(): Promise<PoolOwner> {
  return mountOwner();
}

export function ownerValue(owner: OwnerMount): CreditNativeIapContextValue {
  if (owner.handle.value === null) {
    throw new Error('The IAP owner has no context.');
  }
  return owner.handle.value;
}

export async function flushPool(): Promise<void> {
  await act(async () => {
    const turn = Promise.withResolvers<undefined>();
    setImmediate(() => {
      turn.resolve(undefined);
    });
    await turn.promise;
  });
}

export function unmountOwners(): void {
  for (const renderer of mounted) {
    renderer.unmount();
  }
  mounted.clear();
}

export async function closePoolOwners(): Promise<void> {
  await act(async () => {
    for (const renderer of mounted) {
      renderer.unmount();
    }
    mounted.clear();
    emitNativeError({ code: 'service-disconnected' });
    await Promise.resolve();
  });
  await flushPool();
  vi.useRealTimers();
}
