import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SessionsPageContent as SessionsPageContentComponent } from './SessionsPageContent';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockSignOutBrowser = jest.fn<(options: Record<string, unknown>) => Promise<boolean>>(
  async () => true
);
const mockRevokeSession = jest.fn<
  (variables: { sessionId: string; expectedUserId: string }) => Promise<unknown>
>(async () => ({ success: true, revoked: true }));
const mockInvalidateQueries = jest.fn();
const mockRefetch = jest.fn();
const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();

const listQueryOptions = jest.fn(
  (input: { expectedUserId: string }, _options: { staleTime: number }) => ({
    queryKey: ['user', 'listDeviceSessions', input],
  })
);

const mockTrpc = {
  user: {
    listDeviceSessions: {
      queryOptions: listQueryOptions,
    },
    revokeDeviceSessionById: {
      mutationOptions: (options: Record<string, unknown>) => ({
        ...options,
        mutationFn: mockRevokeSession,
      }),
    },
  },
};

type QueryResult = {
  data: unknown[] | undefined;
  isPending: boolean;
  isError: boolean;
  error?: { data: { code: string } };
  refetch: () => void;
};

const LISTED: QueryResult = {
  data: undefined,
  isPending: false,
  isError: false,
  refetch: mockRefetch,
};

let mockQueryResult: QueryResult = { ...LISTED };

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => mockTrpc,
}));

jest.mock('@tanstack/react-query', () => {
  function useMutation(options: any) {
    const [isPending, setIsPending] = React.useState(false);
    const [error, setError] = React.useState<unknown>(null);
    const mutate = (variables: unknown) => {
      setIsPending(true);
      setError(null);
      Promise.resolve()
        .then(() => options.mutationFn(variables))
        .then(
          (data: unknown) => {
            setIsPending(false);
            options.onSuccess?.(data, variables);
          },
          (error: unknown) => {
            setIsPending(false);
            setError(error);
            options.onError?.(error, variables);
          }
        );
    };
    return { isPending, mutate, error };
  }

  return {
    useQuery: () => mockQueryResult,
    useMutation,
    useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
  };
});

let mockAlertDialogOnOpenChange: ((open: boolean) => void) | undefined;
let mockAlertDialogOnCloseAutoFocus: ((event: { preventDefault: () => void }) => void) | undefined;

jest.mock('@/lib/auth/browser-sign-out', () => ({
  // Mirrors the real hook: onStart for every admitted attempt, and onUnfinished whenever that
  // attempt stops without a confirmed sign-out (a false result or an unexpected error). The hook
  // handles its own unfinished, account-changed and in-flight outcomes; only other errors rethrow.
  useBrowserSignOut: () => async (options: Record<string, unknown>) => {
    const attempt = options as { onStart?: () => void; onUnfinished?: () => void };
    attempt.onStart?.();
    try {
      const signedOut = await mockSignOutBrowser(options);
      if (!signedOut) attempt.onUnfinished?.();
      return signedOut;
    } catch (error) {
      attempt.onUnfinished?.();
      throw error;
    }
  },
}));

jest.mock('sonner', () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}));

// Radix renders through a portal and needs a full browser; this keeps the
// controlled open/close contract the page relies on.
jest.mock('@/components/ui/alert-dialog', () => {
  function AlertDialog({ open, children, onOpenChange }: any) {
    mockAlertDialogOnOpenChange = onOpenChange;
    const wasOpen = React.useRef(false);
    React.useEffect(() => {
      if (wasOpen.current && !open) {
        const onCloseAutoFocus = mockAlertDialogOnCloseAutoFocus;
        mockAlertDialogOnCloseAutoFocus = undefined;
        onCloseAutoFocus?.({ preventDefault: () => {} });
      }
      wasOpen.current = Boolean(open);
    }, [open]);
    return open ? React.createElement(React.Fragment, null, children) : null;
  }
  const block = (tag: string) =>
    function Block({ children }: any) {
      return React.createElement(tag, null, children);
    };
  function Content({ children, onCloseAutoFocus }: any) {
    mockAlertDialogOnCloseAutoFocus = onCloseAutoFocus;
    return React.createElement('div', { role: 'alertdialog' }, children);
  }
  function Action({ children, disabled, onClick, 'aria-busy': ariaBusy }: any) {
    return React.createElement(
      'button',
      { type: 'button', disabled, onClick, 'aria-busy': ariaBusy },
      children
    );
  }
  function Cancel({ children, disabled }: any) {
    return React.createElement(
      'button',
      {
        type: 'button',
        disabled,
        onClick: () => {
          if (!disabled) mockAlertDialogOnOpenChange?.(false);
        },
      },
      children
    );
  }
  return {
    AlertDialog,
    AlertDialogAction: Action,
    AlertDialogCancel: Cancel,
    AlertDialogContent: Content,
    AlertDialogDescription: block('p'),
    AlertDialogFooter: block('div'),
    AlertDialogHeader: block('div'),
    AlertDialogTitle: block('h2'),
  };
});

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

const APP_SESSION = {
  id: 'device-app-1',
  kind: 'app',
  platform: 'ios',
  clientName: null,
  created_at: daysAgo(3),
  last_seen_at: daysAgo(0.01),
  isCurrent: false,
};

const CLI_SESSION = {
  id: 'device-cli-1',
  kind: 'cli',
  platform: null,
  clientName: null,
  created_at: daysAgo(14),
  last_seen_at: daysAgo(1),
  isCurrent: false,
};

const DEFAULT_PROPS = {
  currentBrowserLabel: 'Chrome on macOS',
  currentUserId: 'user-1',
};
const LIST_QUERY_KEY = [
  'user',
  'listDeviceSessions',
  { expectedUserId: DEFAULT_PROPS.currentUserId },
];
const ACCOUNT_CHANGED = { data: { code: 'CONFLICT' } };

let SessionsPageContent!: typeof SessionsPageContentComponent;

beforeAll(async () => {
  ({ SessionsPageContent } = await import('./SessionsPageContent'));
});

beforeEach(() => {
  jest.clearAllMocks();
  mockQueryResult = { ...LISTED };
  mockAlertDialogOnOpenChange = undefined;
  mockAlertDialogOnCloseAutoFocus = undefined;
});

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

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
  const focused: Element[] = [];
  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get: () => focused.at(-1) ?? document.body,
  });
  Object.defineProperty(window.HTMLElement.prototype, 'focus', {
    configurable: true,
    value(this: Element) {
      focused.push(this);
    },
  });
  const installed = {
    window,
    document,
    HTMLElement: window.HTMLElement,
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
  };
  // Save the descriptors, not the values: a global absent in node must be deleted, not left as an
  // own property holding undefined.
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  Object.assign(globalThis, installed);

  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

type Mounted = { container: HTMLElement; root?: Root; cleanup: () => void };

let mounted: Mounted | undefined;

function mountContent(props: React.ComponentProps<typeof SessionsPageContentComponent>) {
  const dom = installDom();
  // Registered before the render: a throw from createRoot or render must still uninstall the DOM.
  const entry: Mounted = {
    container: dom.container,
    cleanup: () => {
      if (entry.root) act(() => entry.root?.unmount());
      dom.cleanup();
    },
  };
  mounted = entry;
  act(() => {
    entry.root = createRoot(dom.container);
    entry.root.render(createElement(SessionsPageContent, props));
  });
  return entry;
}

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function signOutButtons(container: ParentNode): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll('tbody tr')).flatMap(row => {
    const button = Array.from(row.querySelectorAll('button')).find(
      candidate => candidate.textContent?.trim() === 'Sign out'
    );
    return button ? [button as HTMLButtonElement] : [];
  });
}

function renderContent(props = DEFAULT_PROPS): string {
  return renderToStaticMarkup(createElement(SessionsPageContent, props));
}

describe('SessionsPageContent', () => {
  it('lists this browser first, then the tracked app and CLI sessions, with the coverage notice', () => {
    mockQueryResult = { ...LISTED, data: [APP_SESSION, CLI_SESSION] };

    const html = renderContent();

    expect(html).toContain('This browser');
    expect(listQueryOptions).toHaveBeenCalledWith({ expectedUserId: 'user-1' }, { staleTime: 0 });
    expect(html).toContain('Chrome on macOS');
    expect(html).not.toContain('Chrome on macOS · Current session');
    expect(html).toContain('Kilo app on iOS');
    expect(html).toContain('App session');
    expect(html).toContain('Kilo CLI');
    expect(html).toContain('CLI session');
    expect(html).toContain('Active sessions');
    expect(html).toContain('3 active sessions · ordered by last activity');
    expect(html).toContain('Other browsers are not shown.');
    expect(html).toContain('aria-label="Sign out this browser"');
    expect(html).toContain('aria-label="Sign out Kilo app on iOS, last seen ');
    expect(html).toContain('aria-label="Sign out Kilo CLI, last seen ');
    expect(html.indexOf('This browser')).toBeLessThan(html.indexOf('Kilo app on iOS'));
  });

  it('distinguishes same-kind sessions whose times tie', () => {
    mockQueryResult = {
      ...LISTED,
      data: [APP_SESSION, { ...APP_SESSION, id: 'device-app-2' }],
    };

    const html = renderContent();

    // The rows and their controls carry an ordinal, so an exact tie is still distinguishable.
    expect(html).toContain('Kilo app on iOS (1)');
    expect(html).toContain('Kilo app on iOS (2)');
    const labels = Array.from(
      html.matchAll(/aria-label="([^"]*Sign out Kilo app on iOS[^"]*)"/g)
    ).map(match => match[1]);
    expect(labels).toHaveLength(2);
    expect(new Set(labels).size).toBe(2);
  });

  it('hides the legacy row the server marked as the current session', () => {
    mockQueryResult = { ...LISTED, data: [{ ...APP_SESSION, isCurrent: true }] };

    const html = renderContent();

    expect(html).not.toContain('Kilo app on iOS');
    expect(html).toContain('1 active session · ordered by last activity');
  });

  it('says no other active sessions when the legacy list is empty', () => {
    mockQueryResult = { ...LISTED, data: [] };

    const html = renderContent();

    expect(html).toContain('No other active sessions');
    expect(html).toContain('1 active session · ordered by last activity');
  });

  it('reserves the list space while loading and offers a retry after an error', () => {
    mockQueryResult = { ...LISTED, isPending: true };
    expect(renderContent()).toContain('data-slot="skeleton"');
    expect(renderContent()).not.toContain('No other active sessions');

    mockQueryResult = { ...LISTED, isError: true };
    const html = renderContent();
    expect(html).toContain('Could not load your tracked sessions.');
    expect(html).toContain('Try again');
    // The count is unknown, not one: the header must not claim an empty list.
    expect(html).not.toContain('1 active session');
  });

  it('signs out only this browser even when the session list could not authenticate', async () => {
    mockQueryResult = { ...LISTED, isError: true, error: { data: { code: 'UNAUTHORIZED' } } };
    const { container } = mountContent(DEFAULT_PROPS);

    const [currentSignOut] = signOutButtons(container);
    if (!currentSignOut) throw new Error('current session sign-out missing');
    await act(async () => currentSignOut.click());
    await flush();

    expect(mockSignOutBrowser).toHaveBeenCalledWith(
      expect.objectContaining({
        callbackUrl: '/users/sign_in',
        revokeAllBrowsers: false,
        expectedUserId: 'user-1',
      })
    );
  });

  it('hides cached devices and their count when the list reports an account change', () => {
    mockQueryResult = { ...LISTED, data: [APP_SESSION], isError: true, error: ACCOUNT_CHANGED };
    const html = renderContent();
    expect(html).toContain('Your sign-in changed. Refresh the page to manage your sessions.');
    expect(html).not.toContain('Kilo app on iOS');
    expect(html).not.toContain('2 active sessions');
  });

  it('hides cached devices while showing the retryable error for other load failures', () => {
    mockQueryResult = {
      ...LISTED,
      data: [APP_SESSION],
      isError: true,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
    };
    const html = renderContent();
    expect(html).toContain('Could not load your tracked sessions.');
    expect(html).toContain('Try again');
    expect(html).not.toContain('Kilo app on iOS');
    expect(html).not.toContain('2 active sessions');
    // The current browser stays controllable even when the tracked list failed to load.
    expect(html).toContain('Sign out this browser');
  });

  it('shows its own message and re-enables the button when the sign-out fails unexpectedly', async () => {
    // The shared hook rethrows only errors that are not its own unfinished outcome.
    mockSignOutBrowser.mockRejectedValueOnce(new Error('network'));
    mockQueryResult = { ...LISTED, data: [APP_SESSION] };
    const { container } = mountContent(DEFAULT_PROPS);

    const [firstSignOut] = signOutButtons(container);
    if (!firstSignOut) throw new Error('current session sign-out missing');
    await act(async () => firstSignOut.click());
    await flush();

    expect(mockToastError).toHaveBeenCalledWith('Could not sign out this browser. Try again.');
    const [secondSignOut] = signOutButtons(container);
    if (!secondSignOut) throw new Error('current session sign-out was removed');
    expect(secondSignOut.disabled).toBe(false);

    await act(async () => secondSignOut.click());
    await flush();

    expect(mockSignOutBrowser).toHaveBeenCalledTimes(2);
  });

  it('re-enables the browser sign-out after an unfinished attempt without its own error', async () => {
    // The real hook reports an unfinished sign-out itself and resolves false.
    mockSignOutBrowser.mockResolvedValueOnce(false);
    mockQueryResult = { ...LISTED, data: [APP_SESSION] };
    const { container } = mountContent(DEFAULT_PROPS);

    const [firstSignOut] = signOutButtons(container);
    if (!firstSignOut) throw new Error('current session sign-out missing');
    await act(async () => firstSignOut.click());
    await flush();

    expect(mockToastError).not.toHaveBeenCalled();
    const [secondSignOut] = signOutButtons(container);
    if (!secondSignOut) throw new Error('current session sign-out was removed');
    expect(secondSignOut.disabled).toBe(false);
  });

  it('keeps the confirmation open on its own row while the revocation is pending', async () => {
    const pending = deferred<unknown>();
    mockRevokeSession.mockReturnValueOnce(pending.promise);
    mockQueryResult = { ...LISTED, data: [APP_SESSION, CLI_SESSION] };
    const { container } = mountContent(DEFAULT_PROPS);

    const buttons = signOutButtons(container);
    if (!buttons[1]) throw new Error('tracked session sign-out missing');
    await act(async () => buttons[1].click());
    const dialog = container.querySelector('[role="alertdialog"]');
    const confirm = Array.from(dialog?.querySelectorAll('button') ?? []).find(
      candidate => candidate.textContent?.trim() === 'Sign out'
    );
    if (!confirm) throw new Error('confirmation missing');
    await act(async () => confirm.click());

    // The pending action announces its busy state and its progress instead of only losing focus.
    const pendingConfirm = Array.from(
      container.querySelector('[role="alertdialog"]')?.querySelectorAll('button') ?? []
    ).find(candidate => candidate.textContent?.includes('Signing out…'));
    expect(pendingConfirm?.getAttribute('aria-busy')).toBe('true');
    expect(pendingConfirm?.textContent).toContain('Signing out…');

    // Escape or an outside click asks to close while the request is in flight.
    await act(async () => mockAlertDialogOnOpenChange?.(false));
    const stillOpen = container.querySelector('[role="alertdialog"]');
    expect(stillOpen).not.toBeNull();
    expect(stillOpen?.textContent).toContain('Kilo app on iOS');

    await act(async () => pending.resolve({ success: true, revoked: true }));
    await flush();

    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: LIST_QUERY_KEY });
  });

  it('returns focus to the invoking sign-out button when the confirmation is dismissed', async () => {
    mockQueryResult = { ...LISTED, data: [APP_SESSION, CLI_SESSION] };
    const { container } = mountContent(DEFAULT_PROPS);

    const buttons = signOutButtons(container);
    if (!buttons[1]) throw new Error('tracked session sign-out missing');
    const opener = buttons[1];
    await act(async () => opener.click());

    const cancel = Array.from(
      container.querySelector('[role="alertdialog"]')?.querySelectorAll('button') ?? []
    ).find(candidate => candidate.textContent?.trim() === 'Cancel');
    if (!cancel) throw new Error('cancel missing');
    await act(async () => cancel.click());

    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);

    await act(async () => opener.click());
    await act(async () => mockAlertDialogOnOpenChange?.(false));

    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('keeps focus on the opener when a revocation is a no-op', async () => {
    mockRevokeSession.mockResolvedValueOnce({ success: true, revoked: false });
    mockQueryResult = { ...LISTED, data: [APP_SESSION] };
    const { container } = mountContent(DEFAULT_PROPS);

    const [, opener] = signOutButtons(container);
    if (!opener) throw new Error('tracked session sign-out missing');
    await act(async () => opener.click());
    const confirm = Array.from(
      container.querySelector('[role="alertdialog"]')?.querySelectorAll('button') ?? []
    ).find(candidate => candidate.textContent?.trim() === 'Sign out');
    if (!confirm) throw new Error('confirmation missing');

    await act(async () => confirm.click());
    await flush();

    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('moves focus to a stable page target when a confirmed revocation removes the row', async () => {
    const pending = deferred<unknown>();
    mockRevokeSession.mockReturnValueOnce(pending.promise);
    mockQueryResult = { ...LISTED, data: [APP_SESSION] };
    const { container } = mountContent(DEFAULT_PROPS);

    const [, opener] = signOutButtons(container);
    if (!opener) throw new Error('tracked session sign-out missing');
    await act(async () => opener.click());
    const confirm = Array.from(
      container.querySelector('[role="alertdialog"]')?.querySelectorAll('button') ?? []
    ).find(candidate => candidate.textContent?.trim() === 'Sign out');
    if (!confirm) throw new Error('confirmation missing');
    await act(async () => confirm.click());

    // Simulate the list refetch settling without the revoked row before the dialog closes.
    mockQueryResult = { ...LISTED, data: [] };
    await act(async () => pending.resolve({ success: true, revoked: true }));
    await flush();

    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(signOutButtons(container)).toHaveLength(1);
    expect(document.activeElement).toBe(container.firstElementChild);
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).not.toBe(opener);
  });

  it('revokes a tracked session after confirmation and refreshes the list', async () => {
    mockQueryResult = { ...LISTED, data: [APP_SESSION] };
    const { container } = mountContent(DEFAULT_PROPS);

    const buttons = signOutButtons(container);
    if (!buttons[1]) throw new Error('tracked session sign-out missing');
    await act(async () => buttons[1].click());

    const dialog = container.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain('Sign out this session?');
    const confirm = Array.from(dialog?.querySelectorAll('button') ?? []).find(
      candidate => candidate.textContent?.trim() === 'Sign out'
    );
    if (!confirm) throw new Error('confirmation missing');

    await act(async () => confirm.click());
    await flush();

    expect(mockRevokeSession).toHaveBeenCalledWith({
      sessionId: APP_SESSION.id,
      expectedUserId: 'user-1',
    });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: LIST_QUERY_KEY });
    expect(mockToastSuccess).toHaveBeenCalledWith('Session signed out.');
    expect(mockToastError).not.toHaveBeenCalled();
  });

  it.each([
    { changed: false, message: 'That session was not signed out. Check the session list.' },
    { changed: true, message: 'Your sign-in changed. Refresh the page to manage your sessions.' },
  ])(
    'only confirms a revocation that actually happened ($message)',
    async ({ changed, message }) => {
      if (changed) mockRevokeSession.mockRejectedValueOnce(ACCOUNT_CHANGED);
      else mockRevokeSession.mockResolvedValueOnce({ success: true, revoked: false });
      mockQueryResult = { ...LISTED, data: [APP_SESSION] };
      const { container } = mountContent(DEFAULT_PROPS);
      const [, deviceSignOut] = signOutButtons(container);
      if (!deviceSignOut) throw new Error('tracked session sign-out missing');
      await act(async () => deviceSignOut.click());
      const confirm = Array.from(
        container.querySelector('[role="alertdialog"]')?.querySelectorAll('button') ?? []
      ).find(candidate => candidate.textContent?.trim() === 'Sign out');
      if (!confirm) throw new Error('confirmation missing');

      await act(async () => confirm.click());
      await flush();

      expect(mockToastSuccess).not.toHaveBeenCalled();
      expect(mockToastError).toHaveBeenCalledWith(message);
      expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: LIST_QUERY_KEY });
      expect(container.querySelector('[role="alertdialog"]')).toBeNull();
      if (changed) expect(signOutButtons(container)).toHaveLength(1);
    }
  );

  it('stacks session rows responsively without a fixed table width or horizontal clipping', () => {
    mockQueryResult = { ...LISTED, data: [APP_SESSION] };
    const { container } = mountContent(DEFAULT_PROPS);
    const table = container.querySelector('table');
    expect(table?.className).not.toContain('min-w-[36rem]');
    expect(table?.className).toContain('md:table');
    expect(container.querySelector('thead')?.className).toContain('hidden');
    expect(container.querySelector('thead')?.className).toContain('md:table-header-group');

    const rows = Array.from(container.querySelectorAll('tbody tr'));
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.className).toContain('grid');
      expect(row.className).toContain('md:table-row');
    }

    const deviceRow = rows[1];
    expect(deviceRow).toBeDefined();
    expect(deviceRow?.textContent).toContain('Signed in');
    expect(deviceRow?.textContent).toContain('Last seen');
    const cells = Array.from(deviceRow?.querySelectorAll('td') ?? []);
    expect(cells).toHaveLength(4);
    for (const cell of cells) {
      expect(cell.className).toContain('md:table-cell');
    }
    expect(cells[0]?.querySelector('.break-words')).not.toBeNull();
  });

  it('shows one Current session badge, tabular monospace timestamps, and touch targets', () => {
    mockQueryResult = { ...LISTED, data: [APP_SESSION] };
    const html = renderContent();
    expect((html.match(/Current session/g) ?? []).length).toBe(1);
    expect(html).toContain('font-mono tabular-nums');

    const { container } = mountContent(DEFAULT_PROPS);
    const timestamp = container.querySelector('tbody tr:nth-child(2) td:nth-child(2) .font-mono');
    expect(timestamp?.className).toContain('tabular-nums');
    const buttons = signOutButtons(container);
    expect(buttons.length).toBeGreaterThanOrEqual(2);
    for (const button of buttons) {
      expect(button.className).toContain('pointer-coarse:min-h-11');
      expect(button.className).toContain('w-full');
      expect(button.className).toContain('md:w-auto');
    }
  });

  it('renders empty, error, and account-changed notices outside the table body', () => {
    mockQueryResult = { ...LISTED, data: [] };
    const emptyHtml = renderContent();
    const emptyIndex = emptyHtml.indexOf('No other active sessions');
    expect(emptyIndex).toBeGreaterThan(emptyHtml.indexOf('</tbody>'));
    expect(emptyHtml).toContain('role="status"');

    mockQueryResult = { ...LISTED, isError: true };
    const errorHtml = renderContent();
    const errorIndex = errorHtml.indexOf('Could not load your tracked sessions.');
    expect(errorIndex).toBeGreaterThan(errorHtml.indexOf('</tbody>'));
    expect(errorHtml).toContain('role="alert"');
    expect(errorHtml).toContain('Try again');

    mockQueryResult = { ...LISTED, data: [APP_SESSION], isError: true, error: ACCOUNT_CHANGED };
    const changedHtml = renderContent();
    const changedIndex = changedHtml.indexOf(
      'Your sign-in changed. Refresh the page to manage your sessions.'
    );
    expect(changedIndex).toBeGreaterThan(changedHtml.indexOf('</tbody>'));
  });

  it('reports a failed revocation and keeps the session listed', async () => {
    mockRevokeSession.mockRejectedValueOnce(new Error('unavailable'));
    mockQueryResult = { ...LISTED, data: [APP_SESSION] };
    const { container } = mountContent(DEFAULT_PROPS);

    const buttons = signOutButtons(container);
    if (!buttons[1]) throw new Error('tracked session sign-out missing');
    await act(async () => buttons[1].click());
    const confirm = Array.from(
      container.querySelector('[role="alertdialog"]')?.querySelectorAll('button') ?? []
    ).find(candidate => candidate.textContent?.trim() === 'Sign out');
    if (!confirm) throw new Error('confirmation missing');

    await act(async () => confirm.click());
    await flush();

    expect(mockToastError).toHaveBeenCalledWith('Could not sign out that session. Try again.');
    expect(mockInvalidateQueries).not.toHaveBeenCalled();
    // The dialog stays open for a retry, and the row itself stays in the table.
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
    const listedLabels = signOutButtons(container).map(button => button.getAttribute('aria-label'));
    expect(
      listedLabels.some(label => label?.startsWith('Sign out Kilo app on iOS, last seen '))
    ).toBe(true);
  });
});
