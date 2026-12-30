import React, { Suspense } from 'react';
import { collectElements } from '@/tests/helpers/react-tree.helper';
import { EventServiceProvider } from '@/contexts/EventServiceContext';
import { SidebarProvider } from '@/components/ui/sidebar';
import { PrefetchedOrganizations } from './components/PrefetchedOrganizations';
import AppLayout from './layout';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('next/headers', () => ({
  cookies: jest.fn(async () => ({ get: () => ({ value: 'true' }) })),
  headers: jest.fn(async () => ({ get: () => null })),
}));
jest.mock('@/lib/kfactory/runtime', () => ({ kfactoryEnabled: () => false }));
jest.mock('@/components/ui/sidebar-cookie', () => ({
  parseSidebarStateCookie: () => true,
  SIDEBAR_COOKIE_NAME: 'sidebar_state',
}));
jest.mock('@/lib/organizations/organization-pathname', () => ({
  extractOrganizationIdFromPathname: () => null,
}));
jest.mock('./components/PrefetchedOrganizations', () => ({
  PrefetchedOrganizations: jest.fn(() => {
    throw new Error('organization prefetch must not run while rendering the layout shell');
  }),
}));

const mockPrefetchedOrganizations = PrefetchedOrganizations as jest.Mock;
jest.mock('@/components/ui/sidebar', () => ({
  Sidebar: ({ children }: { children?: React.ReactNode }) => children,
  SidebarProvider: ({ children }: { children?: React.ReactNode }) => children,
  SidebarInset: ({ children }: { children?: React.ReactNode }) => children,
}));
jest.mock('@/contexts/RoleTestingContext', () => ({
  RoleTestingProvider: ({ children }: { children?: React.ReactNode }) => children,
}));
jest.mock('@/contexts/PageTitleContext', () => ({
  PageTitleProvider: ({ children }: { children?: React.ReactNode }) => children,
}));
jest.mock('@/contexts/EventServiceContext', () => ({
  EventServiceProvider: ({ children }: { children?: React.ReactNode }) => children,
}));
jest.mock('@/components/admin-omnibox/AdminOmnibox', () => ({ AdminOmnibox: () => null }));
jest.mock('@/components/AppShellSkipLink', () => ({ AppShellSkipLink: () => null }));
jest.mock('./components/AppSidebar', () => ({ default: () => null }));
jest.mock('./components/AppTopbar', () => ({ AppTopbar: () => null }));
jest.mock('./components/PlatformPresenceMount', () => ({ PlatformPresenceMount: () => null }));
jest.mock('@/components/LegacySessionDatabasePurge', () => ({
  LegacySessionDatabasePurge: () => null,
}));
jest.mock('@/components/WorktreeReviewDraftPurge', () => ({
  WorktreeReviewDraftPurge: () => null,
}));
jest.mock('@/components/CustomerSourceSurvey', () => ({ CustomerSourceSurvey: () => null }));
jest.mock('./components/MaintenanceBanner', () => ({ MaintenanceBanner: () => null }));

describe('authenticated app layout streaming', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('streams the prefetch boundary beside the shell without wrapping it', async () => {
    const page = React.createElement('div', { 'data-testid': 'route-page' }, 'route child');
    const tree = await AppLayout({ children: page });
    const elements = collectElements(tree);
    const shell = elements.find(element => element.type === SidebarProvider);
    const prefetched = elements.find(element => element.type === mockPrefetchedOrganizations);
    const prefetchSuspense = elements.find(
      element =>
        element.type === Suspense &&
        React.Children.toArray(element.props.children).some(
          child => React.isValidElement(child) && child.type === mockPrefetchedOrganizations
        )
    );
    const eventProvider = elements.find(element => element.type === EventServiceProvider);

    expect(shell).toBeDefined();
    expect(prefetched).toBeDefined();
    expect(prefetchSuspense).toBeDefined();
    expect(eventProvider).toBeDefined();

    const hasRoutePage = (children: React.ReactNode) =>
      collectElements(children).some(element => element.props['data-testid'] === 'route-page');

    // The prefetch boundary renders no children and never wraps the shell or page.
    expect(prefetched?.props.children).toBeUndefined();
    expect(collectElements(shell).some(child => child.type === mockPrefetchedOrganizations)).toBe(
      false
    );
    expect(hasRoutePage(prefetchSuspense)).toBe(false);
    expect(hasRoutePage(shell)).toBe(true);

    // The shell and the post-shell prefetch Suspense boundary are siblings.
    const siblings = React.Children.toArray(eventProvider!.props.children);
    const isPrefetchSuspense = (child: React.ReactNode) =>
      React.isValidElement<{ children?: React.ReactNode }>(child) &&
      child.type === Suspense &&
      React.Children.toArray(child.props.children).some(
        nested => React.isValidElement(nested) && nested.type === mockPrefetchedOrganizations
      );
    const shellIndex = siblings.findIndex(
      child => React.isValidElement(child) && child.type === SidebarProvider
    );
    const prefetchIndex = siblings.findIndex(isPrefetchSuspense);
    expect(shellIndex).toBeGreaterThanOrEqual(0);
    expect(prefetchIndex).toBeGreaterThan(shellIndex);

    // Rendering the layout never awaits user resolution or organization prefetching.
    expect(mockPrefetchedOrganizations).not.toHaveBeenCalled();
  });
});
