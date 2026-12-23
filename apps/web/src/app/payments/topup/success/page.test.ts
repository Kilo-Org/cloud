import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { TopUpTransactionSummary } from './actions';

const mockRedirect = jest.fn<(url: string) => void>();
const mockGetPaymentReturnUrl = jest.fn<() => Promise<string | null>>();
const mockFetchTopUpTransaction =
  jest.fn<
    (sessionId: string) => Promise<{ status: string; transaction?: TopUpTransactionSummary }>
  >();

jest.mock('next/navigation', () => ({
  redirect: (url: string) => mockRedirect(url),
}));
jest.mock('./actions', () => ({
  getPaymentReturnUrl: () => mockGetPaymentReturnUrl(),
  fetchTopUpTransactionForStripeSession: (sessionId: string) =>
    mockFetchTopUpTransaction(sessionId),
}));
jest.mock('@/components/BigLoader', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/layouts/PageContainer', () => ({
  PageContainer: ({ children }: { children?: React.ReactNode }) => children,
}));

// @swc/jest does not hoist jest.mock calls above static imports, so load the
// page only after the mocks are registered.
const pagePromise = import('./page');

function makeTransaction(
  overrides: Partial<TopUpTransactionSummary> = {}
): TopUpTransactionSummary {
  return {
    id: '00000000-0000-0000-0000-000000000000',
    amountMicrodollars: 20_000_000,
    organizationId: null,
    ...overrides,
  };
}

async function flushAct(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
    }
  });
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 3; i++) {
      await new Promise(resolve => setTimeout(resolve, 0));
      for (let j = 0; j < 10; j++) {
        await Promise.resolve();
      }
    }
  });
}

async function withTopUpSuccessPage(
  search: string,
  run: (unmount: () => Promise<void>) => Promise<void>
): Promise<void> {
  const requireHere = createRequire(__filename);
  const requireNext = createRequire(requireHere.resolve('next/package.json'));
  const { parseHTML } = requireNext('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { search },
  });

  const globals = {
    window,
    document,
    React,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries(globals)) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }

  try {
    const { createRoot } = await import('react-dom/client');
    const { default: TopUpSuccessPage } = await pagePromise;
    const container = document.getElementById('root');
    if (!container) throw new Error('Missing root');

    const root = createRoot(container);
    let mounted = true;
    const unmount = async () => {
      if (!mounted) return;
      mounted = false;
      await act(async () => root.unmount());
    };
    try {
      await act(async () => {
        root.render(createElement(TopUpSuccessPage));
      });
      await run(unmount);
    } finally {
      await unmount();
    }
  } finally {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

afterEach(() => {
  jest.useRealTimers();
  jest.clearAllMocks();
});

describe('getRedirectUrl', () => {
  it('uses transaction identity for a verified personal purchase', async () => {
    const { getRedirectUrl } = await pagePromise;
    expect(getRedirectUrl(makeTransaction(), null)).toBe(
      '/credits?topup-transaction-id=00000000-0000-0000-0000-000000000000'
    );
  });

  it('preserves the organization success amount contract', async () => {
    const { getRedirectUrl } = await pagePromise;
    expect(
      getRedirectUrl(
        makeTransaction({ organizationId: '00000000-0000-0000-0000-000000000000' }),
        null
      )
    ).toBe(
      '/organizations/00000000-0000-0000-0000-000000000000?topup-amount-usd=20&topup-transaction-id=00000000-0000-0000-0000-000000000000'
    );
  });

  it('shows pending status when the ledger transaction is delayed', async () => {
    const { getRedirectUrl } = await pagePromise;
    expect(getRedirectUrl(undefined, null)).toBe('/credits?topup-status=pending');
  });

  it('prefers a validated stored return URL', async () => {
    const { getRedirectUrl } = await pagePromise;
    expect(getRedirectUrl(undefined, '/claw')).toBe('/claw');
  });
});

describe('TopUpSuccessPage', () => {
  test('extension redirects immediately without loading return URL or transaction', async () => {
    await withTopUpSuccessPage('origin=extension&session_id=cs_test', async () => {
      await flushAct();
      expect(mockRedirect).toHaveBeenCalledTimes(1);
      expect(mockRedirect).toHaveBeenCalledWith('/sign-in-to-editor?path=profile');
      expect(mockGetPaymentReturnUrl).not.toHaveBeenCalled();
      expect(mockFetchTopUpTransaction).not.toHaveBeenCalled();
    });
  });

  test('stored return URL redirects without looking up a transaction', async () => {
    mockGetPaymentReturnUrl.mockResolvedValue('/claw');
    await withTopUpSuccessPage('session_id=cs_test', async () => {
      await flushAct();
      expect(mockRedirect).toHaveBeenCalledTimes(1);
      expect(mockRedirect).toHaveBeenCalledWith('/claw');
      expect(mockGetPaymentReturnUrl).toHaveBeenCalledTimes(1);
      expect(mockFetchTopUpTransaction).not.toHaveBeenCalled();
    });
  });

  test('falls back to transaction lookup when return URL lookup rejects', async () => {
    mockGetPaymentReturnUrl.mockRejectedValue(new Error('boom'));
    mockFetchTopUpTransaction.mockResolvedValue({
      status: 'found',
      transaction: makeTransaction(),
    });
    await withTopUpSuccessPage('session_id=cs_test', async () => {
      await settle();
      expect(mockFetchTopUpTransaction).toHaveBeenCalledTimes(1);
      expect(mockRedirect).toHaveBeenCalledWith(
        '/credits?topup-transaction-id=00000000-0000-0000-0000-000000000000'
      );
    });
  });

  test('stops retrying when the transaction is unavailable', async () => {
    mockGetPaymentReturnUrl.mockResolvedValue(null);
    mockFetchTopUpTransaction.mockResolvedValue({ status: 'unavailable' });
    await withTopUpSuccessPage('session_id=cs_test', async () => {
      await settle();
      expect(mockFetchTopUpTransaction).toHaveBeenCalledTimes(1);
      expect(mockRedirect).toHaveBeenCalledWith('/credits?topup-status=pending');
    });
  });

  test('retries a failed round trip and redirects to the found transaction', async () => {
    mockGetPaymentReturnUrl.mockResolvedValue(null);
    mockFetchTopUpTransaction
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValueOnce({ status: 'found', transaction: makeTransaction() });
    await withTopUpSuccessPage('session_id=cs_test', async () => {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 200));
      });
      await settle();
      expect(mockFetchTopUpTransaction).toHaveBeenCalledTimes(2);
      expect(mockRedirect).toHaveBeenCalledWith(
        '/credits?topup-transaction-id=00000000-0000-0000-0000-000000000000'
      );
    });
  });

  test('unmounting cancels pending retries and suppresses redirects', async () => {
    jest.useFakeTimers();
    mockGetPaymentReturnUrl.mockResolvedValue(null);
    mockFetchTopUpTransaction.mockRejectedValue(new Error('transient'));
    await withTopUpSuccessPage('session_id=cs_test', async unmount => {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      await flushAct();
      expect(mockFetchTopUpTransaction).toHaveBeenCalledTimes(1);
      await unmount();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(5000);
      });
      expect(mockFetchTopUpTransaction).toHaveBeenCalledTimes(1);
      expect(mockRedirect).not.toHaveBeenCalled();
    });
  });

  test('unmounting while resolving the return URL suppresses lookup and redirect', async () => {
    let resolveReturnUrl: (value: string | null) => void = () => {};
    mockGetPaymentReturnUrl.mockReturnValue(
      new Promise(resolve => {
        resolveReturnUrl = resolve;
      })
    );
    await withTopUpSuccessPage('session_id=cs_test', async unmount => {
      await unmount();
      resolveReturnUrl('/claw');
      await flushAct();
      expect(mockFetchTopUpTransaction).not.toHaveBeenCalled();
      expect(mockRedirect).not.toHaveBeenCalled();
    });
  });
});
