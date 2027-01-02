import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as CardModule from './SignedInDevicesCard';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockQueryClient = {
  cancelQueries: jest.fn<(options?: unknown) => Promise<void>>(async () => {}),
  removeQueries: jest.fn(),
  setQueryData: jest.fn(),
};
const mockRefetch = jest.fn<() => Promise<unknown>>(async () => ({}));
const mockFetch = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockQueryResult: {
  data: unknown;
  isError: boolean;
  error: Error | null;
  refetch: () => Promise<unknown>;
} = {
  data: undefined,
  isError: false,
  error: null,
  refetch: mockRefetch,
};
let capturedQueryFn: ((ctx: { signal: AbortSignal }) => Promise<unknown>) | undefined;
type CapturedQueryOptions = {
  queryKey?: readonly unknown[];
  refetchOnWindowFocus?: boolean;
  staleTime?: number | ((query: { state: { data?: unknown } }) => number);
  gcTime?: number;
  queryFn?: (ctx: { signal: AbortSignal }) => Promise<unknown>;
};
let capturedQueryOptions: CapturedQueryOptions | undefined;
let mockAlertDialogCloseAutoFocus: ((event: { preventDefault: () => void }) => void) | undefined;

jest.mock('@tanstack/react-query', () => ({
  useQuery: (opts: CapturedQueryOptions) => {
    capturedQueryOptions = opts;
    capturedQueryFn = opts.queryFn;
    return mockQueryResult;
  },
  useQueryClient: () => mockQueryClient,
}));
jest.mock('@/components/ui/alert-dialog', () => {
  const Context = React.createContext(false);

  function AlertDialog({ open, children }: { open: boolean; children?: React.ReactNode }) {
    return React.createElement(Context.Provider, { value: open }, children);
  }

  function AlertDialogContent({
    children,
    onCloseAutoFocus,
  }: {
    children?: React.ReactNode;
    onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
  }) {
    mockAlertDialogCloseAutoFocus = onCloseAutoFocus;
    return React.useContext(Context)
      ? React.createElement('div', { role: 'dialog' }, children)
      : null;
  }

  const block = (tag: string) =>
    function Block({ children, ...props }: Record<string, unknown> & { children?: unknown }) {
      return React.createElement(tag, props, children as React.ReactNode);
    };

  return {
    AlertDialog,
    AlertDialogContent,
    AlertDialogHeader: block('div'),
    AlertDialogFooter: block('div'),
    AlertDialogTitle: block('h2'),
    AlertDialogDescription: block('p'),
    AlertDialogCancel: block('button'),
    AlertDialogAction: block('button'),
  };
});

let SignedInDevicesCard: typeof CardModule.SignedInDevicesCard;

beforeAll(async () => {
  ({ SignedInDevicesCard } = await import('./SignedInDevicesCard'));
});

const nowSec = Math.floor(Date.now() / 1000);
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const DEVICE = {
  sid: '11111111-1111-4111-8111-111111111111',
  client_id: 'kilo-cli',
  device_label: 'MacBook Pro CLI',
  platform: 'darwin',
  org: ORG_ID,
  signed_in_at: nowSec - 86_400,
  last_used_at: nowSec - 300,
  expires_at: nowSec + 86_400 * 30,
};

const BASE = {
  sessionRef: 'session-reference',
  canSignIn: true,
  organizations: [{ id: ORG_ID, name: 'Acme Corp' }],
};

beforeEach(() => {
  mockAlertDialogCloseAutoFocus = undefined;
  mockQueryResult.data = { status: 'empty' };
  mockQueryResult.isError = false;
  mockQueryResult.error = null;
  mockQueryClient.cancelQueries.mockReset();
  mockQueryClient.cancelQueries.mockResolvedValue(undefined);
  mockQueryClient.setQueryData.mockReset();
  mockFetch.mockReset();
  mockRefetch.mockReset();
  mockRefetch.mockResolvedValue({});
  capturedQueryOptions = undefined;
  capturedQueryFn = undefined;
  (globalThis as { fetch: unknown }).fetch = mockFetch;
});

afterEach(() => {
  jest.clearAllMocks();
});

function withDom(run: (container: HTMLElement, root: Root) => Promise<void> | void) {
  const { parseHTML } = createRequire(import.meta.url)('linkedom') as {
    parseHTML: (html: string) => { window: Window & typeof globalThis; document: Document };
  };
  const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  (globalThis as { window: unknown }).window = win;
  (globalThis as { document: unknown }).document = doc;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const root = createRoot(container);
  return Promise.resolve()
    .then(() => run(container, root))
    .finally(async () => {
      await act(async () => {
        root.unmount();
      });
      (globalThis as { window: unknown }).window = prevWindow;
      (globalThis as { document: unknown }).document = prevDocument;
    });
}

describe('SignedInDevicesCard', () => {
  it('restores focus to the Disconnect button when the confirmation dialog closes', async () => {
    mockQueryResult.data = { status: 'ready', devices: [DEVICE] };
    await withDom(async (container, root) => {
      await act(async () => {
        root.render(createElement(SignedInDevicesCard, BASE));
      });
      const disconnectBtn = [...container.querySelectorAll('button')].find(
        btn => btn.textContent?.trim() === 'Disconnect'
      );
      expect(disconnectBtn).toBeDefined();
      await act(async () => {
        disconnectBtn?.click();
      });
      const focusSpy = jest.spyOn(disconnectBtn as HTMLButtonElement, 'focus');
      const preventDefault = jest.fn();

      expect(mockAlertDialogCloseAutoFocus).toBeDefined();
      act(() => {
        mockAlertDialogCloseAutoFocus?.({ preventDefault });
      });

      expect(preventDefault).toHaveBeenCalled();
      expect(focusSpy).toHaveBeenCalled();
    });
  });

  it('moves focus to the card container when the dialog is cancelled after the opener is detached', async () => {
    mockQueryResult.data = { status: 'ready', devices: [DEVICE] };
    await withDom(async (container, root) => {
      await act(async () => {
        root.render(createElement(SignedInDevicesCard, BASE));
      });
      const disconnectBtn = [...container.querySelectorAll('button')].find(
        btn => btn.textContent?.trim() === 'Disconnect'
      );
      expect(disconnectBtn).toBeDefined();
      await act(async () => {
        disconnectBtn?.click();
      });
      const focusSpy = jest.spyOn(disconnectBtn as HTMLButtonElement, 'focus');
      const card = container.querySelector('[tabindex="-1"]') as HTMLElement | null;
      expect(card).not.toBeNull();
      const cardFocusSpy = jest.spyOn(card as HTMLElement, 'focus');

      mockQueryResult.data = { status: 'empty' };
      await act(async () => {
        root.render(createElement(SignedInDevicesCard, BASE));
      });
      expect(disconnectBtn?.isConnected).toBe(false);

      const preventDefault = jest.fn();
      act(() => {
        mockAlertDialogCloseAutoFocus?.({ preventDefault });
      });

      expect(preventDefault).toHaveBeenCalled();
      expect(focusSpy).not.toHaveBeenCalled();
      expect(cardFocusSpy).toHaveBeenCalled();
    });
  });

  it('moves focus to the card container when the dialog is cancelled after the opener is disabled', async () => {
    mockQueryResult.data = { status: 'ready', devices: [DEVICE] };
    await withDom(async (container, root) => {
      await act(async () => {
        root.render(createElement(SignedInDevicesCard, BASE));
      });
      const disconnectBtn = [...container.querySelectorAll('button')].find(
        btn => btn.textContent?.trim() === 'Disconnect'
      );
      expect(disconnectBtn).toBeDefined();
      await act(async () => {
        disconnectBtn?.click();
      });
      const focusSpy = jest.spyOn(disconnectBtn as HTMLButtonElement, 'focus');
      const card = container.querySelector('[tabindex="-1"]') as HTMLElement | null;
      expect(card).not.toBeNull();
      const cardFocusSpy = jest.spyOn(card as HTMLElement, 'focus');
      (disconnectBtn as HTMLButtonElement).disabled = true;
      expect((disconnectBtn as HTMLButtonElement).disabled).toBe(true);

      const preventDefault = jest.fn();
      act(() => {
        mockAlertDialogCloseAutoFocus?.({ preventDefault });
      });

      expect(preventDefault).toHaveBeenCalled();
      expect(focusSpy).not.toHaveBeenCalled();
      expect(cardFocusSpy).toHaveBeenCalled();
    });
  });

  it('moves focus to the stable card container when a confirmed disconnect disables and removes the opener', async () => {
    mockQueryResult.data = { status: 'ready', devices: [DEVICE] };
    const pending = Promise.withResolvers<Response>();
    mockFetch.mockReturnValueOnce(pending.promise);
    await withDom(async (container, root) => {
      await act(async () => {
        root.render(createElement(SignedInDevicesCard, BASE));
      });
      const disconnectBtn = [...container.querySelectorAll('button')].find(
        btn => btn.textContent?.trim() === 'Disconnect'
      );
      expect(disconnectBtn).toBeDefined();
      await act(async () => {
        disconnectBtn?.click();
      });
      const focusSpy = jest.spyOn(disconnectBtn as HTMLButtonElement, 'focus');
      const card = container.querySelector('[tabindex="-1"]') as HTMLElement | null;
      expect(card).not.toBeNull();
      const cardFocusSpy = jest.spyOn(card as HTMLElement, 'focus');

      const confirmBtn = [
        ...(container.querySelector('[role="dialog"]')?.querySelectorAll('button') ?? []),
      ].find(btn => btn.textContent === 'Disconnect');
      await act(async () => {
        confirmBtn?.click();
      });
      expect((disconnectBtn as HTMLButtonElement).disabled).toBe(true);

      const preventDefault = jest.fn();
      act(() => {
        mockAlertDialogCloseAutoFocus?.({ preventDefault });
      });

      expect(preventDefault).toHaveBeenCalled();
      expect(focusSpy).not.toHaveBeenCalled();
      expect(cardFocusSpy).toHaveBeenCalled();
    });
  });

  it('keeps focus on the card after a confirmed disconnect fails without disabling the opener', async () => {
    mockQueryResult.data = { status: 'ready', devices: [DEVICE] };
    mockFetch.mockResolvedValueOnce(Response.json({ error: 'not_found' }, { status: 404 }));
    await withDom(async (container, root) => {
      await act(async () => {
        root.render(createElement(SignedInDevicesCard, BASE));
      });
      const disconnectBtn = [...container.querySelectorAll('button')].find(
        btn => btn.textContent?.trim() === 'Disconnect'
      );
      expect(disconnectBtn).toBeDefined();
      await act(async () => {
        disconnectBtn?.click();
      });
      const focusSpy = jest.spyOn(disconnectBtn as HTMLButtonElement, 'focus');
      const card = container.querySelector('[tabindex="-1"]') as HTMLElement | null;
      expect(card).not.toBeNull();
      const cardFocusSpy = jest.spyOn(card as HTMLElement, 'focus');

      const confirmBtn = [
        ...(container.querySelector('[role="dialog"]')?.querySelectorAll('button') ?? []),
      ].find(btn => btn.textContent === 'Disconnect');
      await act(async () => {
        confirmBtn?.click();
      });
      expect((disconnectBtn as HTMLButtonElement).disabled).toBe(false);

      const preventDefault = jest.fn();
      act(() => {
        mockAlertDialogCloseAutoFocus?.({ preventDefault });
      });

      expect(preventDefault).toHaveBeenCalled();
      expect(focusSpy).not.toHaveBeenCalled();
      expect(cardFocusSpy).toHaveBeenCalled();

      focusSpy.mockClear();
      cardFocusSpy.mockClear();
      await act(async () => {
        disconnectBtn?.click();
      });
      act(() => {
        mockAlertDialogCloseAutoFocus?.({ preventDefault });
      });
      expect(focusSpy).toHaveBeenCalled();
      expect(cardFocusSpy).not.toHaveBeenCalled();
    });
  });

  it('renders sign_in, loading, empty, retryable, failed, stale, and ready states', () => {
    const signInHtml = renderToStaticMarkup(
      createElement(SignedInDevicesCard, { ...BASE, sessionRef: null })
    );
    expect(signInHtml).toContain('Sign in with Kilo');

    mockQueryResult.data = undefined;
    const loadingHtml = renderToStaticMarkup(createElement(SignedInDevicesCard, BASE));
    expect(loadingHtml).toContain('Loading signed-in apps and devices');

    mockQueryResult.data = { status: 'empty' };
    const emptyHtml = renderToStaticMarkup(createElement(SignedInDevicesCard, BASE));
    expect(emptyHtml).toContain('No apps or devices use the newer sign-in method.');

    mockQueryResult.data = {
      status: 'retryable',
      message: 'Signed-in apps are temporarily unavailable. Try again.',
    };
    const retryableHtml = renderToStaticMarkup(createElement(SignedInDevicesCard, BASE));
    expect(retryableHtml).toContain('temporarily unavailable');
    expect(retryableHtml).toContain('Try again');

    mockQueryResult.data = {
      status: 'failed',
      message: 'Couldn’t load signed-in apps. Reload this page or sign in again.',
    };
    const failedHtml = renderToStaticMarkup(createElement(SignedInDevicesCard, BASE));
    expect(failedHtml).toContain('Reload account page');

    mockQueryResult.data = { status: 'stale' };
    const staleHtml = renderToStaticMarkup(createElement(SignedInDevicesCard, BASE));
    expect(staleHtml).toContain('Your session changed.');

    mockQueryResult.data = { status: 'ready', devices: [DEVICE] };
    const readyHtml = renderToStaticMarkup(createElement(SignedInDevicesCard, BASE));
    expect(readyHtml).toContain('MacBook Pro CLI');
    expect(readyHtml).toContain('Acme Corp');
    expect(readyHtml).toContain('darwin');
    expect(readyHtml).toContain('Disconnect');
  });

  it('keeps a stable session-scoped query key with bounded cache and error retry freshness', () => {
    mockQueryResult.data = { status: 'ready', devices: [DEVICE] };
    renderToStaticMarkup(createElement(SignedInDevicesCard, BASE));

    expect(capturedQueryOptions?.queryKey).toEqual(['uts-signed-in-devices', 'session-reference']);
    expect(capturedQueryOptions?.refetchOnWindowFocus).toBe(false);
    expect(capturedQueryOptions?.gcTime).toBe(5 * 60_000);
    const staleTime = capturedQueryOptions?.staleTime;
    expect(typeof staleTime).toBe('function');
    if (typeof staleTime !== 'function') throw new Error('expected a staleTime function');
    const staleFor = (data: unknown) => staleTime({ state: { data } });
    expect(staleFor({ status: 'ready', devices: [DEVICE] })).toBe(60_000);
    expect(staleFor({ status: 'empty' })).toBe(60_000);
    expect(staleFor({ status: 'retryable', message: 'Try again.' })).toBe(0);
    expect(staleFor({ status: 'failed', message: 'Failed.' })).toBe(0);
    expect(staleFor({ status: 'stale' })).toBe(0);
    expect(staleFor(undefined)).toBe(0);

    // A remount in the same session reuses the cache key; another session never does.
    mockQueryResult.data = { status: 'empty' };
    renderToStaticMarkup(createElement(SignedInDevicesCard, BASE));
    expect(capturedQueryOptions?.queryKey).toEqual(['uts-signed-in-devices', 'session-reference']);
    renderToStaticMarkup(
      createElement(SignedInDevicesCard, { ...BASE, sessionRef: 'other-session-reference' })
    );
    expect(capturedQueryOptions?.queryKey).toEqual([
      'uts-signed-in-devices',
      'other-session-reference',
    ]);
  });

  it('disconnects a device on 204 and removes it from the cached list without refetching', async () => {
    mockQueryResult.data = { status: 'ready', devices: [DEVICE] };
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await withDom(async (container, root) => {
      await act(async () => {
        root.render(createElement(SignedInDevicesCard, BASE));
      });
      const disconnectBtn = [...container.querySelectorAll('button')].find(btn =>
        btn.textContent?.includes('Disconnect')
      );
      expect(disconnectBtn).toBeDefined();
      await act(async () => {
        disconnectBtn?.click();
      });
      const dialog = container.querySelector('[role="dialog"]');
      expect(dialog?.textContent).toContain('Disconnect sign-in?');
      expect(dialog?.textContent).toContain('Acme Corp');
      const confirmBtn = [...(dialog?.querySelectorAll('button') ?? [])].find(
        btn => btn.textContent === 'Disconnect'
      );
      await act(async () => {
        confirmBtn?.click();
      });
      expect(mockFetch).toHaveBeenCalledWith(
        `/api/account/devices/${DEVICE.sid}`,
        expect.objectContaining({
          method: 'DELETE',
          headers: { 'x-kilo-credential-session': 'session-reference' },
        })
      );
      expect(mockRefetch).not.toHaveBeenCalled();
      expect(mockQueryClient.cancelQueries).toHaveBeenCalledWith({
        queryKey: ['uts-signed-in-devices', 'session-reference'],
        exact: true,
      });
      expect(mockQueryClient.setQueryData).toHaveBeenCalledTimes(1);
      const [cacheKey, updater] = mockQueryClient.setQueryData.mock.calls[0] as [
        readonly unknown[],
        (current: unknown) => unknown,
      ];
      expect(cacheKey).toEqual(['uts-signed-in-devices', 'session-reference']);
      const current = { status: 'ready', devices: [DEVICE] } as const;
      expect(updater(current)).toEqual({ status: 'empty' });
      const unchanged = { status: 'failed', message: 'Failed.' } as const;
      expect(updater(unchanged)).toBe(unchanged);
      const otherDevice = { ...DEVICE, sid: '33333333-3333-4333-8333-333333333333' };
      const untouched = { status: 'ready', devices: [otherDevice] } as const;
      expect(updater(untouched)).toBe(untouched);
    });
  });

  it('waits for an in-flight device list fetch to cancel before applying the local removal', async () => {
    mockQueryResult.data = { status: 'ready', devices: [DEVICE] };
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    let resolveCancel: (() => void) | undefined;
    mockQueryClient.cancelQueries.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveCancel = resolve;
        })
    );
    await withDom(async (container, root) => {
      await act(async () => {
        root.render(createElement(SignedInDevicesCard, BASE));
      });
      const disconnectBtn = [...container.querySelectorAll('button')].find(btn =>
        btn.textContent?.includes('Disconnect')
      );
      expect(disconnectBtn).toBeDefined();
      await act(async () => {
        disconnectBtn?.click();
      });
      const dialog = container.querySelector('[role="dialog"]');
      const confirmBtn = [...(dialog?.querySelectorAll('button') ?? [])].find(
        btn => btn.textContent === 'Disconnect'
      );
      await act(async () => {
        confirmBtn?.click();
      });
      expect(mockQueryClient.cancelQueries).toHaveBeenCalledTimes(1);
      expect(mockQueryClient.setQueryData).not.toHaveBeenCalled();
      await act(async () => {
        resolveCancel?.();
        await Promise.resolve();
      });
      expect(mockQueryClient.setQueryData).toHaveBeenCalledTimes(1);
    });
  });

  it('shows retryable error on 503, non-retryable on 404, and retires to stale on 401', async () => {
    mockQueryResult.data = { status: 'ready', devices: [DEVICE] };
    mockFetch
      .mockResolvedValueOnce(Response.json({ error: 'credentials_unavailable' }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ error: 'not_found' }, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ error: 'uts_session_stale' }, { status: 401 }));

    await withDom(async (container, root) => {
      await act(async () => {
        root.render(createElement(SignedInDevicesCard, BASE));
      });
      const openAndConfirm = async () => {
        const disconnectBtn = [...container.querySelectorAll('button')].find(
          btn => btn.textContent?.trim() === 'Disconnect'
        );
        await act(async () => {
          disconnectBtn?.click();
        });
        const confirmBtn = [
          ...(container.querySelector('[role="dialog"]')?.querySelectorAll('button') ?? []),
        ].find(btn => btn.textContent === 'Disconnect');
        await act(async () => {
          confirmBtn?.click();
        });
      };

      // 503 -> retryable with Try again
      await openAndConfirm();
      expect(container.textContent).toContain('Try again');

      // Retrying via Try again -> 404 non-retryable without Try again
      const retryBtn = [...container.querySelectorAll('button')].find(
        btn => btn.textContent?.trim() === 'Try again'
      );
      await act(async () => {
        retryBtn?.click();
      });
      expect(container.textContent).toContain('Reload the page and check the list.');
      expect(container.textContent).not.toContain('Try again');
      // 401 uts_session_stale -> retires to stale
      await openAndConfirm();
      expect(container.textContent).toContain('Your session changed.');
    });
  });

  it('blocks sibling disconnects while a retryable disconnect is unresolved before and after refresh', async () => {
    const otherDevice = {
      ...DEVICE,
      sid: '33333333-3333-4333-8333-333333333333',
      device_label: 'Other Mac',
    };
    mockQueryResult.data = { status: 'ready', devices: [DEVICE, otherDevice] };
    mockFetch
      .mockResolvedValueOnce(Response.json({ error: 'credentials_unavailable' }, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    await withDom(async (container, root) => {
      await act(async () => {
        root.render(createElement(SignedInDevicesCard, BASE));
      });
      const disconnectButtons = () =>
        [...container.querySelectorAll('button')].filter(
          btn => btn.textContent?.trim() === 'Disconnect'
        );
      await act(async () => {
        disconnectButtons()[0]?.click();
      });
      const confirmBtn = [
        ...(container.querySelector('[role="dialog"]')?.querySelectorAll('button') ?? []),
      ].find(btn => btn.textContent === 'Disconnect');
      await act(async () => {
        confirmBtn?.click();
      });
      expect(container.textContent).toContain('Try again');
      // Even before the failed row disappears from the list, sibling Disconnect buttons stay locked.
      expect(disconnectButtons().every(btn => btn.hasAttribute('disabled'))).toBe(true);

      // Simulate a list refresh that omits the already-committed grant while a sibling remains.
      mockQueryResult.data = { status: 'ready', devices: [otherDevice] };
      await act(async () => {
        root.render(createElement(SignedInDevicesCard, BASE));
      });
      expect(container.textContent).toContain('Other Mac');
      expect(container.textContent).toContain('Couldn’t disconnect this sign-in right now.');
      const siblingDisconnectBtn = disconnectButtons()[0];
      expect(siblingDisconnectBtn?.hasAttribute('disabled')).toBe(true);
      const retryBtn = [...container.querySelectorAll('button')].find(
        btn => btn.textContent?.trim() === 'Try again'
      );
      expect(retryBtn).toBeDefined();
      await act(async () => {
        retryBtn?.click();
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockRefetch).not.toHaveBeenCalled();
      expect(mockQueryClient.cancelQueries).toHaveBeenCalledWith({
        queryKey: ['uts-signed-in-devices', 'session-reference'],
        exact: true,
      });
      expect(mockQueryClient.setQueryData).toHaveBeenCalledTimes(1);
      const [, updater] = mockQueryClient.setQueryData.mock.calls[0] as [
        readonly unknown[],
        (current: unknown) => unknown,
      ];
      expect(updater({ status: 'ready', devices: [DEVICE, otherDevice] })).toEqual({
        status: 'ready',
        devices: [otherDevice],
      });
      expect(container.textContent).not.toContain('Couldn’t disconnect');
      expect(siblingDisconnectBtn?.hasAttribute('disabled')).toBe(false);
    });
  });

  it('exercises the real queryFn for 200 ready, 401 stale retire, 503 retryable, 403 failed, and malformed 200', async () => {
    mockFetch
      .mockResolvedValueOnce(Response.json({ devices: [DEVICE] }, { status: 200 }))
      .mockResolvedValueOnce(Response.json({ error: 'uts_session_stale' }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ error: 'credentials_unavailable' }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ error: 'forbidden' }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ devices: [{ bad: true }] }, { status: 200 }));

    await withDom(async (container, root) => {
      await act(async () => {
        root.render(createElement(SignedInDevicesCard, BASE));
      });
      expect(capturedQueryFn).toBeDefined();
      const signal = new AbortController().signal;

      const ok = await capturedQueryFn!({ signal });
      expect(ok).toEqual({ status: 'ready', devices: [DEVICE] });
      expect(mockFetch).toHaveBeenCalledWith(
        '/api/account/devices',
        expect.objectContaining({
          headers: { 'x-kilo-credential-session': 'session-reference' },
        })
      );

      let stale: unknown;
      await act(async () => {
        stale = await capturedQueryFn!({ signal });
      });
      expect(stale).toEqual({ status: 'stale' });
      expect(container.textContent).toContain('Your session changed.');

      expect(await capturedQueryFn!({ signal })).toMatchObject({ status: 'retryable' });
      expect(await capturedQueryFn!({ signal })).toMatchObject({ status: 'failed' });
      expect(await capturedQueryFn!({ signal })).toMatchObject({ status: 'failed' });
    });
  });

  it('leaves the cache untouched when the card lifetime is aborted before the 204 response resolves', async () => {
    mockQueryResult.data = { status: 'ready', devices: [DEVICE] };
    const pending = Promise.withResolvers<Response>();
    mockFetch.mockReturnValueOnce(pending.promise);
    await withDom(async (container, root) => {
      await act(async () => {
        root.render(createElement(SignedInDevicesCard, BASE));
      });
      const disconnectBtn = [...container.querySelectorAll('button')].find(
        btn => btn.textContent?.trim() === 'Disconnect'
      );
      await act(async () => {
        disconnectBtn?.click();
      });
      const confirmBtn = [
        ...(container.querySelector('[role="dialog"]')?.querySelectorAll('button') ?? []),
      ].find(btn => btn.textContent === 'Disconnect');
      await act(async () => {
        confirmBtn?.click();
      });
      await act(async () => {
        const event = new window.Event('storage');
        Object.assign(event, {
          key: 'nextauth.message',
          newValue: JSON.stringify({ event: 'session', data: { trigger: 'signout' } }),
        });
        window.dispatchEvent(event);
      });
      mockQueryClient.setQueryData.mockClear();
      await act(async () => {
        pending.resolve(new Response(null, { status: 204 }));
        await pending.promise;
        await Promise.resolve();
      });
      expect(mockQueryClient.setQueryData).not.toHaveBeenCalled();
      expect(mockRefetch).not.toHaveBeenCalled();
    });
  });

  it('explains when sign-in is unavailable and canSignIn is false', () => {
    const html = renderToStaticMarkup(
      createElement(SignedInDevicesCard, { ...BASE, sessionRef: null, canSignIn: false })
    );
    expect(html).toContain('A new sign-in is unavailable. Your current session has not ended.');
    expect(html).not.toContain('Sign in with Kilo');
  });
});
