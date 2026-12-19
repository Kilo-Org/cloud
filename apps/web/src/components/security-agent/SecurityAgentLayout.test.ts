import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { PageTitleProvider, usePageTitle } from '@/contexts/PageTitleContext';
import type { SecurityAgentLayout as SecurityAgentLayoutComponent } from './SecurityAgentLayout';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type MockElementProps = Record<string, unknown> & { children?: React.ReactNode };

const mockElement = (tag: string, props: Record<string, unknown>, children?: React.ReactNode) =>
  createElement(tag, props as React.HTMLAttributes<HTMLElement>, children);

let mockPathname = '/security-agent/config';

type MockSecurityAgentState = {
  organizationId?: string;
  isOrg: boolean;
  canViewAuditReport: boolean;
  hasIntegration: boolean;
  hasPermission: boolean;
  integrationId?: string;
  isLoadingPermission: boolean;
  isLoadingConfig: boolean;
  isEnabled: boolean;
  hasConfig: boolean;
  reauthorizeUrl: string | null;
};

let mockSecurityAgentState: MockSecurityAgentState = {
  isOrg: false,
  canViewAuditReport: true,
  hasIntegration: true,
  hasPermission: true,
  integrationId: 'integration-1',
  isLoadingPermission: false,
  isLoadingConfig: false,
  isEnabled: true,
  hasConfig: true,
  reauthorizeUrl: null,
};

function configuredState(overrides: Partial<MockSecurityAgentState> = {}): MockSecurityAgentState {
  return {
    isOrg: false,
    canViewAuditReport: true,
    hasIntegration: true,
    hasPermission: true,
    integrationId: 'integration-1',
    isLoadingPermission: false,
    isLoadingConfig: false,
    isEnabled: true,
    hasConfig: true,
    reauthorizeUrl: null,
    ...overrides,
  };
}

jest.mock('next/navigation', () => ({
  usePathname: () => mockPathname,
}));
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href, ...props }: MockElementProps) =>
    mockElement('a', { href, ...props }, children),
}));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));
jest.mock('@tanstack/react-query', () => ({
  useMutation: () => ({ mutate: jest.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    githubApps: {
      refreshInstallation: {
        mutationOptions: (options: unknown) => options,
      },
    },
  }),
}));
jest.mock('@/components/security-agent/SecurityAgentContext', () => ({
  useSecurityAgent: () => mockSecurityAgentState,
}));
jest.mock('@/components/ui/sidebar', () => ({
  SidebarTrigger: (props: MockElementProps) =>
    mockElement(
      'button',
      { type: 'button', 'data-sidebar-trigger': 'true', ...props },
      'Toggle sidebar'
    ),
}));
jest.mock('@/components/ui/sheet', () => {
  const block =
    (tag: string) =>
    ({ children, ...props }: MockElementProps) =>
      mockElement(tag, props, children);
  return {
    Sheet: ({ children }: MockElementProps) => createElement(React.Fragment, null, children),
    SheetTrigger: ({ children }: MockElementProps) => createElement(React.Fragment, null, children),
    SheetContent: block('div'),
    SheetHeader: block('div'),
    SheetTitle: block('h2'),
    SheetDescription: block('p'),
  };
});
jest.mock('@/components/ui/alert', () => ({
  Alert: ({ children, variant: _variant, ...props }: MockElementProps) =>
    mockElement('div', { role: 'alert', ...props }, children),
  AlertTitle: ({ children, ...props }: MockElementProps) => mockElement('strong', props, children),
  AlertDescription: ({ children, ...props }: MockElementProps) =>
    mockElement('div', props, children),
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    asChild = false,
    variant: _variant,
    size: _size,
    ...props
  }: MockElementProps & { asChild?: boolean }) => {
    if (asChild && React.isValidElement<{ className?: string }>(children)) {
      const child = children as React.ReactElement<{ className?: string }>;
      return React.cloneElement(child, {
        ...props,
        className: [props.className, child.props.className].filter(Boolean).join(' '),
      } as React.HTMLAttributes<HTMLElement>);
    }
    return mockElement('button', { type: 'button', ...props }, children);
  },
}));

let SecurityAgentLayout!: typeof SecurityAgentLayoutComponent;

beforeAll(async () => {
  ({ SecurityAgentLayout } = await import('./SecurityAgentLayout'));
});

function TopbarVisibilityProbe() {
  const { hideTopbar } = usePageTitle();
  return createElement('div', { 'data-testid': 'topbar-state' }, hideTopbar ? 'hidden' : 'visible');
}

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
  // Save descriptors, not values: a global absent in node must be deleted, not left as undefined.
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

type Mounted = { root: Root; cleanup: () => void };

let mounted: Mounted | undefined;

async function mountLayout(): Promise<HTMLElement> {
  const dom = installDom();
  const root = createRoot(dom.container);
  const entry: Mounted = {
    root,
    cleanup: () => {
      act(() => root.unmount());
      dom.cleanup();
    },
  };
  mounted = entry;

  await act(async () => {
    root.render(
      createElement(
        PageTitleProvider,
        null,
        createElement(
          SecurityAgentLayout,
          null,
          createElement('div', { 'data-testid': 'page-body' }, 'Page body')
        ),
        createElement(TopbarVisibilityProbe)
      )
    );
    await Promise.resolve();
  });

  return dom.container;
}

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
});

describe('SecurityAgentLayout', () => {
  beforeEach(() => {
    mockPathname = '/security-agent/config';
    mockSecurityAgentState = configuredState();
  });

  it.each([
    {
      label: 'personal',
      pathname: '/security-agent/config',
      state: configuredState(),
    },
    {
      label: 'organization',
      pathname: '/organizations/org-1/security-agent/config',
      state: configuredState({ organizationId: 'org-1', isOrg: true }),
    },
  ])(
    'keeps the shared topbar visible and aligns header, tabs, and content for $label routes',
    async ({ pathname, state }) => {
      mockPathname = pathname;
      mockSecurityAgentState = state;

      const container = await mountLayout();

      expect(container.querySelector('[data-testid="topbar-state"]')?.textContent).toBe('visible');
      expect(container.querySelector('[data-sidebar-trigger]')).toBeNull();

      const header = container.querySelector('header');
      const nav = container.querySelector('nav[aria-label="Security Agent"]');
      const content = container.querySelector('[data-testid="page-body"]')?.parentElement;

      expect(header).not.toBeNull();
      expect(nav).not.toBeNull();
      expect(content).not.toBeNull();

      const headerContainer = header!.firstElementChild!;
      const tabContainer = nav!.firstElementChild!;
      for (const region of [headerContainer, tabContainer, content!]) {
        const classes = (region.getAttribute('class') ?? '').split(/\s+/);
        expect(classes).toEqual(
          expect.arrayContaining(['m-auto', 'w-full', 'max-w-[1140px]', 'px-4', 'md:px-6'])
        );
      }

      const subtitle = Array.from(header!.querySelectorAll('p')).find(candidate =>
        candidate.textContent?.includes('Monitor and manage Security Findings')
      );
      expect(subtitle).toBeDefined();
      expect(subtitle!.className).not.toContain('md:whitespace-nowrap');

      expect(tabContainer.className).toContain('gap-6');
      const tabs = Array.from(tabContainer.querySelectorAll('a'));
      expect(tabs.length).toBeGreaterThan(0);
      for (const tab of tabs) {
        expect(tab.className).toContain('px-0');
        expect(tab.className).toContain('min-h-control-touch');
        expect(tab.className).toContain('focus-visible:ring-2');
      }
      const activeTab = tabs.find(tab => tab.getAttribute('aria-current') === 'page');
      expect(activeTab?.textContent).toContain('Settings');
    }
  );

  it('keeps permission recovery actions aligned inside the shared content container', async () => {
    const reauthorizeUrl = 'https://github.com/apps/kilo/installations/new';
    mockSecurityAgentState = configuredState({
      hasPermission: false,
      reauthorizeUrl,
    });

    const container = await mountLayout();

    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('Additional permissions required');

    const reauthorizeLink = Array.from(alert!.querySelectorAll('a')).find(link =>
      link.textContent?.includes('Re-authorize GitHub App')
    );
    expect(reauthorizeLink?.getAttribute('href')).toBe(reauthorizeUrl);

    const refreshButton = Array.from(alert!.querySelectorAll('button')).find(button =>
      button.textContent?.includes('Refresh permissions')
    );
    expect(refreshButton).toBeDefined();

    const content = container.querySelector('[data-testid="page-body"]')?.parentElement;
    expect(content?.contains(alert)).toBe(true);
  });
});
