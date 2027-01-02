import React from 'react';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

export type ElementProps = {
  children?: React.ReactNode;
  resolvedAuth?: unknown;
} & Record<string, unknown>;
export type Element = React.ReactElement<ElementProps>;

type Auth = { user: { id: string } };

type CloudAgentLayoutMocks = {
  getServerComponentUserOrRedirect: {
    mockResolvedValue(value: { auth: Auth; user: Auth['user'] }): unknown;
  };
  readSidebarPreferences: {
    mockResolvedValue(value: unknown): unknown;
  };
  createTRPCContext: {
    mockResolvedValue(value: unknown): unknown;
  };
};

type CloudAgentLayoutComponent<P extends { children: React.ReactNode }> = (
  props: P
) => Promise<React.ReactNode>;

export function childNodes(node: React.ReactNode): React.ReactNode[] {
  if (Array.isArray(node)) return node.flatMap(childNodes);
  return node == null ? [] : [node];
}

export function collectElements(node: React.ReactNode): Element[] {
  if (!React.isValidElement<ElementProps>(node)) return [];
  return [node, ...childNodes(node.props.children).flatMap(collectElements)];
}

export function suspenseContaining(elements: Element[], target: Element): Element | undefined {
  return elements.find(
    element =>
      element.type === React.Suspense && childNodes(element.props.children).includes(target)
  );
}

export function describeCloudAgentLayout<P extends { children: React.ReactNode }>(
  name: string,
  options: {
    loadLayout: () => Promise<CloudAgentLayoutComponent<P>>;
    layoutProps: (children: React.ReactNode) => P;
    mocks: CloudAgentLayoutMocks;
  }
) {
  const { loadLayout, layoutProps, mocks } = options;

  describe(name, () => {
    beforeEach(() => {
      jest.clearAllMocks();
      mocks.getServerComponentUserOrRedirect.mockResolvedValue({
        auth: { user: { id: 'user-1' } },
        user: { id: 'user-1' },
      });
      mocks.readSidebarPreferences.mockResolvedValue(null);
      mocks.createTRPCContext.mockResolvedValue({});
    });

    it('resolves request auth once and forwards it to the prefetched sidebar', async () => {
      const { PrefetchedCloudSidebar } =
        await import('@/components/cloud-agent-next/server/PrefetchedCloudSidebar');
      const Layout = await loadLayout();
      const tree = await Layout(layoutProps(null));

      expect(mocks.getServerComponentUserOrRedirect).toHaveBeenCalledTimes(1);
      const sidebar = collectElements(tree).find(
        element => element.type === PrefetchedCloudSidebar
      );
      if (!sidebar) throw new Error('missing PrefetchedCloudSidebar');
      expect(sidebar.props.resolvedAuth).toEqual({ user: { id: 'user-1' } });

      await (sidebar.type as unknown as (props: ElementProps) => Promise<React.ReactNode>)(
        sidebar.props
      );

      expect(mocks.createTRPCContext).toHaveBeenCalledWith({
        resolvedAuth: sidebar.props.resolvedAuth,
      });
      expect(mocks.getServerComponentUserOrRedirect).toHaveBeenCalledTimes(1);
    });

    it('isolates sidebar prefetch in its own Suspense boundary beside the sidebar layout', async () => {
      const { PrefetchedCloudSidebar } =
        await import('@/components/cloud-agent-next/server/PrefetchedCloudSidebar');
      const { CloudSidebarLayout } =
        await import('@/components/cloud-agent-next/CloudSidebarLayout');
      const Layout = await loadLayout();
      const child = React.createElement('div', null, 'route');
      const tree = await Layout(layoutProps(child));

      const elements = collectElements(tree);
      const sidebar = elements.find(element => element.type === PrefetchedCloudSidebar);
      const sidebarLayout = elements.find(element => element.type === CloudSidebarLayout);
      if (!sidebar || !sidebarLayout) throw new Error('missing cloud sidebar elements');

      expect(sidebar.props.children).toBeUndefined();
      expect(sidebarLayout.props.children).toBe(child);
      const sidebarBoundary = suspenseContaining(elements, sidebar);
      const layoutBoundary = suspenseContaining(elements, sidebarLayout);
      if (!sidebarBoundary || !layoutBoundary) throw new Error('missing Suspense boundaries');
      expect(sidebarBoundary).not.toBe(layoutBoundary);
      expect(elements.indexOf(layoutBoundary)).toBeLessThan(elements.indexOf(sidebarBoundary));
    });
  });
}
