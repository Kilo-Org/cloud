import { describe, expect, it, jest } from '@jest/globals';
import React, { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseSidebarOpenCookie, serializeSidebarOpenCookie } from './sidebar-state';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('next/navigation', () => ({
  usePathname: () => '/dashboard',
}));

jest.mock('next/headers', () => ({ cookies: jest.fn() }));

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

describe('sidebar_state cookie contract', () => {
  it('parses persisted open state and defaults to open for missing or unrecognized values', () => {
    expect(parseSidebarOpenCookie('true')).toBe(true);
    expect(parseSidebarOpenCookie('false')).toBe(false);
    expect(parseSidebarOpenCookie(undefined)).toBe(true);
    expect(parseSidebarOpenCookie('')).toBe(true);
    expect(parseSidebarOpenCookie('0')).toBe(true);
  });

  it('serializes the cookie with the canonical name, path, and max-age', () => {
    expect(serializeSidebarOpenCookie(false)).toBe('sidebar_state=false; path=/; max-age=604800');
    expect(serializeSidebarOpenCookie(true)).toBe('sidebar_state=true; path=/; max-age=604800');
  });

  it('reads the default open state from the server cookie store', async () => {
    type CookieStore = { get: (name: string) => { value: string } | undefined };
    const mockCookies = (
      jest.requireMock('next/headers') as { cookies: jest.Mock<() => Promise<CookieStore>> }
    ).cookies;
    const { getSidebarDefaultOpen } = await import('@/components/ui/sidebar-state.server');

    mockCookies.mockResolvedValueOnce({
      get: (name: string) => (name === 'sidebar_state' ? { value: 'false' } : undefined),
    });
    await expect(getSidebarDefaultOpen()).resolves.toBe(false);

    mockCookies.mockResolvedValueOnce({
      get: () => undefined,
    });
    await expect(getSidebarDefaultOpen()).resolves.toBe(true);

    mockCookies.mockResolvedValueOnce({
      get: (name: string) => (name === 'sidebar_state' ? { value: 'unexpected' } : undefined),
    });
    await expect(getSidebarDefaultOpen()).resolves.toBe(true);
  });

  it('renders SidebarProvider initial state from defaultOpen', async () => {
    const { SidebarProvider, useSidebar } = await import('@/components/ui/sidebar');

    function Probe() {
      const { state } = useSidebar();
      return createElement('span', null, state);
    }

    const collapsed = renderToStaticMarkup(
      createElement(SidebarProvider, { defaultOpen: false }, createElement(Probe))
    );
    expect(collapsed).toContain('>collapsed<');

    const expanded = renderToStaticMarkup(
      createElement(SidebarProvider, { defaultOpen: true }, createElement(Probe))
    );
    expect(expanded).toContain('>expanded<');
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
