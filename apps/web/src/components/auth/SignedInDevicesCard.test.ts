import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as CardModule from './SignedInDevicesCard';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockQueryClient = { removeQueries: jest.fn() };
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

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => mockQueryResult,
  useQueryClient: () => mockQueryClient,
}));

jest.mock('@/components/ui/alert-dialog', () => {
  const Context = React.createContext(false);

  function AlertDialog({ open, children }: { open: boolean; children?: React.ReactNode }) {
    return React.createElement(Context.Provider, { value: open }, children);
  }

  function AlertDialogContent({ children }: { children?: React.ReactNode }) {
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
  mockQueryResult.data = { status: 'empty' };
  mockQueryResult.isError = false;
  mockQueryResult.error = null;
  mockFetch.mockReset();
  mockRefetch.mockReset();
  mockRefetch.mockResolvedValue({});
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
    expect(emptyHtml).toContain('No apps or devices are signed in.');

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

  it('disconnects a device on 204 and refetches the list', async () => {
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
      expect(mockRefetch).toHaveBeenCalledTimes(1);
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

      // 404 -> non-retryable without Try again
      await openAndConfirm();
      expect(container.textContent).toContain('Reload the page and check the list.');
      expect(container.textContent).not.toContain('Try again');

      // 401 uts_session_stale -> retires to stale
      await openAndConfirm();
      expect(container.textContent).toContain('Your session changed.');
    });
  });

  it('keeps a failed disconnect retryable at card level even after the row leaves the list', async () => {
    mockQueryResult.data = { status: 'ready', devices: [DEVICE] };
    mockFetch
      .mockResolvedValueOnce(Response.json({ error: 'credentials_unavailable' }, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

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
      expect(container.textContent).toContain('Try again');

      // Simulate a list refresh that omits the already-committed grant while a sibling remains.
      const otherDevice = {
        ...DEVICE,
        sid: '33333333-3333-4333-8333-333333333333',
        device_label: 'Other Mac',
      };
      mockQueryResult.data = { status: 'ready', devices: [otherDevice] };
      await act(async () => {
        root.render(createElement(SignedInDevicesCard, BASE));
      });
      expect(container.textContent).toContain('Other Mac');
      expect(container.textContent).toContain('Couldn’t disconnect this sign-in right now.');
      const siblingDisconnectBtn = [...container.querySelectorAll('button')].find(
        btn => btn.textContent?.trim() === 'Disconnect'
      );
      expect(siblingDisconnectBtn?.hasAttribute('disabled')).toBe(true);
      const retryBtn = [...container.querySelectorAll('button')].find(
        btn => btn.textContent?.trim() === 'Try again'
      );
      expect(retryBtn).toBeDefined();
      await act(async () => {
        retryBtn?.click();
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockRefetch).toHaveBeenCalledTimes(1);
      expect(container.textContent).not.toContain('Couldn’t disconnect');
      expect(siblingDisconnectBtn?.hasAttribute('disabled')).toBe(false);
    });
  });
});
