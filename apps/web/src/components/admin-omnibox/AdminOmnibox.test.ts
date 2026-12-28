jest.mock('next/navigation', () => ({
  usePathname: () => mockPathname,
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

function mount() {
  const container = installDom();
  const root = createRoot(container);
  act(() => {
    root.render(React.createElement(AdminOmnibox));
  });
  act(() => {
    mockOpenShortcut?.();
  });
  mounted = { container, root };
}

function renderedLinks() {
  return Array.from(mounted!.container.querySelectorAll('a')).map(link => ({
    label: link.textContent,
    href: link.getAttribute('href'),
  }));
}

beforeAll(async () => {
  ({ AdminOmnibox } = await import('./AdminOmnibox'));
});

beforeEach(() => {
  mockPathname = '/admin/users';
  mockOpenShortcut = null;
  mockViewerState = { status: 'authenticated', isAdmin: true };
  mockUserCalls = 0;
});

afterEach(async () => {
  if (mounted) {
    await act(async () => mounted!.root.unmount());
    mounted = undefined;
  }
});

describe('AdminOmnibox admin links', () => {
  it('renders the canonical admin links on a non-organization route', () => {
    mount();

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

  it('renders the organization admin link from the registry on organization pages', () => {
    mockPathname = '/organizations/00000000-0000-4000-8000-000000000001';
    mount();

    expect(renderedLinks()).toEqual([
      { label: 'Admin Panel', href: '/admin/users' },
      { label: 'Deletion queue', href: '/admin/deletion-queue' },
      {
        label: 'Organization Admin',
        href: '/admin/organizations/00000000-0000-4000-8000-000000000001',
      },
    ]);
  });

  it('does not render an organization admin link on /admin/organizations/trials', () => {
    mockPathname = '/admin/organizations/trials';
    mount();

    expect(renderedLinks()).toEqual([
      { label: 'Admin Panel', href: '/admin/users' },
      { label: 'Deletion queue', href: '/admin/deletion-queue' },
    ]);
  });

  it('closes the dialog when an admin link is selected', () => {
    mount();
    const link = mounted!.container.querySelector('a') as HTMLAnchorElement;

    act(() => link.click());

    expect(mounted!.container.querySelector('[data-dialog]')).toBeNull();
  });
});

describe('AdminOmnibox authorization', () => {
  it('stays unmounted and skips useUser when the viewer reports a non-admin user', () => {
    mockViewerState = { status: 'authenticated', isAdmin: false };
    mount();

    expect(mounted!.container.innerHTML).toBe('');
    expect(mockUserCalls).toBe(0);
  });

  it('stays unmounted and skips useUser when the viewer is unauthenticated', () => {
    mockViewerState = { status: 'unauthenticated', isAdmin: true };
    mount();

    expect(mounted!.container.innerHTML).toBe('');
    expect(mockUserCalls).toBe(0);
  });
});
