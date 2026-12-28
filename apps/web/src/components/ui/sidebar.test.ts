import { describe, expect, it, jest } from '@jest/globals';
import React, { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseSidebarStateCookie } from '@/components/ui/sidebar-cookie';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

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
