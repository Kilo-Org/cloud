import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { PageTitleProvider } from '@/contexts/PageTitleContext';
import type {
  OrganizationSwitcherOrganization,
  OrganizationSwitcherView as OrganizationSwitcherViewComponent,
} from './OrganizationSwitcher';
import type { MobileWorkspaceIndicator as MobileWorkspaceIndicatorComponent } from './MobileWorkspaceIndicator';
import type { AppTopbar as AppTopbarComponent } from './AppTopbar';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

let OrganizationSwitcherView: typeof OrganizationSwitcherViewComponent;
let MobileWorkspaceIndicator: typeof MobileWorkspaceIndicatorComponent;
let AppTopbar: typeof AppTopbarComponent;

beforeAll(async () => {
  ({ OrganizationSwitcherView } = await import('./OrganizationSwitcher'));
  ({ MobileWorkspaceIndicator } = await import('./MobileWorkspaceIndicator'));
  ({ AppTopbar } = await import('./AppTopbar'));
});

let mockOrganizations: OrganizationSwitcherOrganization[] = [];
let mockCurrentOrganizationId: string | null = null;
let mockPersonalAccountDisabled = false;
let mockPathname = '/profile';
const mockToggleSidebar = jest.fn();
const mockRefetch = jest.fn();
const mockPush = jest.fn();

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
  usePathname: () => mockPathname,
}));
jest.mock('@tanstack/react-query', () => ({
  QueryClientContext: React.createContext(undefined),
  useQuery: () => ({
    data: mockOrganizations,
    isPending: false,
    isError: false,
    refetch: mockRefetch,
  }),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      listSidebar: { queryOptions: () => ({ queryKey: ['organizations', 'listSidebar'] }) },
    },
  }),
  useRawTRPCClient: () => ({ kfactory: { uiAccess: { query: jest.fn() } } }),
}));
jest.mock('@/hooks/useUrlOrganizationId', () => ({
  useUrlOrganizationId: () => mockCurrentOrganizationId,
}));
jest.mock('@/hooks/useUser', () => ({
  useUser: () => ({ data: { personal_account_disabled: mockPersonalAccountDisabled } }),
}));
jest.mock('@/components/ui/sidebar', () => ({
  SidebarTrigger: () => createElement('button', { 'aria-label': 'Toggle sidebar' }),
  useSidebar: () => ({ toggleSidebar: mockToggleSidebar }),
}));
jest.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  DropdownMenuTrigger: ({ children }: { children?: React.ReactNode }) =>
    createElement(React.Fragment, null, children),
  DropdownMenuContent: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', { 'data-dropdown-content': true }, children),
  DropdownMenuItem: ({
    children,
    onClick,
    className,
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    className?: string;
  }) => createElement('button', { type: 'button', onClick, className }, children),
  DropdownMenuSeparator: () => createElement('hr'),
}));

type LinkedomModule = {
  parseHTML: (
    html: string,
    options?: { location?: URL }
  ) => {
    window: Record<string, unknown> & {
      Event: typeof Event;
      MouseEvent: typeof MouseEvent;
      HTMLElement: typeof HTMLElement;
      Element: typeof Element;
      Node: typeof Node;
    };
    document: Document;
  };
};

function installDom(location = 'https://example.test/') {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { location: new URL(location) }
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const values = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('OrganizationSwitcher test root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

const organizations: OrganizationSwitcherOrganization[] = [
  {
    organizationId: '00000000-0000-4000-8000-000000000001',
    organizationName: 'Acme',
    role: 'member',
    inheritedChildren: [
      {
        organizationId: '00000000-0000-4000-8000-000000000002',
        organizationName: 'Acme Labs',
        role: 'member',
      },
    ],
  },
];

describe('OrganizationSwitcherView', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let container: HTMLElement;

  beforeEach(() => {
    mockOrganizations = [];
    mockCurrentOrganizationId = null;
    mockPersonalAccountDisabled = false;
    mockPathname = '/profile';
    mockToggleSidebar.mockReset();
    mockRefetch.mockReset();
    mockPush.mockReset();
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  async function render(element: React.ReactElement) {
    const dom = installDom();
    container = dom.container;
    cleanup = dom.cleanup;
    root = createRoot(container);
    await act(async () => {
      root?.render(element);
    });
    return container;
  }

  it('keeps returning null when the user has no organizations', async () => {
    await render(
      createElement(OrganizationSwitcherView, {
        organizations: [],
        onOrganizationSwitch: jest.fn(),
      })
    );

    expect(container.innerHTML).toBe('');
  });

  it('renders the loading skeleton with a 44px trigger and icon anchor', async () => {
    await render(
      createElement(OrganizationSwitcherView, {
        isPending: true,
        onOrganizationSwitch: jest.fn(),
      })
    );

    const trigger = container.querySelector<HTMLButtonElement>('button');
    expect(trigger?.disabled).toBe(true);
    expect(trigger?.getAttribute('aria-label')).toBe('Organization switcher');
    expect(trigger?.className).toContain('min-h-12');
    expect(trigger?.className).toContain('motion-reduce:transition-none');
    expect(container.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThanOrEqual(2);
  });

  it('shows a focusable retry trigger on fetch error instead of collapsing to null', async () => {
    const onRetry = jest.fn();
    await render(
      createElement(OrganizationSwitcherView, {
        isError: true,
        onRetry,
        onOrganizationSwitch: jest.fn(),
      })
    );

    const retry = container.querySelector<HTMLButtonElement>('[data-workspace-error]');
    expect(retry).not.toBeNull();
    expect(retry?.textContent).toContain('Workspaces unavailable');
    expect(retry?.textContent).toContain('Retry');
    expect(retry?.getAttribute('aria-label')).toBe('Retry loading workspaces');
    expect(retry?.className).toContain('min-h-12');
    expect(retry?.className).toContain('focus-visible:ring');
    expect(retry?.className).toContain('motion-reduce:transition-none');

    act(() => retry?.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('keeps cached organizations visible when a background refetch fails', async () => {
    await render(
      createElement(OrganizationSwitcherView, {
        organizations,
        isError: true,
        onOrganizationSwitch: jest.fn(),
      })
    );

    expect(container.querySelector('[data-workspace-error]')).toBeNull();
    expect(container.textContent).toContain('Acme');
  });

  it('anchors personal and organization rows with icons and non-redundant scope copy', async () => {
    const onOrganizationSwitch = jest.fn();
    await render(
      createElement(OrganizationSwitcherView, {
        organizationId: null,
        organizations,
        onOrganizationSwitch,
      })
    );

    expect(container.textContent).toContain('Personal');
    expect(container.textContent).toContain('Your workspace');
    expect(container.textContent).not.toContain('Personal Workspace');
    expect(container.textContent).toContain('Acme');
    expect(container.textContent).toContain('Acme Labs');
    expect(container.textContent).toContain('Sub-org');

    const iconAnchors = Array.from(
      container.querySelectorAll<HTMLElement>('[data-workspace-icon]')
    );
    expect(iconAnchors).toHaveLength(4);
    for (const anchor of iconAnchors) {
      expect(anchor.getAttribute('aria-hidden')).toBe('true');
      expect(anchor.className).toContain('size-7');
      expect(anchor.className).toContain('border-border');
      expect(anchor.className).toContain('bg-surface-raised');
      expect(anchor.querySelector('svg')).not.toBeNull();
    }
    expect(
      iconAnchors.filter(anchor => anchor.getAttribute('data-workspace-icon') === 'personal')
    ).toHaveLength(2);
    expect(
      iconAnchors.filter(anchor => anchor.getAttribute('data-workspace-icon') === 'organization')
    ).toHaveLength(2);

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button'));
    expect(buttons.every(button => button.className.includes('min-h-12'))).toBe(true);
    expect(
      buttons.every(button => button.className.includes('motion-reduce:transition-none'))
    ).toBe(true);

    const personalItem = buttons.find(
      button =>
        button.textContent?.includes('Personal') &&
        button.textContent?.includes('Your workspace') &&
        !button.className.includes('w-full')
    );
    expect(personalItem).toBeDefined();
    act(() => personalItem?.click());
    expect(onOrganizationSwitch).toHaveBeenCalledWith(null);

    const organizationItem = buttons.find(
      button =>
        button.textContent?.includes('Acme') &&
        button.textContent?.includes('Member') &&
        !button.textContent?.includes('Labs')
    );
    expect(organizationItem).toBeDefined();
    act(() => organizationItem?.click());
    expect(onOrganizationSwitch).toHaveBeenCalledWith(organizations[0]?.organizationId);

    const childOrganizationItem = buttons.find(
      button => button.textContent?.includes('Acme Labs') && button.textContent?.includes('Sub-org')
    );
    expect(childOrganizationItem).toBeDefined();
    act(() => childOrganizationItem?.click());
    expect(onOrganizationSwitch).toHaveBeenCalledWith(
      organizations[0]?.inheritedChildren?.[0]?.organizationId
    );
  });

  it('labels an unresolved organization URL as Organization instead of Personal', async () => {
    await render(
      createElement(OrganizationSwitcherView, {
        organizationId: '00000000-0000-4000-8000-000000000099',
        organizations,
        onOrganizationSwitch: jest.fn(),
      })
    );

    const trigger = container.querySelector<HTMLButtonElement>('button.w-full');
    expect(trigger?.textContent).toContain('Organization');
    expect(trigger?.textContent).not.toContain('Personal');
    expect(trigger?.querySelector('[data-workspace-icon="organization"]')).not.toBeNull();
  });

  it('uses the organization icon and role subtitle for an active organization and hides personal when disabled', async () => {
    await render(
      createElement(OrganizationSwitcherView, {
        organizationId: organizations[0]?.organizationId ?? null,
        organizations,
        showPersonalOption: false,
        onOrganizationSwitch: jest.fn(),
      })
    );

    expect(container.textContent).not.toContain('Personal');
    const iconAnchors = Array.from(
      container.querySelectorAll<HTMLElement>('[data-workspace-icon]')
    );
    expect(iconAnchors).toHaveLength(3);
    expect(
      iconAnchors.every(anchor => anchor.getAttribute('data-workspace-icon') === 'organization')
    ).toBe(true);
    const trigger = container.querySelector<HTMLButtonElement>('button.w-full');
    expect(trigger?.textContent).toContain('Acme');
    expect(trigger?.textContent).toContain('Member');
    expect(container.querySelector('.text-primary')).not.toBeNull();
  });
});

describe('MobileWorkspaceIndicator', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let container: HTMLElement;

  beforeEach(() => {
    mockOrganizations = [];
    mockCurrentOrganizationId = null;
    mockPersonalAccountDisabled = false;
    mockPathname = '/profile';
    mockToggleSidebar.mockReset();
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  async function render(props?: { initialOrganizationId?: string | null }, location?: string) {
    const dom = installDom(location);
    container = dom.container;
    cleanup = dom.cleanup;
    root = createRoot(container);
    await act(async () => {
      root?.render(createElement(MobileWorkspaceIndicator, props));
    });
    return container;
  }

  it('renders nothing until the user belongs to at least one organization', async () => {
    await render();

    expect(container.innerHTML).toBe('');
  });

  it('shows the active organization pill with a 44px touch target and opens the sidebar', async () => {
    mockOrganizations = organizations;
    mockCurrentOrganizationId = '00000000-0000-4000-8000-000000000001';
    await render();

    const button = container.querySelector<HTMLButtonElement>('button');
    expect(button?.getAttribute('aria-label')).toBe('Switch workspace, current workspace: Acme');
    expect(button?.textContent).toContain('Acme');
    expect(button?.className).toContain('min-h-11');
    expect(button?.parentElement?.className).toContain('md:hidden');
    expect(button?.className).toContain('focus-visible:ring');
    expect(button?.className).toContain('motion-reduce:transition-none');
    expect(
      button?.querySelector('[data-workspace-icon="organization"]')?.getAttribute('aria-hidden')
    ).toBe('true');

    act(() => button?.click());
    expect(mockToggleSidebar).toHaveBeenCalledTimes(1);
  });

  it('resolves inherited child organizations and personal scope', async () => {
    mockOrganizations = organizations;
    mockCurrentOrganizationId = '00000000-0000-4000-8000-000000000002';
    await render();
    expect(container.querySelector('button')?.getAttribute('aria-label')).toBe(
      'Switch workspace, current workspace: Acme Labs'
    );

    act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;

    mockCurrentOrganizationId = null;
    await render();
    expect(container.querySelector('button')?.getAttribute('aria-label')).toBe(
      'Switch workspace, current workspace: Personal'
    );
    expect(container.querySelector('[data-workspace-icon="personal"]')).not.toBeNull();
  });

  it('does not label an unresolved organization URL as Personal', async () => {
    mockOrganizations = organizations;
    mockCurrentOrganizationId = '00000000-0000-4000-8000-000000000099';
    await render();

    const button = container.querySelector<HTMLButtonElement>('button');
    expect(button?.getAttribute('aria-label')).toBe(
      'Switch workspace, current workspace: Organization'
    );
    expect(button?.textContent).toContain('Organization');
    expect(button?.textContent).not.toContain('Personal');
    expect(button?.querySelector('[data-workspace-icon="organization"]')).not.toBeNull();
  });

  it('uses the default organization on footer routes when the personal account is disabled', async () => {
    mockOrganizations = organizations;
    mockCurrentOrganizationId = null;
    mockPersonalAccountDisabled = true;
    mockPathname = '/profile';
    await render();

    const button = container.querySelector<HTMLButtonElement>('button');
    expect(button?.getAttribute('aria-label')).toBe('Switch workspace, current workspace: Acme');
    expect(button?.querySelector('[data-workspace-icon="organization"]')).not.toBeNull();
  });

  it('uses initialOrganizationId when rendering /_not-found without a browser location', async () => {
    mockOrganizations = organizations;
    mockCurrentOrganizationId = null;
    mockPathname = '/_not-found';

    const html = renderToStaticMarkup(
      createElement(MobileWorkspaceIndicator, {
        initialOrganizationId: organizations[0]?.organizationId,
      })
    );

    expect(html).toContain('Switch workspace, current workspace: Acme');
    expect(html).not.toContain('Personal');
  });

  it('resolves the current organization from the browser path after client-side navigation to a 404', async () => {
    mockOrganizations = organizations;
    mockCurrentOrganizationId = null;
    mockPathname = '/_not-found';

    await render(
      { initialOrganizationId: organizations[0]?.organizationId },
      `https://example.test/organizations/${organizations[0]?.inheritedChildren?.[0]?.organizationId}/missing`
    );

    const button = container.querySelector<HTMLButtonElement>('button');
    expect(button?.getAttribute('aria-label')).toBe(
      'Switch workspace, current workspace: Acme Labs'
    );
  });

  it('passes the organization fallback from AppTopbar to the workspace indicator', () => {
    mockOrganizations = organizations;
    mockCurrentOrganizationId = null;
    mockPathname = '/_not-found';

    const html = renderToStaticMarkup(
      createElement(
        PageTitleProvider,
        null,
        createElement(AppTopbar, {
          initialOrganizationId: organizations[0]?.organizationId,
        })
      )
    );

    expect(html).toContain('Switch workspace, current workspace: Acme');
    expect(html).not.toContain('Personal');
  });
});
