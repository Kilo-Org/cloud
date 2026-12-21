import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AppSidebarView } from './AppSidebar';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

let mockPathname = '/admin';

const mockUseAdminPermissions = jest.fn<() => Record<string, boolean>>();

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
      prefetch: _prefetch,
      ...rest
    }: {
      href: string;
      children?: React.ReactNode;
      prefetch?: boolean;
      [key: string]: unknown;
    }) => ReactActual.createElement('a', { href, ...rest }, children),
  };
});

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: { pendingCount: 0 } }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      disputes: {
        summary: {
          queryOptions: () => ({}),
        },
      },
    },
  }),
}));

jest.mock('@/app/admin/useAdminPermissions', () => ({
  useAdminPermissions: () => mockUseAdminPermissions(),
}));

jest.mock('@/components/ui/sidebar', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const PassThrough = ({ children }: { children?: React.ReactNode }) =>
    ReactActual.createElement(ReactActual.Fragment, null, children);
  const Sidebar = ({ children }: { children?: React.ReactNode }) =>
    ReactActual.createElement('div', { 'data-testid': 'admin-sidebar' }, children);
  return {
    Sidebar,
    SidebarContent: PassThrough,
    SidebarFooter: PassThrough,
    SidebarGroup: PassThrough,
    SidebarGroupContent: PassThrough,
    SidebarGroupLabel: PassThrough,
    SidebarHeader: PassThrough,
    SidebarMenu: PassThrough,
    SidebarMenuBadge: PassThrough,
    SidebarMenuButton: PassThrough,
    SidebarMenuItem: PassThrough,
    SidebarRail: () => null,
  };
});

const defaultPermissions = {
  isPermissionResolved: true,
  isSuperadmin: false,
  canViewSessions: false,
  canManageCredits: false,
  canExportApiRequestLogs: false,
  canUseInternalReadProxy: false,
  isError: false,
};

async function renderView(props: Partial<React.ComponentProps<typeof AppSidebarView>>) {
  const { AppSidebarView: View } = await import('./AppSidebar');
  return renderToStaticMarkup(
    React.createElement(View, {
      pathname: mockPathname,
      ...props,
      children: null,
    })
  );
}

function signingKeysAnchor(html: string): string | undefined {
  return html.match(/<a[^>]*href="\/admin\/signing-keys"[^>]*>/)?.[0];
}

describe('AppSidebar signing keys superadmin gating', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPathname = '/admin';
    mockUseAdminPermissions.mockReturnValue(defaultPermissions);
  });

  it('hides the Signing Keys entry by default when isSuperadmin is omitted', async () => {
    const html = await renderView({
      canViewSessions: true,
      canUseInternalReadProxy: true,
    });

    expect(html).not.toContain('Signing Keys');
    expect(html).not.toContain('/admin/signing-keys');
  });

  it('hides Signing Keys for non-superadmins with other permissions', async () => {
    const html = await renderView({
      isSuperadmin: false,
      canViewSessions: true,
      canUseInternalReadProxy: true,
    });

    expect(html).not.toContain('Signing Keys');
    expect(signingKeysAnchor(html)).toBeUndefined();
  });

  it('shows the Signing Keys entry for superadmins', async () => {
    const html = await renderView({ isSuperadmin: true });

    expect(html).toContain('Signing Keys');
    expect(signingKeysAnchor(html)).toContain('href="/admin/signing-keys"');
    expect(signingKeysAnchor(html)).not.toContain('aria-current="page"');
  });

  it('marks Signing Keys active when it is the current route', async () => {
    mockPathname = '/admin/signing-keys';
    const html = await renderView({ isSuperadmin: true, pathname: mockPathname });

    expect(signingKeysAnchor(html)).toContain('aria-current="page"');
  });

  it('forwards isSuperadmin from useAdminPermissions to AppSidebarView', async () => {
    const { AppSidebar } = await import('./AppSidebar');

    mockUseAdminPermissions.mockReturnValue({ ...defaultPermissions, isSuperadmin: false });
    const nonSuperadminHtml = renderToStaticMarkup(
      React.createElement(AppSidebar, { children: null })
    );
    expect(signingKeysAnchor(nonSuperadminHtml)).toBeUndefined();

    mockUseAdminPermissions.mockReturnValue({ ...defaultPermissions, isSuperadmin: true });
    const superadminHtml = renderToStaticMarkup(
      React.createElement(AppSidebar, { children: null })
    );
    expect(signingKeysAnchor(superadminHtml)).toContain('href="/admin/signing-keys"');
  });
});
