import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { RedeemPromoCode as RedeemPromoCodeComponent } from './RedeemPromoCode';
import { PROMO_REDEMPTION_ERROR_CODES } from '@kilocode/web-shared/lib/promo-redemption-error-codes';
import { installDom } from './profile-test-helpers';

type MutationOptions = {
  mutationFn?: (creditCategory: string) => Promise<unknown>;
  onSuccess?: (data: { message: string; creditAmount: number; expiryDate?: string }) => void;
};

const mockInvalidateQueries = jest.fn(async (_options: { queryKey: unknown }) => {});
const mockCreditSummaryQueryKey = jest.fn((input: unknown) => ['user', 'getCreditSummary', input]);
const mockCreditBlocksQueryKey = jest.fn((input: unknown) => ['user', 'getCreditBlocks', input]);
const mockTrpc = {
  user: {
    getCreditSummary: {
      queryKey: mockCreditSummaryQueryKey,
    },
    getCreditBlocks: {
      queryKey: mockCreditBlocksQueryKey,
    },
  },
};
let capturedMutationOptions: MutationOptions | undefined;

jest.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
  useMutation: (options: MutationOptions) => {
    capturedMutationOptions = options;
    return {
      mutate: jest.fn(),
      isPending: false,
      error: null,
      reset: jest.fn(),
    };
  },
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => mockTrpc,
}));

Object.assign(globalThis, { React });

let RedeemPromoCode!: typeof RedeemPromoCodeComponent;
let getErrorGuidance!: (error: { message: string; errorCode?: unknown }) => string;

let mounted: { container: HTMLElement; root: Root; cleanup: () => void } | undefined;

beforeAll(async () => {
  ({ RedeemPromoCode, getErrorGuidance } = await import('./RedeemPromoCode'));
});

beforeEach(() => {
  capturedMutationOptions = undefined;
  mockInvalidateQueries.mockClear();
  mockCreditSummaryQueryKey.mockClear();
  mockCreditBlocksQueryKey.mockClear();
});

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
});

describe('RedeemPromoCode', () => {
  it('uses the typed error code for guidance before matching message text', () => {
    expect(
      getErrorGuidance({
        message: 'This promotional code is invalid',
        errorCode: PROMO_REDEMPTION_ERROR_CODES.expired,
      })
    ).toBe(
      'This promo code has expired. Check our Discord server for current promotions and deals!'
    );
  });

  it('falls back to legacy message matching when errorCode is omitted', () => {
    expect(getErrorGuidance({ message: 'This promotional code has expired' })).toBe(
      'This promo code has expired. Check our Discord server for current promotions and deals!'
    );
  });

  it('preserves the typed errorCode on mutation errors and exposes it to callers', async () => {
    const dom = installDom();
    let root!: Root;
    act(() => {
      root = createRoot(dom.container);
      root.render(React.createElement(RedeemPromoCode));
    });
    mounted = {
      container: dom.container,
      root,
      cleanup: () => {
        act(() => root.unmount());
        dom.cleanup();
      },
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async () => ({
      ok: false,
      json: async () => ({
        error: 'Reward window closed',
        errorCode: PROMO_REDEMPTION_ERROR_CODES.expired,
      }),
    })) as unknown as typeof fetch;
    try {
      await expect(capturedMutationOptions?.mutationFn?.('PROMO')).rejects.toMatchObject({
        message: 'Reward window closed',
        errorCode: PROMO_REDEMPTION_ERROR_CODES.expired,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('invalidates both the personal credit summary and credit-blocks queries after redemption', () => {
    const dom = installDom();
    let root!: Root;
    act(() => {
      root = createRoot(dom.container);
      root.render(React.createElement(RedeemPromoCode));
    });
    mounted = {
      container: dom.container,
      root,
      cleanup: () => {
        act(() => root.unmount());
        dom.cleanup();
      },
    };

    expect(capturedMutationOptions?.onSuccess).toBeDefined();

    act(() => {
      capturedMutationOptions?.onSuccess?.({
        message: 'Redeemed',
        creditAmount: 10,
      });
    });

    expect(mockCreditSummaryQueryKey).toHaveBeenCalledWith({});
    expect(mockCreditBlocksQueryKey).toHaveBeenCalledWith({});
    expect(mockInvalidateQueries).toHaveBeenCalledTimes(2);
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: ['user', 'getCreditSummary', {}],
    });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: ['user', 'getCreditBlocks', {}],
    });
    expect(mockInvalidateQueries).not.toHaveBeenCalledWith({ queryKey: ['profile-balance'] });
  });
});
