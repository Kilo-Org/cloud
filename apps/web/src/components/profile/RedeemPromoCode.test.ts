import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { createRequire } from 'node:module';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { RedeemPromoCode as RedeemPromoCodeComponent } from './RedeemPromoCode';
import { PROMO_REDEMPTION_ERROR_CODES } from '@kilocode/web-shared/lib/promo-redemption-error-codes';

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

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

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const requireFromHere = createRequire(__filename);
  let linkedom: LinkedomModule;
  try {
    linkedom = requireFromHere('linkedom') as LinkedomModule;
  } catch {
    linkedom = requireFromHere(
      '../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
    ) as LinkedomModule;
  }

  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  const names = [
    'window',
    'document',
    'HTMLElement',
    'HTMLInputElement',
    'Element',
    'Node',
    'Text',
    'Comment',
    'DocumentFragment',
    'Document',
    'SVGElement',
    'Event',
    'CustomEvent',
    'navigator',
    'requestAnimationFrame',
    'cancelAnimationFrame',
  ];
  for (const name of names) previous.set(name, globals[name]);
  Object.assign(globals, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, value] of previous) globals[name] = value;
    },
  };
}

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
