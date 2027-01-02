import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { SANDBOX_V1_SCOPES } from '@kilocode/uts-contracts';
import type * as CardModule from './AccountCredentialsCard';
import type * as ReactQuery from '@tanstack/react-query';
import { installLinkedom, loadLinkedom } from '@/tests/setup/installLinkedom';

// @swc/jest compiles the card's JSX for the classic runtime, which reads React from scope.
(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockQueryClient = { removeQueries: jest.fn() };
const mockRefetch = jest.fn<() => Promise<unknown>>(async () => ({}));
const mockFetch = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockQueryResult: {
  data: { status: 'ready'; keys: unknown[] } | undefined;
  isError: boolean;
  error: Error | null;
  refetch: () => Promise<unknown>;
} = {
  data: undefined,
  isError: false,
  error: null,
  refetch: mockRefetch,
};

let mockRealQuery = false;
type CapturedQueryOptions = {
  refetchOnWindowFocus?: boolean | 'always';
  staleTime?: number | ((query: { state: { data?: unknown } }) => number);
};
let capturedQueryOptions: CapturedQueryOptions | undefined;

jest.mock('@tanstack/react-query', () => {
  const actual = jest.requireActual<typeof ReactQuery>('@tanstack/react-query');
  return {
    ...actual,
    useQuery: (options: CapturedQueryOptions) => {
      capturedQueryOptions = options;
      return mockRealQuery
        ? actual.useQuery(options as Parameters<typeof actual.useQuery>[0])
        : mockQueryResult;
    },
    useQueryClient: () => (mockRealQuery ? actual.useQueryClient() : mockQueryClient),
  };
});

jest.mock('@/components/ui/select', () => {
  function SelectContent({ children }: { children?: React.ReactNode }) {
    return children;
  }
  function SelectTrigger({ children }: { children?: React.ReactNode }) {
    return children;
  }
  function Select({
    value,
    onValueChange,
    children,
  }: {
    value: string;
    onValueChange: (value: string) => void;
    children: React.ReactNode;
  }) {
    const parts = React.Children.toArray(children) as React.ReactElement<{
      children?: React.ReactNode;
      'aria-labelledby'?: string;
    }>[];
    const trigger = parts.find(part => part.type === SelectTrigger);
    const content = parts.find(part => part.type === SelectContent);
    return React.createElement(
      'select',
      {
        value,
        'aria-labelledby': trigger?.props['aria-labelledby'],
        onChange: (event: React.ChangeEvent<HTMLSelectElement>) =>
          onValueChange(event.target.value),
      },
      React.createElement(
        'option',
        { value: '', disabled: true },
        'Select an account or organization'
      ),
      content?.props.children
    );
  }
  function SelectItem({ value, children }: { value: string; children: React.ReactNode }) {
    return React.createElement('option', { value }, children);
  }
  return { Select, SelectContent, SelectTrigger, SelectItem, SelectValue: () => null };
});

let mockAlertDialogClosePrevented = false;
const mockAlertDialogCloseEvent = {
  preventDefault: () => {
    mockAlertDialogClosePrevented = true;
  },
};
let mockAlertDialogOnOpenChange: ((open: boolean) => void) | undefined;

jest.mock('@/components/ui/alert-dialog', () => {
  const Context = React.createContext<{
    open: boolean;
    onOpenChange?: (open: boolean) => void;
  }>({ open: false });

  function AlertDialog({
    open,
    onOpenChange,
    children,
  }: {
    open: boolean;
    onOpenChange?: (open: boolean) => void;
    children?: React.ReactNode;
  }) {
    mockAlertDialogOnOpenChange = onOpenChange;
    return React.createElement(Context.Provider, { value: { open, onOpenChange } }, children);
  }

  function AlertDialogContent({
    children,
    onOpenAutoFocus,
    onCloseAutoFocus,
  }: {
    children?: React.ReactNode;
    onOpenAutoFocus?: () => void;
    onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
  }) {
    const { open } = React.useContext(Context);
    const contentRef = React.useRef<HTMLDivElement>(null);
    const callbacks = React.useRef({ onOpenAutoFocus, onCloseAutoFocus });
    callbacks.current = { onOpenAutoFocus, onCloseAutoFocus };
    React.useEffect(() => {
      if (!open) return undefined;
      callbacks.current.onOpenAutoFocus?.();
      contentRef.current?.focus();
      return () => {
        callbacks.current.onCloseAutoFocus?.(mockAlertDialogCloseEvent);
      };
    }, [open]);
    return open
      ? React.createElement('div', { ref: contentRef, role: 'dialog', tabIndex: -1 }, children)
      : null;
  }

  const block = (tag: string) =>
    function Block({ children, ...props }: Record<string, unknown> & { children?: unknown }) {
      return React.createElement(tag, props, children as React.ReactNode);
    };

  function DialogButton({
    children,
    onClick,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { children?: React.ReactNode }) {
    const { onOpenChange } = React.useContext(Context);
    return React.createElement(
      'button',
      {
        ...props,
        onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
          onClick?.(event);
          onOpenChange?.(false);
        },
      },
      children
    );
  }

  return {
    AlertDialog,
    AlertDialogContent,
    AlertDialogHeader: block('div'),
    AlertDialogFooter: block('div'),
    AlertDialogTitle: block('h2'),
    AlertDialogDescription: block('p'),
    AlertDialogCancel: DialogButton,
    AlertDialogAction: DialogButton,
  };
});

let AccountCredentialsCard: typeof CardModule.AccountCredentialsCard;
let credentialSignInPath: typeof CardModule.credentialSignInPath;

beforeAll(async () => {
  // @swc/jest does not hoist jest.mock above static imports, so the card loads only after the
  // query and dialog doubles above are installed.
  ({ AccountCredentialsCard, credentialSignInPath } = await import('./AccountCredentialsCard'));
});

beforeEach(() => {
  mockQueryResult.data = { status: 'ready', keys: [] };
  mockQueryResult.isError = false;
  mockQueryResult.error = null;
  mockFetch.mockReset();
  capturedQueryOptions = undefined;
  mockAlertDialogClosePrevented = false;
  mockAlertDialogOnOpenChange = undefined;
  (globalThis as { fetch: unknown }).fetch = mockFetch;
});

afterEach(() => {
  mockRealQuery = false;
  jest.clearAllMocks();
});

const BASE = {
  sessionRef: 'session-reference',
  canSignIn: true,
};

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

const ROW = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'MacBook CLI',
  org: null,
  scope: 'kilo-gateway:inference',
  last_four: '9a4c',
  expires_at: inDays(200),
  last_used_at: hoursAgo(2),
};

/** Parses a rendered fragment so assertions can read attributes and per-row text. */
function documentOf(markup: string): Document {
  return loadLinkedom().parseHTML(markup).document;
}

function mountCard(props: Record<string, unknown> = {}): {
  container: HTMLElement;
  root: Root;
  cleanup: () => void;
} {
  const dom = installLinkedom();
  let root!: Root;
  act(() => {
    root = createRoot(dom.container);
    root.render(createElement(AccountCredentialsCard, { ...BASE, ...props }));
  });
  return {
    container: dom.container,
    root,
    cleanup: () => {
      act(() => root.unmount());
      dom.cleanup();
    },
  };
}

function button(container: ParentNode, text: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll('button')).find(
    candidate => candidate.textContent?.trim() === text
  );
  if (!found) throw new Error(`button not found: ${text}`);
  return found as HTMLButtonElement;
}

type ReactHandlers = {
  onChange?: (event: { target: { value: string } }) => void;
  onSubmit?: (event: { preventDefault: () => void }) => void;
};

/** The props React attached, for events linkedom cannot raise itself. */
function reactProps(element: Element): ReactHandlers {
  const key = Object.keys(element).find(name => name.startsWith('__reactProps$'));
  if (!key) throw new Error('not a React element');
  const props = (element as unknown as Record<string, unknown>)[key];
  if (typeof props !== 'object' || props === null) throw new Error('not a React element');
  // React's private props bag; the two handlers are the only reads.
  return props as ReactHandlers;
}

async function flush() {
  await act(async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 0);
    await promise;
  });
}

describe('AccountCredentialsCard guidance and anchor', () => {
  it('anchors the personal card and recommends Personal Access Tokens with individual revocation', () => {
    mockQueryResult.data = { status: 'ready', keys: [ROW] };
    const document = documentOf(renderToStaticMarkup(createElement(AccountCredentialsCard, BASE)));
    const card = document.querySelector('#personal-access-tokens');

    expect(card).not.toBeNull();
    expect(card?.textContent).toContain('Personal access tokens');
    expect(card?.textContent).toContain('recommended API keys');
    expect(card?.textContent).toContain('own expiration');
    expect(card?.textContent).toContain('revoked individually without signing out');
    expect(card?.textContent).not.toContain('Use bot keys for inference');
  });

  it('omits the personal anchor on organization bot-key cards', () => {
    mockQueryResult.data = { status: 'ready', keys: [] };
    const markup = renderToStaticMarkup(
      createElement(AccountCredentialsCard, {
        ...BASE,
        orgId: '33333333-3333-4333-8333-333333333333',
      })
    );
    const document = documentOf(markup);

    expect(document.querySelector('#personal-access-tokens')).toBeNull();
    expect(markup).toContain('Organization bot keys');
    expect(markup).toContain('Use bot keys for inference billed to this organization.');
  });

  it('preserves loading, sign-in and retryable failure states', () => {
    mockQueryResult.data = undefined;
    mockQueryResult.isError = false;
    mockQueryResult.error = null;
    const loading = renderToStaticMarkup(createElement(AccountCredentialsCard, BASE));
    expect(loading).toContain('Loading keys…');
    expect(loading).toContain('id="personal-access-tokens"');

    const signIn = renderToStaticMarkup(
      createElement(AccountCredentialsCard, { ...BASE, sessionRef: null })
    );
    expect(signIn).toContain('Sign in with Kilo to manage these keys.');
    expect(signIn).toContain('Sign in with Kilo');

    mockQueryResult.isError = true;
    mockQueryResult.error = new Error('Couldn’t load keys. Try again.');
    const failed = renderToStaticMarkup(createElement(AccountCredentialsCard, BASE));
    expect(failed).toContain('Couldn’t load keys. Try again.');
    expect(failed).toContain('Refresh list');
  });
});

describe('AccountCredentialsCard server-rendered list', () => {
  function mountWithQueryClient(props: Record<string, unknown>) {
    mockRealQuery = true;
    const { QueryClient, QueryClientProvider } =
      jest.requireActual<typeof ReactQuery>('@tanstack/react-query');
    const client = new QueryClient();
    const dom = installLinkedom();
    let root!: Root;
    act(() => {
      root = createRoot(dom.container);
      root.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(AccountCredentialsCard, { ...BASE, ...props })
        )
      );
    });
    return {
      container: dom.container,
      cleanup: () => {
        act(() => root.unmount());
        client.clear();
        dom.cleanup();
      },
    };
  }

  it('renders seeded keys without fetching the list on mount', async () => {
    const mounted = mountWithQueryClient({ initialKeys: [ROW] });
    try {
      await flush();
      expect(mounted.container.textContent).toContain('MacBook CLI');
      expect(mockFetch).not.toHaveBeenCalled();
    } finally {
      mounted.cleanup();
    }
  });

  it('shows the create form for a seeded empty list without fetching', async () => {
    const mounted = mountWithQueryClient({ initialKeys: [] });
    try {
      await flush();
      expect(mounted.container.querySelector('form')).not.toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
    } finally {
      mounted.cleanup();
    }
  });

  it('fetches the list on mount without seeded keys', async () => {
    mockFetch.mockResolvedValue(Response.json({ keys: [ROW] }));
    const mounted = mountWithQueryClient({ initialKeys: undefined });
    try {
      await flush();
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch.mock.calls[0]?.[0]).toBe('/api/account/pats');
    } finally {
      mounted.cleanup();
    }
  });

  it('refetches on mount when seeded keys are older than the freshness window', async () => {
    mockFetch.mockResolvedValue(Response.json({ keys: [ROW] }));
    const mounted = mountWithQueryClient({
      initialKeys: [ROW],
      initialKeysFetchedAt: Date.now() - 60_000,
    });
    try {
      await flush();
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch.mock.calls[0]?.[0]).toBe('/api/account/pats');
    } finally {
      mounted.cleanup();
    }
  });

  it('disables window-focus refetching and bounds freshness for ready lists only', () => {
    renderToStaticMarkup(createElement(AccountCredentialsCard, BASE));
    expect(capturedQueryOptions?.refetchOnWindowFocus).toBe(false);
    const staleTime = capturedQueryOptions?.staleTime;
    expect(typeof staleTime).toBe('function');
    if (typeof staleTime !== 'function') throw new Error('expected a staleTime function');
    const staleFor = (data: unknown) => staleTime({ state: { data } });
    expect(staleFor({ status: 'ready', keys: [ROW] })).toBe(15_000);
    expect(staleFor({ status: 'stale' })).toBe(0);
    expect(staleFor(undefined)).toBe(0);

    mockQueryResult.data = undefined;
    renderToStaticMarkup(createElement(AccountCredentialsCard, BASE));
    const loadingStaleTime = capturedQueryOptions?.staleTime;
    if (typeof loadingStaleTime !== 'function') throw new Error('expected a staleTime function');
    expect(loadingStaleTime({ state: { data: undefined } })).toBe(0);
  });

  it('does not refetch an unseeded card on window focus after the freshness window', async () => {
    mockFetch.mockResolvedValue(Response.json({ keys: [ROW] }));
    const mounted = mountWithQueryClient({});
    try {
      await flush();
      await flush();
      expect(mockFetch).toHaveBeenCalledTimes(1);

      jest.useFakeTimers({
        now: Date.now() + 60_000,
        doNotFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'nextTick'],
      });
      const { focusManager } = jest.requireActual<typeof ReactQuery>('@tanstack/react-query');
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await flush();
      expect(mockFetch).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
      mounted.cleanup();
    }
  });

  it('does not refetch a stale seeded card on window focus after fetching', async () => {
    mockFetch.mockResolvedValue(Response.json({ keys: [ROW] }));
    const mounted = mountWithQueryClient({
      initialKeys: [ROW],
      initialKeysFetchedAt: Date.now() - 60_000,
    });
    try {
      await flush();
      await flush();
      expect(mockFetch).toHaveBeenCalledTimes(1);

      jest.useFakeTimers({
        now: Date.now() + 60_000,
        doNotFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'nextTick'],
      });
      const { focusManager } = jest.requireActual<typeof ReactQuery>('@tanstack/react-query');
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await flush();
      expect(mockFetch).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
      mounted.cleanup();
    }
  });

  it('refetches immediately from the Refresh list button despite bounded freshness', async () => {
    mockFetch
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockImplementation(async () => Response.json({ keys: [ROW] }));
    const mounted = mountWithQueryClient({});
    try {
      await flush();
      await flush();
      expect(mockFetch).toHaveBeenCalledTimes(1);
      act(() => button(mounted.container, 'Refresh list').click());
      await flush();
      await flush();
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mounted.container.textContent).toContain('MacBook CLI');
    } finally {
      mounted.cleanup();
    }
  });

  it('refetches on remount after a mutation invalidates the same seeded prop reference', async () => {
    const seeded = [ROW];
    const updatedRow = {
      ...ROW,
      id: '22222222-2222-4222-8222-222222222222',
      name: 'CI',
    };
    mockFetch
      .mockResolvedValueOnce(Response.json({ token: 'kilo_pat_secret' }))
      .mockImplementation(async () => Response.json({ keys: [ROW, updatedRow] }));
    const first = mountWithQueryClient({
      initialKeys: seeded,
      initialKeysFetchedAt: Date.now(),
    });
    try {
      await flush();
      expect(mockFetch).not.toHaveBeenCalled();

      act(() => button(first.container, 'New token').click());
      const nameInput = first.container.querySelector<HTMLInputElement>('input[name="name"]');
      act(() => reactProps(nameInput!).onChange?.({ target: { value: 'CI' } }));
      const form = first.container.querySelector('form');
      act(() => reactProps(form!).onSubmit?.({ preventDefault() {} }));
      await flush();
    } finally {
      first.cleanup();
    }

    mockFetch.mockClear();
    const remounted = mountWithQueryClient({
      initialKeys: seeded,
      initialKeysFetchedAt: Date.now(),
    });
    try {
      await flush();
      await flush();
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch.mock.calls[0]?.[0]).toBe('/api/account/pats');
      expect(remounted.container.textContent).toContain('CI');
    } finally {
      remounted.cleanup();
    }
  });

  it('invalidates the seed and refetches after an ambiguous mutation failure', async () => {
    const seeded = [ROW];
    const updatedRow = {
      ...ROW,
      id: '33333333-3333-4333-8333-333333333333',
      name: 'Recovered',
    };
    mockFetch
      .mockRejectedValueOnce(new Error('network reset'))
      .mockImplementation(async () => Response.json({ keys: [ROW, updatedRow] }));
    const first = mountWithQueryClient({
      initialKeys: seeded,
      initialKeysFetchedAt: Date.now(),
    });
    try {
      await flush();
      act(() => button(first.container, 'New token').click());
      const nameInput = first.container.querySelector<HTMLInputElement>('input[name="name"]');
      act(() => reactProps(nameInput!).onChange?.({ target: { value: 'Recovered' } }));
      const form = first.container.querySelector('form');
      act(() => reactProps(form!).onSubmit?.({ preventDefault() {} }));
      await flush();
      expect(first.container.textContent).toContain('Recovered');
    } finally {
      first.cleanup();
    }

    mockFetch.mockClear();
    const remounted = mountWithQueryClient({
      initialKeys: seeded,
      initialKeysFetchedAt: Date.now(),
    });
    try {
      await flush();
      await flush();
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(remounted.container.textContent).toContain('Recovered');
    } finally {
      remounted.cleanup();
    }
  });
});

describe('credentialSignInPath', () => {
  test('a fresh setup starts a plain UTS sign-in, and only a reauth names the session', () => {
    expect(credentialSignInPath(false, null, '/profile')).toBe(
      '/api/auth/uts/start?callbackPath=%2Fprofile'
    );
    expect(credentialSignInPath(false, 'session-reference', '/profile')).toBe(
      '/api/auth/uts/start?callbackPath=%2Fprofile'
    );
    expect(credentialSignInPath(true, 'session-reference', '/profile')).toBe(
      '/api/auth/uts/start?callbackPath=%2Fprofile&reauth=session-reference'
    );
    expect(credentialSignInPath(true, null, '/profile')).toBe(
      '/api/auth/uts/start?callbackPath=%2Fprofile'
    );
  });
});

describe('AccountCredentialsCard last used', () => {
  it('shows a personal token’s last use with an exact UTC timestamp, and Never used otherwise', () => {
    mockQueryResult.data = {
      status: 'ready',
      keys: [
        ROW,
        {
          ...ROW,
          id: '22222222-2222-4222-8222-222222222222',
          name: 'Staging Script',
          last_four: '7e21',
          last_used_at: null,
        },
      ],
    };

    const markup = renderToStaticMarkup(createElement(AccountCredentialsCard, BASE));

    expect(markup).toContain('MacBook CLI');
    expect(markup).toContain('kilo_pat_…9a4c');
    expect(markup).toContain('Inference');
    expect(markup).toContain('Last used');
    expect(markup).toContain('Never used');
    const time = documentOf(markup).querySelector('time');
    expect(time?.getAttribute('title')).toBe(ROW.last_used_at);
    expect(time?.outerHTML).toContain(ROW.last_used_at);
    expect(time?.outerHTML.toLowerCase()).toContain('datetime=');
    expect(markup).not.toContain('kilo_bot_');
  });

  it('shows an organization bot key’s last use, masked chip and Keep key control', () => {
    mockQueryResult.data = {
      status: 'ready',
      keys: [
        {
          ...ROW,
          name: 'Deploy bot',
          org: '33333333-3333-4333-8333-333333333333',
          last_four: 'wxyz',
          last_used_at: hoursAgo(5),
          stops_at: inDays(3),
        },
      ],
    };

    const markup = renderToStaticMarkup(
      createElement(AccountCredentialsCard, {
        ...BASE,
        orgId: '33333333-3333-4333-8333-333333333333',
      })
    );

    expect(markup).toContain('kilo_bot_…wxyz');
    expect(markup).toContain('Last used');
    expect(markup).toContain('Keep key');
    expect(markup).toContain('unless kept');
    expect(markup).not.toContain('kilo_pat_');
  });

  it('distinguishes expired, expiring today and expiring within 14 days', () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 5, 12, 0, 0));
    try {
      mockQueryResult.data = {
        status: 'ready',
        keys: [
          { ...ROW, id: 'expired', name: 'Old key', expires_at: '2026-12-05T11:00:00.000Z' },
          { ...ROW, id: 'today', name: 'Today', expires_at: '2026-12-05T18:00:00.000Z' },
          { ...ROW, id: 'soon', name: 'Soon', expires_at: '2026-12-12T12:00:00.000Z' },
          { ...ROW, id: 'later', name: 'Later', expires_at: '2027-01-20T12:00:00.000Z' },
        ],
      };

      const document = documentOf(
        renderToStaticMarkup(createElement(AccountCredentialsCard, BASE))
      );
      const row = (name: string) => {
        const found = Array.from(document.querySelectorAll('li')).find(item =>
          item.textContent?.includes(name)
        );
        if (!found) throw new Error(`row not found: ${name}`);
        return found.textContent ?? '';
      };

      expect(row('Old key')).toContain('Expired');
      expect(row('Old key')).not.toContain('Expires today');
      expect(row('Today')).toContain('Expires today');
      expect(row('Today')).not.toContain('Expired');
      expect(row('Soon')).toContain('Expires in 7 days');
      expect(row('Later')).not.toContain('Expired');
      expect(row('Later')).not.toContain('Expires today');
      expect(row('Later')).not.toContain('Expires in');
    } finally {
      clock.mockRestore();
    }
  });

  it('offers the header create control for an existing token list', () => {
    mockQueryResult.data = { status: 'ready', keys: [ROW] };
    const markup = renderToStaticMarkup(createElement(AccountCredentialsCard, BASE));
    expect(markup).toContain('New token');
  });
});

describe('AccountCredentialsCard create panel', () => {
  const orgs = [
    { id: '33333333-3333-4333-8333-333333333333', name: 'First organization' },
    { id: '44444444-4444-4444-8444-444444444444', name: 'Second organization' },
  ];

  function select(container: HTMLElement, label: string, value: string) {
    const field = Array.from(container.querySelectorAll('select')).find(element => {
      const id = element.getAttribute('aria-labelledby');
      return id && container.ownerDocument.getElementById(id)?.textContent === label;
    });
    if (!field) throw new Error(`select not found: ${label}`);
    act(() => reactProps(field).onChange?.({ target: { value } }));
  }

  function toggleScope(container: HTMLElement, labelText: string) {
    const checkbox = Array.from(
      container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
    ).find(input => input.closest('label')?.textContent?.includes(labelText));
    if (!checkbox) throw new Error(`checkbox not found: ${labelText}`);
    act(() => reactProps(checkbox).onChange?.({ target: { value: checkbox.value } }));
  }

  async function submit(container: HTMLElement, value = 'CI') {
    const name = container.querySelector<HTMLInputElement>('input[name="name"]');
    act(() => reactProps(name!).onChange?.({ target: { value } }));
    const form = container.querySelector('form');
    act(() => reactProps(form!).onSubmit?.({ preventDefault() {} }));
    await flush();
  }

  it('refuses a name with control characters before any request', async () => {
    const mounted = mountCard();
    try {
      await submit(mounted.container, `CI${String.fromCharCode(7)}runner`);
      expect(mockFetch).not.toHaveBeenCalled();
      expect(mounted.container.textContent).toContain(
        'Remove control characters from the token name.'
      );
    } finally {
      mounted.cleanup();
    }
  });

  it('creates a multi-scope org PAT when multiple checkboxes and an org context are selected', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ token: 'kilo_pat_secret' }) });
    const mounted = mountCard({ sandboxAccess: { personal: false, organizations: orgs } });
    try {
      select(mounted.container, 'Context (personal or organization)', orgs[1].id);
      toggleScope(mounted.container, 'Sandboxes: full workflow');
      expect(button(mounted.container, 'Create token').disabled).toBe(false);
      await submit(mounted.container);
      const request = mockFetch.mock.calls[0][1] as { body: string };
      expect(JSON.parse(request.body)).toEqual({
        name: 'CI',
        expires_in_days: 90,
        scopes: ['kilo-gateway:inference', SANDBOX_V1_SCOPES.use],
        org: orgs[1].id,
      });
    } finally {
      mounted.cleanup();
    }
  });

  it('requires an org-only sandbox user to pick an eligible organization when sandbox scope is checked', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ token: 'kilo_pat_secret' }) });
    const mounted = mountCard({ sandboxAccess: { personal: false, organizations: orgs } });
    try {
      // Uncheck default inference, check sandbox use while personal is selected.
      toggleScope(mounted.container, 'Inference');
      toggleScope(mounted.container, 'Sandboxes: full workflow');
      expect(mounted.container.textContent).toContain('First organization');
      expect(mounted.container.textContent).toContain('Second organization');
      expect(button(mounted.container, 'Create token').disabled).toBe(true);
      select(mounted.container, 'Context (personal or organization)', orgs[1].id);
      expect(button(mounted.container, 'Create token').disabled).toBe(false);
      await submit(mounted.container);
      const request = mockFetch.mock.calls[0][1] as { body: string };
      expect(JSON.parse(request.body)).toEqual({
        name: 'CI',
        expires_in_days: 90,
        scope: SANDBOX_V1_SCOPES.use,
        org: orgs[1].id,
      });
    } finally {
      mounted.cleanup();
    }
  });

  it('shows organization binding and multiple scope badges on listed tokens', async () => {
    mockQueryResult.data = {
      status: 'ready',
      keys: [
        {
          ...ROW,
          org: orgs[0].id,
          scopes: ['kilo-gateway:inference', SANDBOX_V1_SCOPES.read],
        },
      ],
    };
    const mounted = mountCard({ sandboxAccess: { personal: false, organizations: [orgs[0]] } });
    try {
      expect(mounted.container.textContent).toContain('Organization: First organization');
      expect(mounted.container.textContent).toContain('Inference');
      expect(mounted.container.textContent).toContain('Sandboxes: read-only');
    } finally {
      mounted.cleanup();
    }
  });

  it('keeps personal sandbox and inference requests unbound and allows org-bound inference PATs', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ token: 'kilo_pat_secret' }) });
    const mounted = mountCard({ sandboxAccess: { personal: true, organizations: orgs } });
    try {
      toggleScope(mounted.container, 'Inference');
      toggleScope(mounted.container, 'Sandboxes: read-only');
      expect(mounted.container.textContent).toContain('Personal account');
      await submit(mounted.container);
      let request = mockFetch.mock.calls[0][1] as { body: string };
      expect(JSON.parse(request.body)).toEqual({
        name: 'CI',
        expires_in_days: 90,
        scope: SANDBOX_V1_SCOPES.read,
      });
      act(() => button(mounted.container, 'Done').click());
      act(() => button(mounted.container, 'New token').click());
      select(mounted.container, 'Context (personal or organization)', orgs[1].id);
      await submit(mounted.container);
      request = mockFetch.mock.calls[1][1] as { body: string };
      expect(JSON.parse(request.body)).toEqual({
        name: 'CI',
        expires_in_days: 90,
        scope: 'kilo-gateway:inference',
        org: orgs[1].id,
      });
    } finally {
      mounted.cleanup();
    }
  });

  it('prompts the user to sign in with SSO when UTS returns org_sso_required', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({ error: 'org_sso_required' }),
    });
    const assign = jest.fn();
    const originalLocation = globalThis.location;
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: { pathname: '/profile', assign, reload: jest.fn() },
    });
    const mounted = mountCard({ sandboxAccess: { personal: false, organizations: orgs } });
    try {
      select(mounted.container, 'Context (personal or organization)', orgs[0].id);
      await submit(mounted.container);
      expect(mounted.container.textContent).toContain(
        'Sign in with SSO for First organization to manage keys for this organization.'
      );
      act(() => button(mounted.container, 'Sign in with SSO').click());
      expect(assign).toHaveBeenCalledWith(
        '/api/auth/uts/start?callbackPath=%2Fprofile&sso=true&reauth=session-reference'
      );
      // Removing the refused organization via prop refresh hides the stale SSO prompt immediately.
      act(() =>
        mounted.root.render(
          createElement(AccountCredentialsCard, {
            ...BASE,
            sandboxAccess: { personal: false, organizations: [orgs[1]] },
          })
        )
      );
      expect(mounted.container.textContent).not.toContain(
        'Sign in with SSO for First organization'
      );
      // Restoring the organization list and changing context also clears the refusal state.
      act(() =>
        mounted.root.render(
          createElement(AccountCredentialsCard, {
            ...BASE,
            sandboxAccess: { personal: false, organizations: orgs },
          })
        )
      );
      select(mounted.container, 'Context (personal or organization)', orgs[1].id);
      expect(mounted.container.textContent).not.toContain(
        'Sign in with SSO for First organization'
      );
    } finally {
      Object.defineProperty(globalThis, 'location', {
        configurable: true,
        value: originalLocation,
      });
      mounted.cleanup();
    }
  });

  it('shows SSO recovery on an organization bot-key card when UTS returns org_sso_required', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({ error: 'org_sso_required' }),
    });
    const mounted = mountCard({ orgId: orgs[0].id });
    try {
      await submit(mounted.container);
      expect(mounted.container.textContent).toContain('Sign in with SSO');
    } finally {
      mounted.cleanup();
    }
  });

  it('requires a new organization when the selected membership is removed', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ token: 'kilo_pat_secret' }) });
    const mounted = mountCard({ sandboxAccess: { personal: false, organizations: orgs } });
    try {
      toggleScope(mounted.container, 'Inference');
      toggleScope(mounted.container, 'Sandboxes: full workflow');
      select(mounted.container, 'Context (personal or organization)', orgs[0].id);
      act(() =>
        mounted.root.render(
          createElement(AccountCredentialsCard, {
            ...BASE,
            sandboxAccess: { personal: false, organizations: [orgs[1]] },
          })
        )
      );
      expect(mounted.container.textContent).toContain(
        'Your selected organization is no longer available.'
      );
      expect(button(mounted.container, 'Create token').disabled).toBe(true);
      await submit(mounted.container);
      expect(mockFetch).not.toHaveBeenCalled();
      select(mounted.container, 'Context (personal or organization)', orgs[1].id);
      expect(button(mounted.container, 'Create token').disabled).toBe(false);
      await submit(mounted.container);
      const request = mockFetch.mock.calls[0][1] as { body: string };
      expect(JSON.parse(request.body)).toMatchObject({
        scope: SANDBOX_V1_SCOPES.use,
        org: orgs[1].id,
      });
    } finally {
      mounted.cleanup();
    }
  });

  it('requires an organization when personal sandbox access is removed', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ token: 'kilo_pat_secret' }) });
    const mounted = mountCard({ sandboxAccess: { personal: true, organizations: [orgs[0]] } });
    try {
      toggleScope(mounted.container, 'Inference');
      toggleScope(mounted.container, 'Sandboxes: read-only');
      act(() =>
        mounted.root.render(
          createElement(AccountCredentialsCard, {
            ...BASE,
            sandboxAccess: { personal: false, organizations: [orgs[0]] },
          })
        )
      );
      expect(button(mounted.container, 'Create token').disabled).toBe(true);
      await submit(mounted.container);
      expect(mockFetch).not.toHaveBeenCalled();
      select(mounted.container, 'Context (personal or organization)', orgs[0].id);
      await submit(mounted.container);
      const request = mockFetch.mock.calls[0][1] as { body: string };
      expect(JSON.parse(request.body)).toMatchObject({
        scope: SANDBOX_V1_SCOPES.read,
        org: orgs[0].id,
      });
    } finally {
      mounted.cleanup();
    }
  });

  it('requires personal account selection when the last organization is removed', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ token: 'kilo_pat_secret' }) });
    const mounted = mountCard({ sandboxAccess: { personal: true, organizations: [orgs[0]] } });
    try {
      toggleScope(mounted.container, 'Inference');
      toggleScope(mounted.container, 'Sandboxes: full workflow');
      select(mounted.container, 'Context (personal or organization)', orgs[0].id);
      act(() =>
        mounted.root.render(
          createElement(AccountCredentialsCard, {
            ...BASE,
            sandboxAccess: { personal: true, organizations: [] },
          })
        )
      );
      expect(button(mounted.container, 'Create token').disabled).toBe(true);
      await submit(mounted.container);
      expect(mockFetch).not.toHaveBeenCalled();
      select(mounted.container, 'Context (personal or organization)', 'personal');
      await submit(mounted.container);
      const request = mockFetch.mock.calls[0][1] as { body: string };
      expect(JSON.parse(request.body)).toEqual({
        name: 'CI',
        expires_in_days: 90,
        scope: SANDBOX_V1_SCOPES.use,
      });
    } finally {
      mounted.cleanup();
    }
  });

  it('does not replace a selected sandbox scope with inference when access is removed', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ token: 'kilo_pat_secret' }) });
    const mounted = mountCard({ sandboxAccess: { personal: false, organizations: [orgs[0]] } });
    try {
      toggleScope(mounted.container, 'Inference');
      toggleScope(mounted.container, 'Sandboxes: full workflow');
      select(mounted.container, 'Context (personal or organization)', orgs[0].id);
      act(() =>
        mounted.root.render(
          createElement(AccountCredentialsCard, {
            ...BASE,
            sandboxAccess: { personal: false, organizations: [] },
          })
        )
      );
      expect(mounted.container.textContent).toContain('Sandbox access is unavailable');
      expect(button(mounted.container, 'Create token').disabled).toBe(true);
      await submit(mounted.container);
      expect(mockFetch).not.toHaveBeenCalled();
      toggleScope(mounted.container, 'Inference');
      select(mounted.container, 'Context (personal or organization)', 'personal');
      await submit(mounted.container);
      const request = mockFetch.mock.calls[0][1] as { body: string };
      expect(JSON.parse(request.body)).toEqual({
        name: 'CI',
        expires_in_days: 90,
        scope: 'kilo-gateway:inference',
      });
    } finally {
      mounted.cleanup();
    }
  });

  it('reports an unavailable organization lookup without blocking personal sandbox tokens', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ token: 'kilo_pat_secret' }) });
    const mounted = mountCard({
      sandboxAccess: { personal: true, organizations: [], organizationsUnavailable: true },
    });
    try {
      expect(mounted.container.textContent).toContain(
        'Organization sandbox access is unavailable. Reload the page to try again.'
      );
      toggleScope(mounted.container, 'Inference');
      toggleScope(mounted.container, 'Sandboxes: full workflow');
      await submit(mounted.container);
      const request = mockFetch.mock.calls[0][1] as { body: string };
      expect(JSON.parse(request.body)).toEqual({
        name: 'CI',
        expires_in_days: 90,
        scope: SANDBOX_V1_SCOPES.use,
      });
    } finally {
      mounted.cleanup();
    }
  });

  it('disables sandbox scopes for ineligible users and hides them from organization bots', () => {
    const ineligible = mountCard({ sandboxAccess: { personal: false, organizations: [] } });
    try {
      expect(ineligible.container.querySelector('select')).toBeNull();
      const scopeInputs = [
        ...ineligible.container.querySelectorAll<HTMLInputElement>('input[name="scopes"]'),
      ];
      const sandboxInputs = scopeInputs.filter(input =>
        input.value.startsWith('cloud-agent-next:')
      );
      expect(sandboxInputs.length).toBeGreaterThan(0);
      expect(sandboxInputs.every(input => input.disabled)).toBe(true);
      expect(ineligible.container.textContent).toContain(
        'Sandbox scopes are disabled for the selected context.'
      );
      expect(scopeInputs.find(input => input.value === 'kilo-api:exa.search')?.disabled).toBe(
        false
      );
    } finally {
      ineligible.cleanup();
    }

    const bot = mountCard({
      orgId: orgs[0].id,
      sandboxAccess: { personal: true, organizations: orgs },
    });
    try {
      expect(bot.container.textContent).not.toContain('Sandboxes:');
    } finally {
      bot.cleanup();
    }
  });

  it('opens from the header and syncs the 30d, 90d, 180d and 1y presets with the days input', () => {
    mockQueryResult.data = { status: 'ready', keys: [ROW] };
    const mounted = mountCard();
    try {
      expect(mounted.container.querySelector('input[name="days"]')).toBeNull();

      act(() => button(mounted.container, 'New token').click());
      const days = mounted.container.querySelector<HTMLInputElement>('input[name="days"]');
      expect(days?.value).toBe('90');

      act(() => button(mounted.container, '1y').click());
      expect(days?.value).toBe('365');

      act(() => button(mounted.container, '30d').click());
      expect(days?.value).toBe('30');

      act(() => button(mounted.container, '180d').click());
      expect(days?.value).toBe('180');

      expect(
        mounted.container.querySelector('input[name="name"]')?.getAttribute('placeholder')
      ).toBe('e.g. MacBook CLI, GitHub Actions');
      expect(mounted.container.textContent).toContain('Max 365 days');
      expect(mounted.container.textContent).toContain('Create token');
    } finally {
      mounted.cleanup();
    }
  });

  it('opens the create panel by itself when the account has no tokens', () => {
    mockQueryResult.data = { status: 'ready', keys: [] };
    const mounted = mountCard();
    try {
      expect(mounted.container.querySelector('input[name="name"]')).not.toBeNull();
      expect(mounted.container.textContent).toContain('Create token');
    } finally {
      mounted.cleanup();
    }
  });

  it('prompts to create only when creation is available', () => {
    mockQueryResult.data = { status: 'ready', keys: [] };
    const mounted = mountCard();
    try {
      // The empty account auto-opens the form; Cancel closes it and reveals the empty state.
      act(() => button(mounted.container, 'Cancel').click());
      expect(mounted.container.textContent).toContain('No personal access tokens yet');
      expect(mounted.container.textContent).toContain('Create one to authenticate');
    } finally {
      mounted.cleanup();
    }
  });

  it('keeps focus on a live control when Done is clicked before the first refresh lands', async () => {
    mockQueryResult.data = { status: 'ready', keys: [] };
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ token: 'kilo_pat_secret' }) });
    const refetch = Promise.withResolvers<unknown>();
    mockRefetch.mockImplementationOnce(() => refetch.promise);
    const mounted = mountCard();
    const focused: Element[] = [];
    // linkedom defines focus on its shared Element prototype, which is the only place to observe it.
    type FocusOwner = { focus: () => void };
    const focusOwner = (mounted.container.ownerDocument.defaultView ?? globalThis).Element
      .prototype as unknown as FocusOwner;
    const originalFocus = focusOwner.focus;
    focusOwner.focus = function (this: Element) {
      focused.push(this);
    };
    try {
      // The empty account auto-opens the form.
      const nameInput = mounted.container.querySelector<HTMLInputElement>('input[name="name"]');
      act(() => reactProps(nameInput!).onChange?.({ target: { value: 'CI' } }));
      const form = mounted.container.querySelector('form');
      act(() => reactProps(form!).onSubmit?.({ preventDefault() {} }));
      await flush();

      expect(mounted.container.textContent).toContain('Token created — copy it now');

      // The copy button's mount focus is not the behavior under test.
      focused.length = 0;

      // The first list refresh is still pending and the list still has zero keys.
      act(() => button(mounted.container, 'Done').click());
      const header = button(mounted.container, 'New token');
      // The remounted header is disabled while the refresh is pending: no focus attempt may land.
      expect(header.disabled).toBe(true);
      expect(focused).toEqual([]);
      expect(mounted.container.querySelector('input[name="name"]')).toBeNull();

      refetch.resolve({});
      await flush();

      // The refresh settled: the now-enabled header takes the focus.
      expect(header.disabled).toBe(false);
      expect(focused).toEqual([header]);

      mockQueryResult.data = { status: 'ready', keys: [ROW] };
      act(() => mounted.root.render(createElement(AccountCredentialsCard, BASE)));
      await flush();

      // The refresh landed with the new key: the focused header is still mounted and enabled.
      expect(header.isConnected).toBe(true);
      expect(header.disabled).toBe(false);
      expect(header.getAttribute('disabled')).toBeNull();
      expect(mounted.container.querySelector('input[name="name"]')).toBeNull();
      expect(focused).toEqual([header]);
    } finally {
      focusOwner.focus = originalFocus;
      mounted.cleanup();
    }
  });

  it('does not steal focus after the user moves on before the refresh settles', async () => {
    mockQueryResult.data = { status: 'ready', keys: [] };
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ token: 'kilo_pat_secret' }) });
    const refetch = Promise.withResolvers<unknown>();
    mockRefetch.mockImplementationOnce(() => refetch.promise);
    const mounted = mountCard();
    const focused: Element[] = [];
    type FocusOwner = { focus: () => void };
    const focusOwner = (mounted.container.ownerDocument.defaultView ?? globalThis).Element
      .prototype as unknown as FocusOwner;
    const originalFocus = focusOwner.focus;
    focusOwner.focus = function (this: Element) {
      focused.push(this);
    };
    try {
      const nameInput = mounted.container.querySelector<HTMLInputElement>('input[name="name"]');
      act(() => reactProps(nameInput!).onChange?.({ target: { value: 'CI' } }));
      const form = mounted.container.querySelector('form');
      act(() => reactProps(form!).onSubmit?.({ preventDefault() {} }));
      await flush();

      focused.length = 0;
      act(() => button(mounted.container, 'Done').click());

      // The user tabs to another control before the refresh settles.
      const external = mounted.container.ownerDocument.createElement('button');
      mounted.container.ownerDocument.body.append(external);
      external.dispatchEvent(new Event('focusin', { bubbles: true }));

      refetch.resolve({});
      await flush();

      expect(button(mounted.container, 'New token').disabled).toBe(false);
      expect(focused).toEqual([]);
      external.remove();
    } finally {
      focusOwner.focus = originalFocus;
      mounted.cleanup();
    }
  });

  it('returns focus to the header control when the create form is cancelled', () => {
    mockQueryResult.data = { status: 'ready', keys: [ROW] };
    const mounted = mountCard();
    try {
      const header = button(mounted.container, 'New token');
      const focus = jest.fn();
      header.focus = focus;

      act(() => header.click());
      act(() => button(mounted.container, 'Cancel').click());

      expect(focus).toHaveBeenCalledTimes(1);
      expect(mounted.container.querySelector('input[name="name"]')).toBeNull();
    } finally {
      mounted.cleanup();
    }
  });

  it('keeps the one-time secret when the list refresh fails', async () => {
    mockQueryResult.data = { status: 'ready', keys: [ROW] };
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ token: 'kilo_pat_secret' }) });
    const mounted = mountCard();
    try {
      act(() => button(mounted.container, 'New token').click());
      const nameInput = mounted.container.querySelector<HTMLInputElement>('input[name="name"]');
      act(() => reactProps(nameInput!).onChange?.({ target: { value: 'CI' } }));
      const form = mounted.container.querySelector('form');
      act(() => reactProps(form!).onSubmit?.({ preventDefault() {} }));
      await flush();

      expect(mounted.container.textContent).toContain('Token created — copy it now');

      expect(
        mounted.container.querySelector<HTMLInputElement>('input[aria-label="New token"]')?.value
      ).toBe('kilo_pat_secret');

      mockQueryResult.data = undefined;
      mockQueryResult.isError = true;
      mockQueryResult.error = new Error('Couldn’t load keys. Try again.');
      act(() => mounted.root.render(createElement(AccountCredentialsCard, BASE)));

      expect(mounted.container.textContent).toContain('Token created — copy it now');
      expect(
        mounted.container.querySelector<HTMLInputElement>('input[aria-label="New token"]')?.value
      ).toBe('kilo_pat_secret');
      expect(mounted.container.textContent).toContain('Couldn’t load keys. Try again.');

      const refresh = button(mounted.container, 'Refresh list');
      const focus = jest.fn();
      refresh.focus = focus;
      act(() => button(mounted.container, 'Done').click());

      expect(mounted.container.querySelector('input[aria-label="New token"]')).toBeNull();
      expect(focus).toHaveBeenCalledTimes(1);
    } finally {
      mounted.cleanup();
    }
  });

  it('omits personal from the org picker and defaults to the first org when personalAccountDisabled is true', async () => {
    mockQueryResult.data = { status: 'ready', keys: [ROW] };
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ token: 'kilo_pat_org' }) });
    const mounted = mountCard({
      personalAccountDisabled: true,
      sandboxAccess: {
        personal: true,
        organizations: orgs,
      },
    });
    try {
      act(() => button(mounted.container, 'New token').click());
      const form = mounted.container.querySelector('form');
      expect(form?.textContent).not.toContain('Personal account');
      expect(form?.textContent).toContain('First organization');

      await submit(mounted.container);

      const request = mockFetch.mock.calls[0][1] as { body: string };
      expect(JSON.parse(request.body).org).toBe(orgs[0].id);
    } finally {
      mounted.cleanup();
    }
  });

  it('disables token creation when personalAccountDisabled is true and no organizations are available', () => {
    mockQueryResult.data = { status: 'ready', keys: [ROW] };
    const mounted = mountCard({
      personalAccountDisabled: true,
      sandboxAccess: {
        personal: false,
        organizations: [],
      },
    });
    try {
      act(() => button(mounted.container, 'New token').click());
      const form = mounted.container.querySelector('form');
      expect(form?.textContent).not.toContain('Personal account');
      expect(form?.textContent).toContain('No organization is available for creating a token.');
      expect(button(mounted.container, 'Create token').disabled).toBe(true);
    } finally {
      mounted.cleanup();
    }
  });
});

function trackFocus(container: HTMLElement) {
  const document = container.ownerDocument;
  const focused: Element[] = [];
  let active: Element | null = null;
  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get: () => active ?? document.body,
  });
  const focusOwner = (document.defaultView ?? globalThis).Element.prototype as unknown as {
    focus: () => void;
  };
  const originalFocus = focusOwner.focus;
  const recordFocus = (element: Element) => {
    active = element;
    focused.push(element);
  };
  focusOwner.focus = function (this: Element) {
    recordFocus(this);
  };
  return {
    focused,
    getActive: () => active,
    restore: () => {
      focusOwner.focus = originalFocus;
    },
  };
}

describe('AccountCredentialsCard revoke focus return', () => {
  it('returns focus to the invoking Revoke button when the dialog is cancelled', () => {
    mockQueryResult.data = { status: 'ready', keys: [ROW] };
    const mounted = mountCard();
    const focus = trackFocus(mounted.container);
    try {
      const revoke = mounted.container.querySelector(
        'button[aria-label="Revoke MacBook CLI"]'
      ) as HTMLButtonElement;
      revoke.focus();
      act(() => revoke.click());
      expect(mounted.container.querySelector('[role="dialog"]')).not.toBeNull();
      const focusCount = focus.focused.length;

      act(() => button(mounted.container, 'Cancel').click());

      expect(mockAlertDialogClosePrevented).toBe(true);
      expect(focus.focused).toHaveLength(focusCount + 1);
      expect(focus.focused.at(-1)).toBe(revoke);
      expect(focus.getActive()).toBe(revoke);
    } finally {
      focus.restore();
      mounted.cleanup();
    }
  });

  it('returns focus to the invoking Revoke button on Escape dismissal', () => {
    mockQueryResult.data = { status: 'ready', keys: [ROW] };
    const mounted = mountCard();
    const focus = trackFocus(mounted.container);
    try {
      const revoke = mounted.container.querySelector(
        'button[aria-label="Revoke MacBook CLI"]'
      ) as HTMLButtonElement;
      revoke.focus();
      act(() => revoke.click());
      const focusCount = focus.focused.length;

      act(() => mockAlertDialogOnOpenChange?.(false));

      expect(mockAlertDialogClosePrevented).toBe(true);
      expect(focus.focused).toHaveLength(focusCount + 1);
      expect(focus.focused.at(-1)).toBe(revoke);
      expect(focus.getActive()).toBe(revoke);
    } finally {
      focus.restore();
      mounted.cleanup();
    }
  });

  it('does not touch a detached or disabled opener on dismissal', () => {
    for (const mode of ['detached', 'disabled'] as const) {
      mockQueryResult.data = { status: 'ready', keys: [ROW] };
      const mounted = mountCard();
      const focus = trackFocus(mounted.container);
      try {
        const revoke = mounted.container.querySelector(
          'button[aria-label="Revoke MacBook CLI"]'
        ) as HTMLButtonElement;
        revoke.focus();
        act(() => revoke.click());
        if (mode === 'detached') revoke.remove();
        else revoke.disabled = true;
        const focusCount = focus.focused.length;
        mockAlertDialogClosePrevented = false;

        act(() => button(mounted.container, 'Cancel').click());

        expect(mockAlertDialogClosePrevented).toBe(false);
        expect(focus.focused).toHaveLength(focusCount);
      } finally {
        focus.restore();
        mounted.cleanup();
      }
    }
  });

  it('defers focus to the refresh-safe header control after confirming a revoke on a detached row', async () => {
    mockQueryResult.data = { status: 'ready', keys: [ROW] };
    const pendingFetch = Promise.withResolvers<unknown>();
    mockFetch.mockImplementationOnce(() => pendingFetch.promise);
    const mounted = mountCard();
    const focus = trackFocus(mounted.container);
    try {
      const revoke = mounted.container.querySelector(
        'button[aria-label="Revoke MacBook CLI"]'
      ) as HTMLButtonElement;
      act(() => revoke.click());
      revoke.remove();

      act(() => button(mounted.container, 'Revoke token').click());

      expect(mockAlertDialogClosePrevented).toBe(true);
      expect(button(mounted.container, 'New token').disabled).toBe(true);
      expect(focus.focused).not.toContain(button(mounted.container, 'New token'));
      const focusCount = focus.focused.length;

      pendingFetch.resolve({ ok: true, status: 200, json: async () => ({}) });
      await flush();

      const header = button(mounted.container, 'New token');
      expect(header.disabled).toBe(false);
      expect(focus.focused).toHaveLength(focusCount + 1);
      expect(focus.getActive()).toBe(header);
      expect(focus.focused.at(-1)).toBe(header);
    } finally {
      focus.restore();
      mounted.cleanup();
    }
  });

  it('does not steal focus after the user moves to another control while a revoke is pending', async () => {
    mockQueryResult.data = { status: 'ready', keys: [ROW] };
    const pendingRevoke = Promise.withResolvers<unknown>();
    mockFetch.mockImplementationOnce(() => pendingRevoke.promise);
    const mounted = mountCard();
    const focus = trackFocus(mounted.container);
    try {
      const revoke = mounted.container.querySelector(
        'button[aria-label="Revoke MacBook CLI"]'
      ) as HTMLButtonElement;
      revoke.focus();
      act(() => revoke.click());
      act(() => button(mounted.container, 'Revoke token').click());
      expect(mockAlertDialogClosePrevented).toBe(true);

      const external = mounted.container.ownerDocument.createElement('button');
      mounted.container.appendChild(external);
      external.focus();
      external.dispatchEvent(new Event('focusin', { bubbles: true }));
      const focusCount = focus.focused.length;

      pendingRevoke.resolve({ ok: true, status: 200, json: async () => ({}) });
      await flush();

      expect(focus.focused).toHaveLength(focusCount);
      expect(focus.getActive()).toBe(external);
    } finally {
      focus.restore();
      mounted.cleanup();
    }
  });

  it('returns focus to the opener when a slow revoke fails and the row remains', async () => {
    mockQueryResult.data = { status: 'ready', keys: [ROW] };
    const pendingFetch = Promise.withResolvers<unknown>();
    mockFetch.mockImplementationOnce(() => pendingFetch.promise);
    const mounted = mountCard();
    const focus = trackFocus(mounted.container);
    try {
      const revoke = mounted.container.querySelector(
        'button[aria-label="Revoke MacBook CLI"]'
      ) as HTMLButtonElement;
      revoke.focus();
      act(() => revoke.click());

      act(() => button(mounted.container, 'Revoke token').click());
      expect(mockAlertDialogClosePrevented).toBe(true);

      pendingFetch.resolve({ ok: false, status: 500, json: async () => ({}) });
      await flush();

      const opener = mounted.container.querySelector(
        'button[aria-label="Revoke MacBook CLI"]'
      ) as HTMLButtonElement;
      expect(opener.disabled).toBe(false);
      expect(focus.focused.at(-1)).toBe(opener);
      expect(focus.getActive()).toBe(opener);
    } finally {
      focus.restore();
      mounted.cleanup();
    }
  });

  it('falls back to the header control when a confirmed revoke fails after the opener detached', async () => {
    mockQueryResult.data = { status: 'ready', keys: [ROW] };
    const pendingFetch = Promise.withResolvers<unknown>();
    mockFetch.mockImplementationOnce(() => pendingFetch.promise);
    const mounted = mountCard();
    const focus = trackFocus(mounted.container);
    try {
      const revoke = mounted.container.querySelector(
        'button[aria-label="Revoke MacBook CLI"]'
      ) as HTMLButtonElement;
      act(() => revoke.click());
      revoke.remove();

      act(() => button(mounted.container, 'Revoke token').click());

      expect(mockAlertDialogClosePrevented).toBe(true);
      expect(button(mounted.container, 'New token').disabled).toBe(true);
      expect(focus.focused).not.toContain(button(mounted.container, 'New token'));
      const focusCount = focus.focused.length;

      pendingFetch.resolve({ ok: false, status: 500, json: async () => ({}) });
      await flush();

      expect(mounted.container.textContent).toContain(
        'Couldn’t revoke the token. Check the list before trying again.'
      );
      const header = button(mounted.container, 'New token');
      expect(header.disabled).toBe(false);
      expect(focus.focused).toHaveLength(focusCount + 1);
      expect(focus.getActive()).toBe(header);
      expect(focus.focused.at(-1)).toBe(header);
    } finally {
      focus.restore();
      mounted.cleanup();
    }
  });

  it('focuses the card when a confirmed revoke succeeds and the header fallback is unavailable', async () => {
    mockQueryResult.data = { status: 'ready', keys: [ROW] };
    const pendingRevoke = Promise.withResolvers<unknown>();
    mockFetch
      .mockResolvedValueOnce({ ok: true, json: async () => ({ token: 'kilo_pat_secret' }) })
      .mockImplementationOnce(() => pendingRevoke.promise);
    const mounted = mountCard();
    const focus = trackFocus(mounted.container);
    try {
      act(() => button(mounted.container, 'New token').click());
      const nameInput = mounted.container.querySelector<HTMLInputElement>('input[name="name"]');
      act(() => reactProps(nameInput!).onChange?.({ target: { value: 'CI' } }));
      const form = mounted.container.querySelector('form');
      act(() => reactProps(form!).onSubmit?.({ preventDefault() {} }));
      await flush();
      expect(mounted.container.textContent).toContain('Token created — copy it now');
      expect(
        Array.from(mounted.container.querySelectorAll('button')).some(
          candidate => candidate.textContent?.trim() === 'New token'
        )
      ).toBe(false);

      const revoke = mounted.container.querySelector(
        'button[aria-label="Revoke MacBook CLI"]'
      ) as HTMLButtonElement;
      act(() => revoke.click());
      act(() => button(mounted.container, 'Revoke token').click());
      expect(mockAlertDialogClosePrevented).toBe(true);
      button(mounted.container, 'New token').remove();

      pendingRevoke.resolve({ ok: true, status: 200, json: async () => ({}) });
      await flush();

      const card = mounted.container.querySelector('#personal-access-tokens') as HTMLElement;
      expect(card.tabIndex).toBe(-1);
      expect(focus.focused.at(-1)).toBe(card);
      expect(focus.getActive()).toBe(card);
    } finally {
      focus.restore();
      mounted.cleanup();
    }
  });

  it('focuses the enabled Refresh list control when a confirmed revoke refetch fails the list', async () => {
    for (const status of [200, 500] as const) {
      mockQueryResult.data = { status: 'ready', keys: [ROW] };
      mockQueryResult.isError = false;
      mockQueryResult.error = null;
      mockAlertDialogClosePrevented = false;
      const pendingFetch = Promise.withResolvers<unknown>();
      mockFetch.mockImplementationOnce(() => pendingFetch.promise);
      mockRefetch.mockImplementationOnce(async () => {
        mockQueryResult.data = undefined;
        mockQueryResult.isError = true;
        mockQueryResult.error = new Error('Couldn’t load keys. Try again.');
        return {};
      });
      const mounted = mountCard();
      const focus = trackFocus(mounted.container);
      try {
        const revoke = mounted.container.querySelector(
          'button[aria-label="Revoke MacBook CLI"]'
        ) as HTMLButtonElement;
        revoke.focus();
        act(() => revoke.click());
        act(() => button(mounted.container, 'Revoke token').click());

        expect(mockAlertDialogClosePrevented).toBe(true);
        const focusCount = focus.focused.length;
        expect(
          Array.from(mounted.container.querySelectorAll('button')).some(
            candidate => candidate.textContent?.trim() === 'Refresh list'
          )
        ).toBe(false);

        pendingFetch.resolve({ ok: status === 200, status, json: async () => ({}) });
        await flush();

        expect(
          Array.from(mounted.container.querySelectorAll('button')).some(
            candidate => candidate.textContent?.trim() === 'New token'
          )
        ).toBe(false);
        const refresh = button(mounted.container, 'Refresh list');
        expect(refresh.disabled).toBe(false);
        expect(focus.focused).toHaveLength(focusCount + 1);
        expect(focus.focused.at(-1)).toBe(refresh);
        expect(focus.getActive()).toBe(refresh);
      } finally {
        focus.restore();
        mounted.cleanup();
      }
    }
    mockQueryResult.isError = false;
    mockQueryResult.error = null;
  });
});
