import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseSidebarStateCookie } from '@/components/ui/sidebar-cookie';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

let mockIsMobile = false;
let mockSheetContentFocusProps:
  | {
      onOpenAutoFocus?: () => void;
      onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
    }
  | undefined;

jest.mock('@/hooks/use-mobile', () => ({
  useIsMobile: () => mockIsMobile,
}));

jest.mock('@/components/ui/sheet', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const wrapper = ({ children }: { children?: ReactNode }) =>
    ReactActual.createElement('div', null, children);
  return {
    Sheet: ({ children }: { children?: ReactNode }) =>
      ReactActual.createElement(ReactActual.Fragment, null, children),
    SheetContent: ({
      children,
      onOpenAutoFocus,
      onCloseAutoFocus,
    }: {
      children?: ReactNode;
      onOpenAutoFocus?: () => void;
      onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
    }) => {
      mockSheetContentFocusProps = { onOpenAutoFocus, onCloseAutoFocus };
      return ReactActual.createElement('div', null, children);
    },
    SheetDescription: wrapper,
    SheetHeader: wrapper,
    SheetTitle: wrapper,
  };
});

jest.mock('next/navigation', () => ({
  usePathname: () => '/dashboard',
}));

jest.mock('next/link', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    __esModule: true,
    default: ({
      href,
      children,
      prefetch: _prefetch,
      ...props
    }: {
      href: string;
      children?: ReactNode;
      prefetch?: boolean;
      [key: string]: unknown;
    }) => ReactActual.createElement('a', { href, ...props }, children),
  };
});

describe('parseSidebarStateCookie', () => {
  it.each([
    { value: 'false', expected: false },
    { value: 'true', expected: true },
    { value: undefined, expected: true },
    { value: 'invalid', expected: true },
  ])('parses $value as $expected', ({ value, expected }) => {
    expect(parseSidebarStateCookie(value)).toBe(expected);
  });
});

describe('Sidebar section labels', () => {
  it('renders SidebarGroupLabel with the eyebrow token, muted foreground, reduced-motion fallback, and no conflicting text-xs class', async () => {
    const { SidebarGroupLabel } = await import('@/components/ui/sidebar');
    const html = renderToStaticMarkup(
      createElement(SidebarGroupLabel, { className: 'extra' }, 'Cloud')
    );

    expect(html).toContain('type-eyebrow');
    expect(html).toContain('text-muted-foreground');
    expect(html).toContain('motion-reduce:transition-none');
    expect(html).toContain('focus-visible:ring-2');
    expect(html).toContain('extra');
    expect(html).not.toContain('text-xs');
    expect(html).not.toContain('font-medium');
    expect(html).not.toContain('text-sidebar-foreground/70');
    expect(html).toContain('>Cloud<');
  });

  it('passes eyebrow styling without text-xs overrides from SidebarMenuList section headers', async () => {
    const { SidebarProvider } = await import('@/components/ui/sidebar');
    const { default: SidebarMenuList } = await import('@/app/(app)/components/SidebarMenuList');
    const html = renderToStaticMarkup(
      createElement(
        SidebarProvider,
        null,
        createElement(SidebarMenuList, {
          label: 'Account',
          items: [{ title: 'Billing', icon: () => null, url: '/billing' }],
        })
      )
    );

    const labelTag = html.match(/<div[^>]*data-slot="sidebar-group-label"[^>]*>/)?.[0] ?? '';
    expect(labelTag).toContain('type-eyebrow');
    expect(labelTag).toContain('text-muted-foreground');
    expect(labelTag).toContain('motion-reduce:transition-none');
    expect(labelTag).not.toContain('text-xs');
    expect(labelTag).not.toContain('font-medium');
    expect(html).not.toContain('text-xs font-medium');
    expect(html).toContain('>Account<');
    expect(html).toContain('href="/billing"');
  });
});

type LinkedomParseHtml = (html: string) => {
  window: typeof globalThis & {
    HTMLElement: typeof HTMLElement;
    Element: typeof Element;
    Node: typeof Node;
    Text: typeof Text;
    Comment: typeof Comment;
    DocumentFragment: typeof DocumentFragment;
    Document: typeof Document;
    SVGElement: typeof SVGElement;
    Event: typeof Event;
    CustomEvent: typeof CustomEvent;
    navigator: Navigator;
  };
  document: Document;
};

function installDom(): {
  container: HTMLElement;
  setActiveElement: (element: Element) => void;
  cleanup: () => void;
} {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { parseHTML } = requireFromNext('linkedom') as { parseHTML: LinkedomParseHtml };
  const { window, document } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const previous = {
    React: (globalThis as { React?: unknown }).React,
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    Text: globalThis.Text,
    Comment: globalThis.Comment,
    DocumentFragment: globalThis.DocumentFragment,
    Document: globalThis.Document,
    SVGElement: globalThis.SVGElement,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    navigator: globalThis.navigator,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    React,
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
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('React root missing');
  let activeElement: Element = document.body;
  const setActive = (element: Element) => {
    activeElement = element;
  };
  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get: () => activeElement,
  });
  Object.defineProperty(window.HTMLElement.prototype, 'focus', {
    configurable: true,
    value(this: Element) {
      setActive(this);
    },
  });
  return {
    container: container as unknown as HTMLElement,
    setActiveElement: (element: Element) => {
      activeElement = element;
    },
    cleanup: () => Object.assign(globalThis, previous),
  };
}

describe('Sidebar mobile focus return', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  beforeEach(() => {
    mockIsMobile = true;
    mockSheetContentFocusProps = undefined;
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
    mockIsMobile = false;
    mockSheetContentFocusProps = undefined;
  });

  it('restores focus to the connected opener and skips stale, detached, or body openers', async () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    const { createRoot } = await import('react-dom/client');
    const { Sidebar, SidebarProvider } = await import('@/components/ui/sidebar');
    await act(async () => {
      root = createRoot(dom.container);
      root.render(
        createElement(
          SidebarProvider,
          null,
          createElement(Sidebar, null, createElement('div', null, 'Navigation'))
        )
      );
    });

    const opener = document.createElement('button');
    const other = document.createElement('button');
    document.body.append(opener, other);

    opener.focus();
    act(() => mockSheetContentFocusProps?.onOpenAutoFocus?.());
    const restoreEvent = { preventDefault: jest.fn() };
    act(() => mockSheetContentFocusProps?.onCloseAutoFocus?.(restoreEvent));
    expect(restoreEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(opener);

    other.focus();
    const staleEvent = { preventDefault: jest.fn() };
    act(() => mockSheetContentFocusProps?.onCloseAutoFocus?.(staleEvent));
    expect(staleEvent.preventDefault).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(other);

    opener.focus();
    act(() => mockSheetContentFocusProps?.onOpenAutoFocus?.());
    opener.parentNode?.removeChild(opener);
    other.focus();
    const detachedEvent = { preventDefault: jest.fn() };
    act(() => mockSheetContentFocusProps?.onCloseAutoFocus?.(detachedEvent));
    expect(detachedEvent.preventDefault).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(other);

    (document.body as HTMLElement).focus();
    act(() => mockSheetContentFocusProps?.onOpenAutoFocus?.());
    const bodyEvent = { preventDefault: jest.fn() };
    act(() => mockSheetContentFocusProps?.onCloseAutoFocus?.(bodyEvent));
    expect(bodyEvent.preventDefault).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(document.body);
  });
});
