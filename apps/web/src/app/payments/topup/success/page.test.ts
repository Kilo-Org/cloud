import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { TopUpTransactionSummary } from './actions';

class RedirectSignal extends Error {
  constructor(readonly url: string) {
    super(`NEXT_REDIRECT:${url}`);
  }
}

let throwOnRedirect = false;
const mockRedirect = jest.fn<(url: string) => void>();
const mockFetchTopUpTransaction =
  jest.fn<
    (sessionId: string) => Promise<{ status: string; transaction?: TopUpTransactionSummary }>
  >();
const mockServerLookup =
  jest.fn<
    (
      sessionId: string,
      options?: { resolvedAuth?: unknown; requestMethod?: 'GET' | 'POST' }
    ) => Promise<{ status: string; transaction?: TopUpTransactionSummary }>
  >();
const mockReadPaymentReturnUrl = jest.fn<() => Promise<string | null>>();
const mockGetServerComponentUserOrRedirect = jest.fn<() => Promise<unknown>>();

jest.mock('next/navigation', () => ({
  redirect: (url: string) => {
    mockRedirect(url);
    if (throwOnRedirect) throw new RedirectSignal(url);
  },
}));
jest.mock('./actions', () => ({
  fetchTopUpTransactionForStripeSession: (sessionId: string) =>
    mockFetchTopUpTransaction(sessionId),
}));
jest.mock('./session-lookup', () => ({
  fetchTopUpTransactionForStripeSession: (
    sessionId: string,
    options?: { resolvedAuth?: unknown; requestMethod?: 'GET' | 'POST' }
  ) => mockServerLookup(sessionId, options),
}));
jest.mock('@/lib/payment-return-url', () => ({
  readPaymentReturnUrl: () => mockReadPaymentReturnUrl(),
}));
jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentUserOrRedirect: () => mockGetServerComponentUserOrRedirect(),
}));
jest.mock('@/components/BigLoader', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/layouts/PageContainer', () => ({
  PageContainer: ({ children }: { children?: React.ReactNode }) => children,
}));

// @swc/jest does not hoist jest.mock calls above static imports, so load the
// client component and server page only after the mocks are registered.
const pagePromise = import('./TopUpSuccessClient');
const serverPagePromise = import('./page');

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
  run: (unmount: () => Promise<void>) => Promise<void>,
  returnUrl: string | null = null,
  initialAttempt = 0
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
        root.render(createElement(TopUpSuccessPage, { returnUrl, initialAttempt }));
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

async function renderServerPage(search: string) {
  const { default: TopUpSuccessPage } = await serverPagePromise;
  return TopUpSuccessPage({
    searchParams: Promise.resolve(Object.fromEntries(new URLSearchParams(search))),
  });
}

beforeEach(() => {
  mockReadPaymentReturnUrl.mockResolvedValue(null);
  mockGetServerComponentUserOrRedirect.mockResolvedValue({
    auth: { user: { id: 'user-1' }, authFailedResponse: null },
    user: { id: 'user-1' },
  });
});

afterEach(() => {
  jest.useRealTimers();
  jest.clearAllMocks();
  throwOnRedirect = false;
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
  test('extension redirects immediately without looking up a transaction', async () => {
    await withTopUpSuccessPage('origin=extension&session_id=cs_test', async () => {
      await flushAct();
      expect(mockRedirect).toHaveBeenCalledTimes(1);
      expect(mockRedirect).toHaveBeenCalledWith('/sign-in-to-editor?path=profile');
      expect(mockFetchTopUpTransaction).not.toHaveBeenCalled();
    });
  });

  test('stored return URL redirects without looking up a transaction', async () => {
    await withTopUpSuccessPage(
      'session_id=cs_test',
      async () => {
        await flushAct();
        expect(mockRedirect).toHaveBeenCalledTimes(1);
        expect(mockRedirect).toHaveBeenCalledWith('/claw');
        expect(mockFetchTopUpTransaction).not.toHaveBeenCalled();
      },
      '/claw'
    );
  });

  test('starts the transaction lookup immediately when no return URL is stored', async () => {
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

  test('resumes polling from the server-resolved attempt', async () => {
    jest.useFakeTimers();
    mockFetchTopUpTransaction.mockResolvedValue({
      status: 'found',
      transaction: makeTransaction(),
    });
    await withTopUpSuccessPage(
      'session_id=cs_test',
      async () => {
        await flushAct();
        expect(mockFetchTopUpTransaction).not.toHaveBeenCalled();
        await act(async () => {
          await jest.advanceTimersByTimeAsync(100);
        });
        await flushAct();
        expect(mockFetchTopUpTransaction).toHaveBeenCalledTimes(1);
        expect(mockRedirect).toHaveBeenCalledWith(
          '/credits?topup-transaction-id=00000000-0000-0000-0000-000000000000'
        );
      },
      null,
      1
    );
  });

  test('stops retrying when the transaction is unavailable', async () => {
    mockFetchTopUpTransaction.mockResolvedValue({ status: 'unavailable' });
    await withTopUpSuccessPage('session_id=cs_test', async () => {
      await settle();
      expect(mockFetchTopUpTransaction).toHaveBeenCalledTimes(1);
      expect(mockRedirect).toHaveBeenCalledWith('/credits?topup-status=pending');
    });
  });

  test('retries a failed round trip and redirects to the found transaction', async () => {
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
});

describe('TopUpSuccessPage server resolution', () => {
  beforeEach(() => {
    throwOnRedirect = true;
  });

  test('redirects extension origin before auth, cookie reads, or lookups', async () => {
    await expect(renderServerPage('origin=extension&session_id=cs_test')).rejects.toBeInstanceOf(
      RedirectSignal
    );

    expect(mockRedirect).toHaveBeenCalledTimes(1);
    expect(mockRedirect).toHaveBeenCalledWith('/sign-in-to-editor?path=profile');
    expect(mockReadPaymentReturnUrl).not.toHaveBeenCalled();
    expect(mockGetServerComponentUserOrRedirect).not.toHaveBeenCalled();
    expect(mockServerLookup).not.toHaveBeenCalled();
  });

  test('redirects a stored return URL before auth or lookups', async () => {
    mockReadPaymentReturnUrl.mockResolvedValue('/claw');

    await expect(renderServerPage('session_id=cs_test')).rejects.toBeInstanceOf(RedirectSignal);

    expect(mockRedirect).toHaveBeenCalledWith('/claw');
    expect(mockGetServerComponentUserOrRedirect).not.toHaveBeenCalled();
    expect(mockServerLookup).not.toHaveBeenCalled();
  });

  test('resolves a found transaction on the server with cached auth and redirects', async () => {
    const resolvedAuth = { user: { id: 'user-1' }, authFailedResponse: null };
    mockGetServerComponentUserOrRedirect.mockResolvedValue({
      auth: resolvedAuth,
      user: { id: 'user-1' },
    });
    mockServerLookup.mockResolvedValue({
      status: 'found',
      transaction: makeTransaction(),
    });

    await expect(renderServerPage('session_id=cs_test')).rejects.toBeInstanceOf(RedirectSignal);

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledTimes(1);
    expect(mockServerLookup).toHaveBeenCalledTimes(1);
    expect(mockServerLookup).toHaveBeenCalledWith('cs_test', {
      resolvedAuth,
      requestMethod: 'GET',
    });
    expect(mockRedirect).toHaveBeenCalledWith(
      '/credits?topup-transaction-id=00000000-0000-0000-0000-000000000000'
    );
  });

  test('uses the first value for repeated session_id parameters', async () => {
    const resolvedAuth = { user: { id: 'user-1' }, authFailedResponse: null };
    mockGetServerComponentUserOrRedirect.mockResolvedValue({
      auth: resolvedAuth,
      user: { id: 'user-1' },
    });
    mockServerLookup.mockResolvedValue({
      status: 'found',
      transaction: makeTransaction(),
    });
    const { default: TopUpSuccessPage } = await serverPagePromise;

    await expect(
      TopUpSuccessPage({
        searchParams: Promise.resolve({
          session_id: ['cs_first', 'cs_second'],
        }),
      })
    ).rejects.toBeInstanceOf(RedirectSignal);

    expect(mockServerLookup).toHaveBeenCalledTimes(1);
    expect(mockServerLookup).toHaveBeenCalledWith('cs_first', {
      resolvedAuth,
      requestMethod: 'GET',
    });
    expect(mockRedirect).toHaveBeenCalledWith(
      '/credits?topup-transaction-id=00000000-0000-0000-0000-000000000000'
    );
  });

  test('redirects pending status immediately for an unavailable lookup', async () => {
    mockServerLookup.mockResolvedValue({ status: 'unavailable' });

    await expect(renderServerPage('session_id=cs_test')).rejects.toBeInstanceOf(RedirectSignal);

    expect(mockServerLookup).toHaveBeenCalledTimes(1);
    expect(mockRedirect).toHaveBeenCalledWith('/credits?topup-status=pending');
  });

  test('falls back to client polling when the server lookup rejects', async () => {
    mockServerLookup.mockRejectedValue(new Error('transient secret read failure'));

    const element = await renderServerPage('session_id=cs_test');

    expect(mockServerLookup).toHaveBeenCalledTimes(1);
    expect(mockRedirect).not.toHaveBeenCalled();
    expect(React.isValidElement(element)).toBe(true);
    const props = (
      element as React.ReactElement<{ returnUrl: string | null; initialAttempt: number }>
    ).props;
    expect(props.returnUrl).toBeNull();
    expect(props.initialAttempt).toBe(1);
  });

  test('renders the client with initialAttempt 1 only while settlement is pending', async () => {
    mockServerLookup.mockResolvedValue({ status: 'pending' });

    const element = await renderServerPage('session_id=cs_test');

    expect(mockServerLookup).toHaveBeenCalledTimes(1);
    expect(mockRedirect).not.toHaveBeenCalled();
    expect(React.isValidElement(element)).toBe(true);
    const props = (
      element as React.ReactElement<{ returnUrl: string | null; initialAttempt: number }>
    ).props;
    expect(props.returnUrl).toBeNull();
    expect(props.initialAttempt).toBe(1);
  });
});
