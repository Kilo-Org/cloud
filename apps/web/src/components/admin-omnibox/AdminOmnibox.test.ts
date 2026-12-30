jest.mock('next/navigation', () => ({
  usePathname: () => mockPathname,
}));
let mockDynamicOptions: Record<string, unknown> | null = null;
let mockDynamicLoaderCalls = 0;
let mockDynamicPromises: Promise<unknown>[] = [];

jest.mock('next/dynamic', () => ({
  __esModule: true,
  default: (
    loader: () => Promise<{ default: React.ComponentType }>,
    options: Record<string, unknown>
  ) => {
    mockDynamicOptions = options;
    return function DynamicComponent(props: Record<string, unknown>) {
      const ReactActual = jest.requireActual('react') as typeof React;
      const [Component, setComponent] = ReactActual.useState<React.ComponentType | null>(null);
      ReactActual.useEffect(() => {
        let active = true;
        mockDynamicLoaderCalls++;
        const promise = loader().then(mod => {
          if (active) setComponent(() => mod.default);
        });
        mockDynamicPromises.push(promise);
        return () => {
          active = false;
        };
      }, []);
      return Component ? ReactActual.createElement(Component, props as React.Attributes) : null;
    };
  },
}));

jest.mock('next/link', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    __esModule: true,
    default: ({
      href,
      children,
      ...props
    }: {
      href: string;
      children: unknown;
      onClick?: () => void;
    }) => ReactActual.createElement('a', { href, ...props }, children as React.ReactNode),
  };
});

let mockViewerState: { status: string; isAdmin: boolean } = {
  status: 'authenticated',
  isAdmin: true,
};
let mockUserCalls = 0;

jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => mockViewerState,
}));

jest.mock('@/hooks/useUser', () => ({
  useUser: () => {
    mockUserCalls++;
    return {
      data: {
        id: 'user-1',
        google_user_email: 'admin@example.com',
        google_user_name: 'Admin',
        is_admin: true,
      },
    };
  },
}));

jest.mock('@/contexts/RoleTestingContext', () => ({
  useRoleTesting: () => ({
    setAssumedRole: jest.fn(),
    assumedRole: null,
    originalRole: 'owner',
  }),
}));

jest.mock('./useKilospeedShortcut', () => ({
  useKilospeedShortcut: (onOpen: () => void) => {
    mockOpenShortcut = onOpen;
  },
}));

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

jest.mock('@/components/ui/dialog', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    Dialog: ({ open, children }: { open: boolean; children: unknown }) =>
      open
        ? ReactActual.createElement('div', { 'data-dialog': 'open' }, children as React.ReactNode)
        : null,
    DialogContent: ({ children }: { children: unknown }) =>
      ReactActual.createElement('div', null, children as React.ReactNode),
    DialogTitle: ({ children }: { children: unknown }) =>
      ReactActual.createElement('span', null, children as React.ReactNode),
  };
});

jest.mock('@/components/ui/command', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const element =
    (tag: string) =>
    ({ children, ...props }: { children?: unknown }) =>
      ReactActual.createElement(tag, props, children as React.ReactNode);
  return {
    Command: element('div'),
    CommandEmpty: element('div'),
    CommandGroup: element('div'),
    CommandInput: element('input'),
    CommandItem: element('div'),
    CommandList: element('div'),
    CommandSeparator: element('hr'),
  };
});

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createActionRegistry, filterRegistry } from './action-registry';
import type { AdminOmnibox as AdminOmniboxComponent } from './AdminOmnibox';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
};

let mockPathname = '/admin/users';
let mockOpenShortcut: (() => void) | null = null;
let AdminOmnibox!: typeof AdminOmniboxComponent;
let mounted: { container: HTMLElement; root: Root } | undefined;

function installDom() {
  const requireFromHere = createRequire(__filename);
  const linkedom = requireFromHere('linkedom') as LinkedomModule;
  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as Record<string, unknown>;
  Object.assign(globals, {
    window,
    document,
    navigator: window.navigator,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    Element: window.Element,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  return document.getElementById('root') as HTMLElement;
}

async function mount() {
  const container = installDom();
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(AdminOmnibox));
  });
  await act(async () => {
    await Promise.all(mockDynamicPromises);
  });
  await act(async () => {
    mockOpenShortcut?.();
  });
  mounted = { container, root };
}

async function rerender() {
  await act(async () => {
    mounted!.root.render(React.createElement(AdminOmnibox));
  });
  await act(async () => {
    await Promise.all(mockDynamicPromises);
  });
}

function renderedLinks() {
  return Array.from(mounted!.container.querySelectorAll('a')).map(link => ({
    label: link.textContent,
    href: link.getAttribute('href'),
  }));
}

function rendersRoleStatusRow() {
  return mounted!.container.textContent?.includes('Role:') ?? false;
}

beforeAll(async () => {
  ({ AdminOmnibox } = await import('./AdminOmnibox'));
});

beforeEach(() => {
  mockPathname = '/admin/users';
  mockOpenShortcut = null;
  mockViewerState = { status: 'authenticated', isAdmin: true };
  mockUserCalls = 0;
  mockDynamicLoaderCalls = 0;
  mockDynamicPromises = [];
});

afterEach(async () => {
  if (mounted) {
    await act(async () => mounted!.root.unmount());
    mounted = undefined;
  }
});

describe('AdminOmnibox admin links', () => {
  it('lazy-loads the omnibox content for authenticated admins with ssr disabled', async () => {
    await mount();

    expect(mockDynamicOptions).toEqual({ ssr: false });
    expect(mockDynamicLoaderCalls).toBe(1);
    expect(mounted!.container.querySelector('[data-dialog]')).not.toBeNull();
  });

  it('renders the canonical admin links on a non-organization route', async () => {
    await mount();

    expect(renderedLinks()).toEqual([
      { label: 'Admin Panel', href: '/admin/users' },
      { label: 'Deletion queue', href: '/admin/deletion-queue' },
    ]);

    const expected = filterRegistry(createActionRegistry({ onRoleChange: () => {} }), {
      pathname: '/admin/users',
      organizationId: null,
      user: null,
    }).adminLinks.map(link => ({ label: link.label, href: link.href }));
    expect(renderedLinks()).toEqual(expected);
  });

  it('renders the organization admin link from the registry on organization pages', async () => {
    mockPathname = '/organizations/00000000-0000-4000-8000-000000000001';
    await mount();

    expect(renderedLinks()).toEqual([
      { label: 'Admin Panel', href: '/admin/users' },
      { label: 'Deletion queue', href: '/admin/deletion-queue' },
      {
        label: 'Organization Admin',
        href: '/admin/organizations/00000000-0000-4000-8000-000000000001',
      },
    ]);
  });

  it('omits the org admin link and role row on /admin/organizations/trials', async () => {
    mockPathname = '/admin/organizations/trials';
    await mount();

    expect(renderedLinks()).toEqual([
      { label: 'Admin Panel', href: '/admin/users' },
      { label: 'Deletion queue', href: '/admin/deletion-queue' },
    ]);
    expect(rendersRoleStatusRow()).toBe(false);
  });

  it('does not treat a non-UUID /organizations segment as an organization route', async () => {
    mockPathname = '/organizations/new';
    await mount();

    expect(renderedLinks()).toEqual([
      { label: 'Admin Panel', href: '/admin/users' },
      { label: 'Deletion queue', href: '/admin/deletion-queue' },
    ]);
    expect(rendersRoleStatusRow()).toBe(false);
  });

  it('renders the role status row on valid organization routes', async () => {
    mockPathname = '/organizations/00000000-0000-4000-8000-000000000001';
    await mount();

    expect(rendersRoleStatusRow()).toBe(true);
  });

  it('closes the dialog when an admin link is selected', async () => {
    await mount();
    const link = mounted!.container.querySelector('a') as HTMLAnchorElement;

    act(() => link.click());

    expect(mounted!.container.querySelector('[data-dialog]')).toBeNull();
  });
});

describe('AdminOmnibox authorization', () => {
  it('skips lazy loading and useUser for a non-admin viewer', async () => {
    mockViewerState = { status: 'authenticated', isAdmin: false };
    await mount();

    expect(mounted!.container.innerHTML).toBe('');
    expect(mockUserCalls).toBe(0);
    expect(mockDynamicLoaderCalls).toBe(0);
  });

  it('skips lazy loading and useUser for an unauthenticated viewer', async () => {
    mockViewerState = { status: 'unauthenticated', isAdmin: true };
    await mount();

    expect(mounted!.container.innerHTML).toBe('');
    expect(mockUserCalls).toBe(0);
    expect(mockDynamicLoaderCalls).toBe(0);
  });

  it('skips lazy loading and useUser while the viewer is loading', async () => {
    mockViewerState = { status: 'loading', isAdmin: true };
    await mount();

    expect(mounted!.container.innerHTML).toBe('');
    expect(mockUserCalls).toBe(0);
    expect(mockDynamicLoaderCalls).toBe(0);
  });

  it('unmounts the omnibox and resets open state when admin access is revoked', async () => {
    await mount();
    expect(mounted!.container.querySelector('[data-dialog]')).not.toBeNull();

    mockViewerState = { status: 'authenticated', isAdmin: false };
    await rerender();
    expect(mounted!.container.innerHTML).toBe('');

    mockViewerState = { status: 'authenticated', isAdmin: true };
    await rerender();
    expect(mounted!.container.querySelector('[data-dialog]')).toBeNull();
  });
});
