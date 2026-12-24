import React, { Suspense, type ReactElement, type ReactNode } from 'react';

const mockGetUserFromAuthOrRedirect = jest.fn();
const mockReadSidebarPreferences = jest.fn();
const mockSidebarUpdatedSince = jest.fn();

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuthOrRedirect: (...args: unknown[]) => mockGetUserFromAuthOrRedirect(...args),
}));
jest.mock('@/components/cloud-agent-next/server/read-sidebar-preferences', () => ({
  readSidebarPreferences: (...args: unknown[]) => mockReadSidebarPreferences(...args),
}));
jest.mock('@/components/cloud-agent-next/hooks/sidebar-queries', () => ({
  sidebarUpdatedSince: (...args: unknown[]) => mockSidebarUpdatedSince(...args),
}));
jest.mock('@/components/cloud-agent-next/CloudAgentProvider', () => ({
  CloudAgentProvider: 'cloud-agent-provider',
}));
jest.mock('@/components/cloud-agent-next/CloudSidebarLayout', () => ({
  CloudSidebarLayout: 'cloud-sidebar-layout',
}));
jest.mock('@/components/cloud-agent-next/server/PrefetchedCloudSidebar', () => ({
  PrefetchedCloudSidebar: 'prefetched-cloud-sidebar',
}));

type ElementProps = {
  children?: ReactNode;
  fallback?: ReactNode;
  [key: string]: unknown;
};
type Element = ReactElement<ElementProps>;

function walk(
  node: ReactNode,
  visit: (element: Element, ancestors: Element[]) => void,
  ancestors: Element[] = []
): void {
  if (Array.isArray(node)) {
    node.forEach(child => walk(child, visit, ancestors));
    return;
  }
  if (!React.isValidElement<ElementProps>(node)) return;
  visit(node, ancestors);
  walk(node.props.children, visit, [...ancestors, node]);
}

function findElements(root: ReactNode, predicate: (element: Element) => boolean): Element[] {
  const matches: Element[] = [];
  walk(root, element => {
    if (predicate(element)) matches.push(element);
  });
  return matches;
}

/**
 * Walks only what can render while the async sidebar prefetch is pending:
 * children passed to PrefetchedCloudSidebar are gated behind its promise.
 */
function routeContentAncestors(root: ReactNode, ancestors: Element[] = []): Element[] | null {
  if (Array.isArray(root)) {
    for (const child of root) {
      const found = routeContentAncestors(child, ancestors);
      if (found) return found;
    }
    return null;
  }
  if (!React.isValidElement<ElementProps>(root)) return null;
  if (root.type === 'prefetched-cloud-sidebar') return null;
  if (root.type === 'route-content') return [...ancestors, root];
  return routeContentAncestors(root.props.children, [...ancestors, root]);
}

describe('OrgCloudAgentLayout', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetUserFromAuthOrRedirect.mockResolvedValue({ id: 'synthetic-user' });
    mockReadSidebarPreferences.mockResolvedValue(null);
    mockSidebarUpdatedSince.mockReturnValue('2026-11-01T00:00:00.000Z');
  });

  it('streams organization child routes while the sidebar prefetch is still pending', async () => {
    const { default: OrgCloudAgentLayout } = await import('./layout');
    const routeContent = React.createElement('route-content');
    const tree = await OrgCloudAgentLayout({
      children: routeContent,
      params: Promise.resolve({ id: 'synthetic-org' }),
    });

    const ancestors = routeContentAncestors(tree);
    expect(ancestors).not.toBeNull();
    expect(ancestors?.some(element => element.type === 'cloud-sidebar-layout')).toBe(true);

    const [prefetch] = findElements(tree, element => element.type === 'prefetched-cloud-sidebar');
    expect(prefetch).toBeDefined();
    expect(prefetch.props.children).toBeUndefined();
    expect(prefetch.props).toMatchObject({
      userId: 'synthetic-user',
      organizationId: 'synthetic-org',
      updatedSince: '2026-11-01T00:00:00.000Z',
      preferences: null,
    });

    const prefetchAncestorChains: Element[][] = [];
    walk(tree, (element, ancestors) => {
      if (element === prefetch) prefetchAncestorChains.push(ancestors);
    });
    const prefetchParent = prefetchAncestorChains[0]?.at(-1);
    expect(prefetchParent?.type).toBe(Suspense);
    expect(prefetchParent?.props.fallback).toBeNull();

    const [sidebarLayout] = findElements(tree, element => element.type === 'cloud-sidebar-layout');
    expect(sidebarLayout?.props).toMatchObject({
      currentUserId: 'synthetic-user',
      organizationId: 'synthetic-org',
      sidebarUpdatedSince: '2026-11-01T00:00:00.000Z',
      sidebarPreferences: null,
    });
  });
});
