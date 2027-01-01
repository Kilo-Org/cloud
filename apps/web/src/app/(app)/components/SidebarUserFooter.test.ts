import { createRequire } from 'node:module';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'react-dom/client';

let mockUseRealQuery = false;
const mockUseQuery = jest.fn();
const mockQueryOptions = jest.fn((_input, options) => options);
const mockUiAccessQuery = jest.fn();
const mockKFactoryQuery = jest.fn();
const mockPush = jest.fn();
const mockSignOut = jest.fn();
const mockToastError = jest.fn();

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@tanstack/react-query', () => {
  const actual = jest.requireActual('@tanstack/react-query');
  return {
    ...actual,
    useQuery: (...args: unknown[]) =>
      mockUseRealQuery
        ? (actual.useQuery as (...a: unknown[]) => unknown)(...args)
        : mockUseQuery(...args),
  };
});
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    userExports: { uiAccess: { queryOptions: mockQueryOptions } },
    kiloPass: { getSidebarPromoEligibility: { queryOptions: mockQueryOptions } },
  }),
  useRawTRPCClient: () => ({
    kfactory: { uiAccess: { query: mockKFactoryQuery } },
    userExports: { uiAccess: { query: mockUiAccessQuery } },
  }),
}));
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
  usePathname: () => '/profile',
}));
jest.mock('@/hooks/useUser', () => ({
  useUser: () => ({
    data: {
      id: 'oauth/sidebar-user',
      google_user_email: 'export-user@example.com',
      google_user_name: 'Export User',
      google_user_image_url: '',
    },
    isLoading: false,
  }),
}));
jest.mock('@/hooks/useKiloClaw', () => ({
  useKiloClawNavState: () => ({ isSuccess: false }),
}));
jest.mock('@/components/HeaderLogo', () => () => null);
jest.mock('./OrganizationSwitcher', () => () => null);
jest.mock('./SidebarMenuList', () => {
  return function MockSidebarMenuList({
    items,
  }: {
    items: Array<{ title: string; url?: string }>;
  }) {
    return React.createElement(
      'div',
      null,
      items.map(item =>
        React.createElement('a', { key: item.title, href: item.url ?? '#' }, item.title)
      )
    );
  };
});
jest.mock('./SidebarPromoBanner', () => () => null);
jest.mock('sonner', () => ({
  toast: { error: (...args: unknown[]) => mockToastError(...args) },
}));
jest.mock('@/components/ui/sidebar', () => {
  const Content = ({ children }: { children: React.ReactNode }) => children;
  return {
    Sidebar: (props: Record<string, unknown> & { children: React.ReactNode }) =>
      React.createElement(
        'div',
        { 'data-kfactory-leaked': String('kfactoryAvailable' in props) },
        props.children
      ),
    SidebarContent: Content,
    SidebarHeader: Content,
    SidebarRail: () => null,
    SidebarFooter: Content,
  };
});
jest.mock('@/components/ui/dropdown-menu', () => {
  const Content = ({ children }: { children: React.ReactNode }) => children;
  const OpenContext = React.createContext<{ onOpenChange?: (open: boolean) => void }>({});
  function DropdownMenu({
    children,
    onOpenChange,
  }: {
    children: React.ReactNode;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
  }) {
    return React.createElement(OpenContext.Provider, { value: { onOpenChange } }, children);
  }
  function Trigger({ children }: { children: React.ReactNode }) {
    const context = React.useContext(OpenContext);
    return React.createElement(
      'button',
      {
        type: 'button',
        'data-sidebar-user-trigger': 'true',
        onClick: () => context.onOpenChange?.(true),
      },
      children
    );
  }
  function Item({
    children,
    disabled,
    onClick,
  }: {
    children: React.ReactNode;
    disabled?: boolean;
    onClick: React.MouseEventHandler<HTMLButtonElement>;
  }) {
    return React.createElement('button', { type: 'button', disabled, onClick }, children);
  }
  return {
    DropdownMenu,
    DropdownMenuContent: Content,
    DropdownMenuItem: Item,
    DropdownMenuTrigger: Trigger,
    DropdownMenuSeparator: () => null,
  };
});

const user = {
  id: 'oauth/sidebar-user',
  google_user_email: 'export-user@example.com',
  google_user_name: 'Export User',
  google_user_image_url: '',
};

describe('SidebarUserFooter account menu shared by personal and organization sidebars', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  async function renderFooter(isLoading = false, currentUser = user) {
    const { default: SidebarUserFooter } = await import('./SidebarUserFooter');
    return renderToStaticMarkup(
      React.createElement(SidebarUserFooter, { user: currentUser, isLoading })
    );
  }

  function kfactoryQueryOptions():
    | {
        enabled?: boolean;
        retry?: boolean;
        queryKey?: unknown[];
        staleTime?: number;
        gcTime?: number;
        refetchOnMount?: boolean;
        queryFn?: (args: { signal: AbortSignal }) => Promise<unknown>;
      }
    | undefined {
    return mockUseQuery.mock.calls
      .map(call => call[0] as { queryKey?: unknown[] } & Record<string, never>)
      .filter(options => options?.queryKey?.[0] === 'kfactory')
      .at(-1) as never;
  }

  function menuOrder(html: string) {
    return [...html.matchAll(/>(Cloud Agent|KFactory)<\/a>/g)].map(match => match[1]);
  }

  it('keeps the export query disabled until the account menu opens', async () => {
    mockUseQuery.mockReturnValue({
      data: { enabled: true, email: user.google_user_email },
      isSuccess: true,
    });

    await renderFooter();
    const options = mockUseQuery.mock.calls[0]?.[0];
    expect(options.queryKey).toEqual(['userExports', 'uiAccess', user.id, user.google_user_email]);
    expect(options.enabled).toBe(false);
    expect(options.staleTime).toBe(30_000);
    expect(options.gcTime).toBe(60_000);
    expect(options.refetchOnMount).toBe(true);
    const signal = new AbortController().signal;
    await options.queryFn({ signal });
    expect(mockUiAccessQuery).toHaveBeenCalledWith(undefined, { signal });
  });

  it('renders an empty avatar fallback for a whitespace-only user name', async () => {
    mockUseQuery.mockReturnValue({ data: undefined, isSuccess: false });

    const html = await renderFooter(false, { ...user, google_user_name: '   ' });
    const fallback = html.match(/<span(?=[^>]*bg-surface-overlay)[^>]*>([^<]*)<\/span>/);

    expect(fallback).not.toBeNull();
    expect(fallback?.[1]).toBe('');
  });

  it.each([
    { data: { enabled: false, email: user.google_user_email }, isSuccess: true },
    { data: undefined, isSuccess: false },
    { data: { enabled: undefined, email: user.google_user_email }, isSuccess: true },
    { data: { enabled: true, email: user.google_user_email }, isSuccess: false },
    { data: { enabled: true, email: 'previous-user@example.com' }, isSuccess: true },
  ])('keeps deletion reachable while hiding export for %j', async result => {
    mockUseQuery.mockReturnValue(result);

    const html = await renderFooter();

    expect(html).not.toContain('Request data export');
    expect(html).toContain('Request data deletion');
    expect(html).toContain('Connected Accounts');
    expect(html).not.toContain('Install');
    expect(html).toContain('Sign out');
  });

  it('keeps the standalone view fail-closed without a query provider', async () => {
    const { SidebarUserFooterView } = await import('./SidebarUserFooter');
    const html = renderToStaticMarkup(
      React.createElement(SidebarUserFooterView, { user, isLoading: false })
    );

    expect(html).toContain('Connected Accounts');
    expect(html).not.toContain('Request data export');
    expect(html).toContain('Request data deletion');
    expect(mockUseQuery).not.toHaveBeenCalled();
  });

  it('does not query or show export while the user is loading', async () => {
    mockUseQuery.mockReturnValue({
      data: { enabled: true, email: user.google_user_email },
      isSuccess: true,
    });

    expect(await renderFooter(true)).not.toContain('Request data export');
    expect(mockUseQuery.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        enabled: false,
        queryKey: ['userExports', 'uiAccess', user.id, user.google_user_email],
      })
    );
  });

  it('never shows KFactory in the account menu even when the cache holds a positive result', async () => {
    mockUseQuery.mockReturnValue({
      isSuccess: true,
      data: { enabled: true, email: user.google_user_email },
    });

    const html = await renderFooter();

    expect(html).not.toContain('>KFactory</a>');
    expect(html).not.toContain('>KFactory</button>');
    expect(html).toContain('Request data export');
    expect(html).toContain('Connected Accounts');
    expect(html).toContain('Sign out');
    expect(kfactoryQueryOptions()).toBeUndefined();
  });

  it('personal sidebar hides KFactory when unavailable even with a cached positive result', async () => {
    mockUseQuery.mockReturnValue({
      isSuccess: true,
      data: { enabled: true, email: user.google_user_email },
    });
    const { default: PersonalAppSidebar } = await import('./PersonalAppSidebar');
    const html = renderToStaticMarkup(
      React.createElement(PersonalAppSidebar, { kfactoryAvailable: false })
    );

    expect(html).toContain('data-kfactory-leaked="false"');
    expect(html).toContain('Personal workspace');
    expect(kfactoryQueryOptions()?.enabled).toBe(false);
    expect(html).not.toContain('>KFactory</a>');
    expect(menuOrder(html)).toEqual(['Cloud Agent']);
  });

  it('personal sidebar puts one KFactory link immediately after Cloud Agent when allowed', async () => {
    mockUseQuery.mockReturnValue({
      isSuccess: true,
      data: { enabled: true, email: user.google_user_email },
    });
    const { default: PersonalAppSidebar } = await import('./PersonalAppSidebar');
    const html = renderToStaticMarkup(
      React.createElement(PersonalAppSidebar, { kfactoryAvailable: true })
    );

    expect(html).toContain('data-kfactory-leaked="false"');
    expect(kfactoryQueryOptions()?.enabled).toBe(true);
    expect(menuOrder(html)).toEqual(['Cloud Agent', 'KFactory']);
    expect(html).toContain('href="/kfactory"');
    expect(html.match(/>KFactory<\/a>/g)).toHaveLength(1);
  });

  it('shows KFactory only for sidebar access matching the current account and keeps the ID out of the request', async () => {
    mockUseQuery.mockReturnValue({
      isSuccess: true,
      data: { enabled: true, email: user.google_user_email },
    });
    const { default: PersonalAppSidebar } = await import('./PersonalAppSidebar');
    const html = renderToStaticMarkup(
      React.createElement(PersonalAppSidebar, { kfactoryAvailable: true })
    );
    expect(html).toContain('>KFactory</a>');
    const options = kfactoryQueryOptions();
    expect(options).toEqual(
      expect.objectContaining({
        enabled: true,
        retry: false,
        queryKey: ['kfactory', 'uiAccess', user.id, user.google_user_email],
        staleTime: 30_000,
        gcTime: 60_000,
        refetchOnMount: true,
      })
    );
    const signal = new AbortController().signal;
    if (!options?.queryFn) throw new Error('Missing KFactory query function');
    await options.queryFn({ signal });
    expect(mockKFactoryQuery).toHaveBeenCalledWith(undefined, { signal });

    const otherUser = { ...user, id: 'other-user', google_user_email: 'other@example.com' };
    mockUseQuery.mockReturnValue({
      isSuccess: true,
      data: { enabled: true, email: user.google_user_email },
    });
    // PersonalAppSidebar reads useUser; a mismatched email hides the link.
    const otherHtml = renderToStaticMarkup(
      React.createElement(PersonalAppSidebar, { kfactoryAvailable: true })
    );
    expect(otherHtml).toContain('>KFactory</a>');
    mockUseQuery.mockReturnValue({
      isSuccess: true,
      data: { enabled: true, email: otherUser.google_user_email },
    });
    expect(
      renderToStaticMarkup(React.createElement(PersonalAppSidebar, { kfactoryAvailable: true }))
    ).not.toContain('>KFactory</a>');
  });

  it.each([
    { isSuccess: false },
    { isSuccess: false, data: { enabled: true, email: user.google_user_email } },
    { isSuccess: true, data: { enabled: false } },
    {
      isSuccess: true,
      isPlaceholderData: true,
      data: { enabled: true, email: user.google_user_email },
    },
  ])('hides KFactory without affecting other menu items for visibility %j', async visibility => {
    mockUseQuery.mockReturnValue(visibility);
    const { default: PersonalAppSidebar } = await import('./PersonalAppSidebar');
    const html = renderToStaticMarkup(
      React.createElement(PersonalAppSidebar, { kfactoryAvailable: true })
    );

    expect(html).not.toContain('>KFactory</a>');
    expect(menuOrder(html)).toEqual(['Cloud Agent']);
    expect(html).toContain('Connected Accounts');
  });
});

it.each([
  { label: 'pending', result: { isSuccess: false, isPending: true } },
  {
    label: 'disabled',
    result: { isSuccess: true, data: { enabled: false, email: user.google_user_email } },
  },
  {
    label: 'enabled',
    result: { isSuccess: true, data: { enabled: true, email: user.google_user_email } },
  },
  {
    label: 'retryable error',
    result: { isSuccess: false, isError: true, error: new Error('Temporary failure') },
  },
  {
    label: 'non-retryable error',
    result: { isSuccess: false, isError: true, error: new Error('Forbidden') },
  },
])(
  'shows Profile & API Keys in the footer menu when optional access queries are $label',
  async ({ result }) => {
    mockUseQuery.mockReturnValue(result);

    const { default: SidebarUserFooter } = await import('./SidebarUserFooter');
    const html = renderToStaticMarkup(
      React.createElement(SidebarUserFooter, { user, isLoading: false })
    );

    expect(html).toContain('Profile &amp; API Keys');
    expect(html).toContain('Connected Accounts');
    expect(html).toContain('My sessions');
    expect(html).toContain('Sign out');
  }
);

it('omits Profile & API Keys while loading or without a user', async () => {
  const { SidebarUserFooterView } = await import('./SidebarUserFooter');
  const loading = renderToStaticMarkup(
    React.createElement(SidebarUserFooterView, { user, isLoading: true })
  );
  const emptyNull = renderToStaticMarkup(
    React.createElement(SidebarUserFooterView, { user: null, isLoading: false })
  );
  const emptyUndefined = renderToStaticMarkup(
    React.createElement(SidebarUserFooterView, { user: undefined, isLoading: false })
  );

  expect(loading).not.toContain('Profile &amp; API Keys');
  expect(loading).not.toContain('Sign out');
  expect(emptyNull).toBe('');
  expect(emptyUndefined).toBe('');
});

it('renders My sessions in the footer menu and opens the personal sessions page', async () => {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { parseHTML } = requireFromNext('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: Document };
  };
  const { SidebarUserFooterView } = await import('./SidebarUserFooter');

  expect(
    renderToStaticMarkup(React.createElement(SidebarUserFooterView, { user, isLoading: false }))
  ).toContain('My sessions');

  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  const globals = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(globals).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  let root: Root | undefined;

  try {
    document.oninput = null;
    Object.assign(globalThis, globals);
    const { createRoot } = await import('react-dom/client');
    const mountedRoot = createRoot(container);
    root = mountedRoot;
    await act(async () => {
      mountedRoot.render(React.createElement(SidebarUserFooterView, { user, isLoading: false }));
    });
    const item = [...container.querySelectorAll('button')].find(
      candidate => candidate.textContent?.trim() === 'My sessions'
    );
    if (!item) throw new Error('My sessions is not usable');

    await act(async () => item.click());

    expect(mockPush).toHaveBeenCalledWith('/account/sessions');
    mockPush.mockClear();
    const profileItem = [...container.querySelectorAll('button')].find(
      candidate => candidate.textContent?.trim() === 'Profile & API Keys'
    );
    if (!profileItem) throw new Error('Profile & API Keys is not usable');
    await act(async () => profileItem.click());
    expect(mockPush).toHaveBeenCalledWith('/profile');
  } finally {
    try {
      await act(async () => root?.unmount());
    } finally {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    }
  }
});

it('keeps the footer Sign out usable when UTS ends the handle but cannot publish yet', async () => {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { parseHTML } = requireFromNext('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  const assign = jest.fn();
  const globals = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = [...Object.keys(globals), 'location'].map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  const end = '/api/auth/uts/end';
  // The server commits the revocation inside the end transaction and hands back a receipt this
  // browser presents to publish the retirement.
  const receipt = 'r'.repeat(43);
  const prepared = () => Response.json({ status: 'prepared', receipt });
  const ended = () => Response.json({ status: 'ended' });
  const endPrepare = {
    method: 'POST',
    cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'prepare', revokeAllBrowsers: true, expectedUserId: user.id }),
  };
  const endCommit = {
    method: 'POST',
    cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'commit', receipt }),
  };
  let root: Root | undefined;
  let restoreFetch: (() => void) | undefined;

  const signOutControl = () => {
    const button = [...container.querySelectorAll('button')].find(
      item => item.textContent?.trim() === 'Sign out'
    );
    if (!button || button.hasAttribute('disabled')) throw new Error('Sign out is not usable');
    return button;
  };

  try {
    document.oninput = null;
    Object.assign(globalThis, globals);
    Object.defineProperty(window, 'location', { configurable: true, value: { assign } });
    mockSignOut.mockClear();
    mockToastError.mockClear();
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    restoreFetch = () => fetchSpy.mockRestore();
    fetchSpy
      .mockRejectedValue(new Error('Unexpected fetch after the sign-out retry'))
      .mockResolvedValueOnce(prepared())
      // The route answers this when the end it committed cannot be published yet; the browser
      // stays here, unconfirmed, until a later attempt settles it.
      .mockResolvedValueOnce(new Response(null, { status: 503, headers: { 'Retry-After': '7' } }))
      .mockResolvedValueOnce(prepared())
      .mockResolvedValueOnce(ended());

    // Load React DOM after installing linkedom's globals.
    const { createRoot } = await import('react-dom/client');
    // Defer the component and hook so their UI/NextAuth collaborators are already mocked.
    const { BrowserSessionModeContext } = await import('@/lib/auth/browser-sign-out');
    const { SidebarUserFooterView } = await import('./SidebarUserFooter');
    const mountedRoot = createRoot(container);
    root = mountedRoot;
    await act(async () => {
      mountedRoot.render(
        React.createElement(
          BrowserSessionModeContext.Provider,
          { value: 'uts' },
          React.createElement(SidebarUserFooterView, { user, isLoading: false })
        )
      );
    });

    await act(async () => signOutControl().click());
    expect(fetchSpy.mock.calls).toEqual([
      [end, endPrepare],
      [end, endCommit],
    ]);
    expect(assign).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith(
      "Sign-out isn't confirmed yet.",
      expect.objectContaining({ action: expect.objectContaining({ label: 'Try again' }) })
    );
    expect(container.textContent).toContain(user.google_user_email);

    await act(async () => signOutControl().click());
    expect(fetchSpy.mock.calls).toEqual([
      [end, endPrepare],
      [end, endCommit],
      [end, endPrepare],
      [end, endCommit],
    ]);
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith('/');
    expect(mockSignOut).not.toHaveBeenCalled();
  } finally {
    try {
      await act(async () => root?.unmount());
    } finally {
      restoreFetch?.();
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    }
  }
});

it('binds the footer sign-out to the rendered account so a newer sign-in is never revoked', async () => {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { parseHTML } = requireFromNext('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  const globals = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(globals).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  let root: Root | undefined;
  let restoreFetch: (() => void) | undefined;

  try {
    document.oninput = null;
    Object.assign(globalThis, globals);
    mockSignOut.mockClear();
    mockToastError.mockClear();
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    restoreFetch = () => fetchSpy.mockRestore();
    // Another tab signed in as someone else before this retry: the server refuses it.
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ error: 'session_changed' }), { status: 409 })
    );

    // React DOM and the component read the DOM globals at load time, so they load after linkedom
    // installs them; a static import would capture the node environment instead.
    const { createRoot } = await import('react-dom/client');
    const { SidebarUserFooterView } = await import('./SidebarUserFooter');
    const mountedRoot = createRoot(container);
    root = mountedRoot;
    await act(async () => {
      mountedRoot.render(React.createElement(SidebarUserFooterView, { user, isLoading: false }));
    });
    const button = [...container.querySelectorAll('button')].find(
      item => item.textContent?.trim() === 'Sign out'
    );
    if (!button) throw new Error('Sign out is not usable');
    await act(async () => button.click());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // The retry names the account this footer rendered, so the replacement session stays intact.
    expect(fetchSpy).toHaveBeenCalledWith('/api/auth/uts/end', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'prepare',
        revokeAllBrowsers: true,
        expectedUserId: user.id,
      }),
    });
    expect(mockSignOut).not.toHaveBeenCalled();
  } finally {
    try {
      await act(async () => root?.unmount());
    } finally {
      restoreFetch?.();
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    }
  }
});

describe('SidebarUserFooter userExports.uiAccess cache', () => {
  beforeEach(() => {
    mockUseQuery.mockReset();
    mockUiAccessQuery.mockReset();
    mockKFactoryQuery.mockReset();
    mockUseRealQuery = true;
  });

  afterEach(() => {
    mockUseRealQuery = false;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  async function mountHarness() {
    const requireFromHere = createRequire(__filename);
    const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
    const { parseHTML } = requireFromNext('linkedom') as {
      parseHTML: (html: string) => { window: typeof globalThis; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    const container = document.getElementById('root');
    if (!container) throw new Error('Missing test root');
    const globals = {
      window,
      document,
      HTMLElement: window.HTMLElement,
      Element: window.Element,
      Node: window.Node,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const saved = [...Object.keys(globals), 'location'].map(
      name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
    );
    document.oninput = null;
    Object.assign(globalThis, globals);
    const { createRoot } = await import('react-dom/client');
    const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
    const { default: SidebarUserFooter } = await import('./SidebarUserFooter');
    const client = new QueryClient();
    const root = createRoot(container);
    const { default: PersonalAppSidebar } = await import('./PersonalAppSidebar');
    const render = async (
      currentUser: typeof user | null = user,
      mode: 'footer' | 'personal' = 'footer'
    ) => {
      await act(async () => {
        root.render(
          React.createElement(
            QueryClientProvider,
            { client },
            mode === 'personal'
              ? React.createElement(PersonalAppSidebar, { kfactoryAvailable: true })
              : React.createElement(SidebarUserFooter, {
                  user: currentUser,
                  isLoading: false,
                })
          )
        );
      });
    };
    const unmount = async () => {
      await act(async () => {
        root.render(
          React.createElement(
            QueryClientProvider,
            { client },
            React.createElement(React.Fragment, null)
          )
        );
      });
    };
    const openMenu = async () => {
      const trigger = container.querySelector('[data-sidebar-user-trigger]') as HTMLElement | null;
      if (!trigger) throw new Error('Missing account menu trigger');
      await act(async () => {
        trigger.click();
      });
    };
    const cleanup = async () => {
      try {
        await act(async () => root.unmount());
      } finally {
        client.clear();
        for (const [name, descriptor] of saved) {
          if (descriptor) Object.defineProperty(globalThis, name, descriptor);
          else Reflect.deleteProperty(globalThis, name);
        }
      }
    };
    return { container, client, render, unmount, openMenu, cleanup };
  }

  async function settle() {
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
        await Promise.resolve();
      });
    }
  }

  it('does not fetch the export flag while closed, then fetches and resolves after opening', async () => {
    let resolveAccess: (value: { enabled: boolean; email: string }) => void = () => {};
    mockUiAccessQuery.mockReturnValue(
      new Promise<{ enabled: boolean; email: string }>(resolve => {
        resolveAccess = resolve;
      })
    );
    const harness = await mountHarness();
    try {
      await harness.render();
      await settle();
      expect(mockUiAccessQuery).not.toHaveBeenCalled();
      expect(harness.container.textContent).not.toContain('Request data export');
      expect(harness.container.textContent).toContain('Request data deletion');

      await harness.openMenu();
      await settle();
      expect(mockUiAccessQuery).toHaveBeenCalledTimes(1);
      expect(harness.container.textContent).not.toContain('Request data export');
      expect(harness.container.textContent).toContain('Request data deletion');

      resolveAccess({ enabled: true, email: user.google_user_email });
      await settle();
      expect(harness.container.textContent).toContain('Request data export');
      expect(mockUiAccessQuery).toHaveBeenCalledTimes(1);
    } finally {
      await harness.cleanup();
    }
  });

  it('reuses the cached result across sidebar unmount/remount within staleTime', async () => {
    mockUiAccessQuery.mockResolvedValue({ enabled: true, email: user.google_user_email });
    const harness = await mountHarness();
    try {
      await harness.render();
      await harness.openMenu();
      await settle();
      expect(harness.container.textContent).toContain('Request data export');
      expect(mockUiAccessQuery).toHaveBeenCalledTimes(1);

      await harness.unmount();
      await harness.render();
      await harness.openMenu();
      await settle();

      expect(mockUiAccessQuery).toHaveBeenCalledTimes(1);
      expect(harness.container.textContent).toContain('Request data export');
      expect(mockUiAccessQuery).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ signal: expect.any(AbortSignal) })
      );
    } finally {
      await harness.cleanup();
    }
  });

  it('isolates cache entries and fails closed while switching accounts', async () => {
    mockUiAccessQuery.mockResolvedValueOnce({ enabled: true, email: user.google_user_email });
    const harness = await mountHarness();
    try {
      await harness.render();
      await harness.openMenu();
      await settle();
      expect(harness.container.textContent).toContain('Request data export');

      let resolveNext: (value: { enabled: boolean; email: string }) => void = () => {};
      const pending = new Promise<{ enabled: boolean; email: string }>(resolve => {
        resolveNext = resolve;
      });
      mockUiAccessQuery.mockReturnValueOnce(pending);
      const otherUser = {
        ...user,
        id: 'other-user',
        google_user_email: 'other@example.com',
        google_user_name: 'Other User',
      };

      await harness.render(otherUser);
      expect(harness.container.textContent).not.toContain('Request data export');
      expect(harness.container.textContent).toContain('Request data deletion');
      expect(mockUiAccessQuery).toHaveBeenCalledTimes(2);
      expect(
        harness.client.getQueryCache().findAll({ queryKey: ['userExports', 'uiAccess'] })
      ).toHaveLength(2);

      resolveNext({ enabled: false, email: otherUser.google_user_email });
      await settle();
      expect(harness.container.textContent).not.toContain('Request data export');
    } finally {
      await harness.cleanup();
    }
  });

  it('refetches after staleTime elapses on remount', async () => {
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    mockUiAccessQuery
      .mockResolvedValueOnce({ enabled: true, email: user.google_user_email })
      .mockResolvedValueOnce({ enabled: false, email: user.google_user_email });
    const harness = await mountHarness();
    try {
      await harness.render();
      await harness.openMenu();
      await settle();
      expect(harness.container.textContent).toContain('Request data export');
      expect(mockUiAccessQuery).toHaveBeenCalledTimes(1);

      await harness.unmount();
      now += 30_001;
      await harness.render();
      await harness.openMenu();
      await settle();

      expect(mockUiAccessQuery).toHaveBeenCalledTimes(2);
      expect(harness.container.textContent).not.toContain('Request data export');
      expect(harness.container.textContent).toContain('Request data deletion');
    } finally {
      await harness.cleanup();
    }
  });

  it('batches and reuses kfactory.uiAccess across unmount/remount within staleTime', async () => {
    mockUiAccessQuery.mockResolvedValue({ enabled: false, email: user.google_user_email });
    mockKFactoryQuery.mockResolvedValue({ enabled: true, email: user.google_user_email });
    const harness = await mountHarness();
    try {
      await harness.render(user, 'personal');
      await settle();
      expect(harness.container.textContent).toContain('Cloud Agent');
      expect(harness.container.textContent).toContain('KFactory');
      expect(
        [...harness.container.querySelectorAll('a')].some(
          anchor => anchor.textContent?.trim() === 'KFactory'
        )
      ).toBe(true);
      expect(mockKFactoryQuery).toHaveBeenCalledTimes(1);
      expect(mockKFactoryQuery).toHaveBeenCalledWith(undefined, {
        signal: expect.any(AbortSignal),
      });

      await harness.unmount();
      await harness.render(user, 'personal');
      await settle();

      expect(mockKFactoryQuery).toHaveBeenCalledTimes(1);
      expect(
        [...harness.container.querySelectorAll('a')].some(
          anchor => anchor.textContent?.trim() === 'KFactory'
        )
      ).toBe(true);
    } finally {
      await harness.cleanup();
    }
  });

  it('bounds cached entries per check prefix to four, evicting the oldest inactive entry', async () => {
    mockUiAccessQuery.mockResolvedValue({ enabled: true, email: user.google_user_email });
    const harness = await mountHarness();
    try {
      const users = Array.from({ length: 5 }, (_, index) => ({
        ...user,
        id: `oauth/user-${index}`,
        google_user_email: `user-${index}@example.com`,
        google_user_name: `User ${index}`,
      }));
      await harness.render(users[0]);
      await harness.openMenu();
      await settle();
      for (const currentUser of users.slice(1)) {
        await harness.render(currentUser);
        await settle();
      }

      const cached = harness.client
        .getQueryCache()
        .findAll({ queryKey: ['userExports', 'uiAccess'] });
      expect(cached).toHaveLength(4);
      expect(
        harness.client.getQueryCache().find({
          queryKey: ['userExports', 'uiAccess', users[0].id, users[0].google_user_email],
        })
      ).toBeUndefined();
    } finally {
      await harness.cleanup();
    }
  });

  it('invalidates cached access queries when the user becomes null', async () => {
    mockUiAccessQuery.mockResolvedValue({ enabled: true, email: user.google_user_email });
    const harness = await mountHarness();
    try {
      await harness.render();
      await harness.openMenu();
      await settle();
      await harness.render(null);
      await settle();

      expect(
        harness.client.getQueryCache().find({
          queryKey: ['userExports', 'uiAccess', user.id, user.google_user_email],
        })?.state.isInvalidated
      ).toBe(true);
    } finally {
      await harness.cleanup();
    }
  });

  it('garbage-collects the inactive cache entry after gcTime', async () => {
    mockUiAccessQuery.mockResolvedValue({ enabled: true, email: user.google_user_email });
    const harness = await mountHarness();
    try {
      await harness.render();
      await harness.openMenu();
      await settle();
      expect(mockUiAccessQuery).toHaveBeenCalledTimes(1);
      jest.useFakeTimers();
      await harness.unmount();

      await act(async () => {
        jest.advanceTimersByTime(60_001);
      });
      expect(
        harness.client.getQueryCache().find({ queryKey: ['userExports', 'uiAccess'] })
      ).toBeUndefined();
    } finally {
      await harness.cleanup();
    }
  });
});
