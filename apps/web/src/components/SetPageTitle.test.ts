import React, { act, createElement, useEffect, useState, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { PageTitleProvider, usePageTitle } from '@/contexts/PageTitleContext';
import { SetPageTitle } from './SetPageTitle';
import type { AppTopbar as AppTopbarComponent } from '@/app/(app)/components/AppTopbar';

const requireFromTest = createRequire(__filename);
const reactDomPackage = requireFromTest.resolve('react-dom/package.json');
const { createRoot } = requireFromTest(join(dirname(reactDomPackage), 'client.js')) as {
  createRoot: (container: Element) => Root;
};

Object.assign(globalThis, { React });

jest.mock('@/components/ui/sidebar', () => ({
  SidebarTrigger: () => createElement('button', { 'aria-label': 'Toggle sidebar' }),
  useSidebar: () => ({ toggleSidebar: () => {} }),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      listSidebar: { queryOptions: () => ({ queryKey: ['organizations', 'listSidebar'] }) },
    },
  }),
  useRawTRPCClient: () => ({ kfactory: { uiAccess: { query: jest.fn() } } }),
}));
jest.mock('@tanstack/react-query', () => ({
  QueryClientContext: React.createContext(undefined),
  useQuery: () => ({ data: [] }),
}));
jest.mock('next/navigation', () => ({
  usePathname: () => '/profile',
}));
jest.mock('@/hooks/useUrlOrganizationId', () => ({
  useUrlOrganizationId: () => null,
}));
jest.mock('@/hooks/useUser', () => ({
  useUser: () => ({ data: {} }),
}));

let AppTopbar: typeof AppTopbarComponent;

function Actions() {
  const { setActions } = usePageTitle();
  useEffect(() => {
    setActions(createElement('button', null, 'Settings'));
    return () => setActions(null);
  }, [setActions]);
  return null;
}

function createTitleProbe() {
  const renders = { count: 0 };
  const contexts: Array<ReturnType<typeof usePageTitle>> = [];
  const Probe = React.memo(function TitleProbe() {
    const context = usePageTitle();
    renders.count++;
    contexts.push(context);
    return null;
  });
  return {
    Probe,
    renders,
    contexts,
    latest: () => contexts[contexts.length - 1],
  };
}

function expectElement(node: ReactNode) {
  if (!React.isValidElement<Record<string, unknown>>(node)) {
    throw new Error('Expected a React element');
  }
  return node;
}

function Surface({ subtitle, registered = true }: { subtitle?: ReactNode; registered?: boolean }) {
  return createElement(
    PageTitleProvider,
    null,
    createElement(AppTopbar),
    createElement(Actions),
    registered
      ? createElement(
          SetPageTitle,
          {
            title: 'Authentication fix',
            icon: createElement('span', { 'data-icon': true }, 'Icon'),
            subtitle,
          },
          createElement('button', null, 'Cost $0.42')
        )
      : null
  );
}

describe('page title subtitle', () => {
  let root: Root;
  let container: HTMLElement;
  let previous: { window: Window; document: Document; IS_REACT_ACT_ENVIRONMENT: unknown };

  beforeAll(async () => {
    ({ AppTopbar } = await import('@/app/(app)/components/AppTopbar'));
  });

  beforeEach(() => {
    const requireFromHere = createRequire(__filename);
    const { parseHTML } = requireFromHere(
      '../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
    ) as { parseHTML: (html: string) => { window: Window; document: Document } };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    previous = {
      window: globalThis.window,
      document: globalThis.document,
      IS_REACT_ACT_ENVIRONMENT: Reflect.get(globalThis, 'IS_REACT_ACT_ENVIRONMENT'),
    };
    Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
    const element = document.getElementById('root');
    if (!element) throw new Error('Missing page title test root');
    container = element;
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    Object.assign(globalThis, previous);
  });

  it('preserves the single-line header, icon, cost, and actions without a subtitle', () => {
    act(() => root.render(createElement(Surface)));

    expect(container.querySelector('header')?.className).toContain('h-14');
    expect(container.textContent).toContain('Authentication fix');
    expect(container.querySelector('[data-icon]')).not.toBeNull();
    expect(container.textContent).toContain('Cost $0.42');
    expect(container.textContent).toContain('Settings');
    expect(container.querySelector('a')).toBeNull();
  });

  it('renders a subtitle beneath, not within, the title breadcrumb and preserves controls', () => {
    act(() =>
      root.render(
        createElement(Surface, {
          subtitle: createElement('a', { href: '/cloud/chat?sessionId=ses_parent' }, 'View parent'),
        })
      )
    );

    const link = container.querySelector('a');
    expect(link?.getAttribute('href')).toBe('/cloud/chat?sessionId=ses_parent');
    expect(link?.closest('nav')).toBeNull();
    expect(link?.parentElement?.previousElementSibling?.tagName).toBe('NAV');
    expect(container.textContent).toContain('Cost $0.42');
    expect(container.textContent).toContain('Settings');
  });

  it('updates and clears subtitles without removing independently registered actions', () => {
    act(() => root.render(createElement(Surface, { subtitle: 'First parent' })));
    act(() => root.render(createElement(Surface, { subtitle: 'Second parent' })));
    expect(container.textContent).not.toContain('First parent');
    expect(container.textContent).toContain('Second parent');

    act(() => root.render(createElement(Surface)));
    expect(container.textContent).not.toContain('Second parent');

    act(() => root.render(createElement(Surface, { subtitle: 'Last parent' })));
    act(() => root.render(createElement(Surface, { registered: false })));
    expect(container.textContent).not.toContain('Last parent');
    expect(container.textContent).not.toContain('Authentication fix');
    expect(container.textContent).not.toContain('Cost $0.42');
    expect(container.textContent).toContain('Settings');
  });

  it('does not update context for structurally equivalent inline ReactNode props', () => {
    const probe = createTitleProbe();
    let rerenderPage = () => {};
    function Page() {
      const [, setTick] = useState(0);
      rerenderPage = () => setTick(tick => tick + 1);
      return createElement(
        SetPageTitle,
        {
          title: 'Authentication fix',
          subtitle: createElement('a', { href: '/cloud/chat?sessionId=ses_parent' }, 'View parent'),
          icon: createElement('span', { 'data-icon': true }, 'Icon'),
        },
        createElement('button', { type: 'button' }, 'Cost $0.42')
      );
    }

    act(() =>
      root.render(
        createElement(PageTitleProvider, null, createElement(probe.Probe), createElement(Page))
      )
    );
    const initialRenders = probe.renders.count;
    expect(expectElement(probe.latest().subtitle).props.children).toBe('View parent');
    expect(expectElement(probe.latest().extras).props.children).toBe('Cost $0.42');

    act(() => rerenderPage());
    act(() => rerenderPage());

    expect(probe.renders.count).toBe(initialRenders);
    expect(expectElement(probe.latest().subtitle).props.children).toBe('View parent');
    expect(expectElement(probe.latest().extras).props.children).toBe('Cost $0.42');
  });

  it('updates when ReactNode structure or handler identity changes', () => {
    const probe = createTitleProbe();
    const firstHandler = jest.fn();
    const secondHandler = jest.fn();
    type Variant = 'base' | 'prop' | 'type' | 'key' | 'text' | 'handler';
    let setVariant: (variant: Variant) => void = () => {};

    function Page() {
      const [variant, setVariantState] = useState<Variant>('base');
      setVariant = setVariantState;
      const subtitle =
        variant === 'prop'
          ? createElement('span', { key: 'first', className: 'changed' }, 'Same')
          : variant === 'type'
            ? createElement('strong', { key: 'first' }, 'Same')
            : variant === 'key'
              ? createElement('span', { key: 'second' }, 'Same')
              : variant === 'text'
                ? createElement('span', { key: 'first' }, 'Different')
                : createElement('span', { key: 'first' }, 'Same');
      const child = createElement(
        'button',
        { type: 'button', onClick: variant === 'handler' ? secondHandler : firstHandler },
        'Action'
      );
      return createElement(SetPageTitle, { title: 'Authentication fix', subtitle }, child);
    }

    act(() =>
      root.render(
        createElement(PageTitleProvider, null, createElement(probe.Probe), createElement(Page))
      )
    );

    for (const variant of ['prop', 'type', 'key', 'text', 'handler'] as const) {
      act(() => setVariant('base'));
      const rendersBefore = probe.renders.count;
      act(() => setVariant(variant));
      expect(probe.renders.count).toBeGreaterThan(rendersBefore);
      if (variant === 'prop') {
        expect(expectElement(probe.latest().subtitle).props.className).toBe('changed');
      } else if (variant === 'type') {
        expect(expectElement(probe.latest().subtitle).type).toBe('strong');
      } else if (variant === 'key') {
        expect(expectElement(probe.latest().subtitle).key).toBe('second');
      } else if (variant === 'text') {
        expect(expectElement(probe.latest().subtitle).props.children).toBe('Different');
      } else {
        const extras = expectElement(probe.latest().extras);
        expect(extras.props.onClick).toBe(secondHandler);
        (extras.props.onClick as () => void)();
        expect(secondHandler).toHaveBeenCalledTimes(1);
      }
    }
  });

  it('updates changed fields once without clearing them to null', () => {
    const probe = createTitleProbe();
    let setSubtitleValue: (value: ReactNode) => void = () => {};
    function Page() {
      const [subtitle, setSubtitleState] = useState<ReactNode>('First');
      setSubtitleValue = setSubtitleState;
      return createElement(
        SetPageTitle,
        {
          title: 'Authentication fix',
          subtitle,
          icon: createElement('span', { 'data-icon': true }, 'Icon'),
        },
        createElement('button', { type: 'button' }, 'Cost $0.42')
      );
    }

    act(() =>
      root.render(
        createElement(PageTitleProvider, null, createElement(probe.Probe), createElement(Page))
      )
    );
    const before = probe.contexts.length;
    act(() => setSubtitleValue('Second'));
    const updates = probe.contexts.slice(before);

    expect(updates.length).toBe(1);
    expect(updates.every(context => context.subtitle !== null)).toBe(true);
    expect(probe.latest().subtitle).toBe('Second');
    expect(probe.latest().icon).not.toBeNull();
    expect(probe.latest().extras).not.toBeNull();
  });

  it('clears title fields on unmount without clearing independent actions', () => {
    const probe = createTitleProbe();
    let setRegistered: (registered: boolean) => void = () => {};
    function Page() {
      const [registered, setRegisteredState] = useState(true);
      setRegistered = setRegisteredState;
      return registered
        ? createElement(
            SetPageTitle,
            {
              title: 'Authentication fix',
              subtitle: 'Parent',
              icon: createElement('span', { 'data-icon': true }, 'Icon'),
            },
            createElement('button', { type: 'button' }, 'Cost $0.42')
          )
        : null;
    }

    act(() =>
      root.render(
        createElement(
          PageTitleProvider,
          null,
          createElement(probe.Probe),
          createElement(Actions),
          createElement(Page)
        )
      )
    );
    const actions = probe.latest().actions;
    expect(actions).not.toBeNull();
    expect(probe.latest().title).toBe('Authentication fix');

    act(() => setRegistered(false));
    const after = probe.latest();
    expect(after.title).toBe('');
    expect(after.subtitle).toBeNull();
    expect(after.icon).toBeNull();
    expect(after.extras).toBeNull();
    expect(after.actions).toBe(actions);
  });
});
