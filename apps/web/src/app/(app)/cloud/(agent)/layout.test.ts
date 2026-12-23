import React from 'react';
import { PassThrough } from 'node:stream';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type * as ReactQuery from '@tanstack/react-query';
import { renderToPipeableStream } from 'react-dom/server';

Object.assign(globalThis, { React });

const mockGetUserFromAuthOrRedirect = jest.fn();
let mockSidebarGate: { promise: Promise<void>; resolve: () => void };
let mockSidebarSuspendedOnce = false;
let mockSidebarPending = false;
let mockSidebarProps: { children?: React.ReactNode } | undefined;

function deferredNever(): Promise<never> {
  return new Promise<never>(() => undefined);
}

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuthOrRedirect: () => mockGetUserFromAuthOrRedirect(),
}));
jest.mock('@/components/cloud-agent-next/server/read-sidebar-preferences', () => ({
  readSidebarPreferences: async () => null,
}));
jest.mock('@/components/cloud-agent-next/hooks/sidebar-queries', () => ({
  sidebarUpdatedSince: () => '2026-11-01T00:00:00.000Z',
}));
jest.mock('@/components/cloud-agent-next/CloudAgentProvider', () => ({
  CloudAgentProvider: ({ children }: { children: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children),
}));
jest.mock('@/components/cloud-agent-next/server/PrefetchedCloudSidebar', () => {
  const realReact = jest.requireActual<typeof React>('react');
  const { HydrationBoundary, QueryClient, dehydrate } =
    jest.requireActual<typeof ReactQuery>('@tanstack/react-query');
  const prefetchClient = new QueryClient();
  prefetchClient.setQueryData(['prefetched-sidebar'], { rows: ['prefetched sidebar row'] });
  const state = dehydrate(prefetchClient);

  return {
    PrefetchedCloudSidebar: (props: { children?: React.ReactNode }) => {
      mockSidebarProps = props;
      if (mockSidebarPending) throw deferredNever();
      // A real async server component suspends on its first render even when
      // the prefetched data is already available.
      if (!mockSidebarSuspendedOnce) {
        mockSidebarSuspendedOnce = true;
        throw mockSidebarGate.promise;
      }
      return realReact.createElement(HydrationBoundary, { state }, props.children);
    },
  };
});
jest.mock('@/components/cloud-agent-next/CloudSidebarLayout', () => {
  const realReact = jest.requireActual<typeof React>('react');
  const { useQueryClient } = jest.requireActual<typeof ReactQuery>('@tanstack/react-query');

  return {
    CloudSidebarLayout: ({
      children,
      sidebar,
    }: {
      children: React.ReactNode;
      sidebar: React.ReactNode;
    }) =>
      realReact.createElement(
        'div',
        { 'data-testid': 'layout' },
        realReact.createElement(
          realReact.Suspense,
          {
            fallback: realReact.createElement('div', { 'data-testid': 'sidebar-fallback' }),
          },
          sidebar
        ),
        children
      ),
    CloudSidebar: () => {
      const queryClient = useQueryClient();
      const prefetched = queryClient.getQueryData<{ rows: string[] }>(['prefetched-sidebar']);
      return realReact.createElement(
        'div',
        { 'data-testid': 'sidebar' },
        'sidebar shell',
        prefetched?.rows.map(row => realReact.createElement('span', { key: row }, row))
      );
    },
  };
});

type CloudAgentLayoutComponent = (props: { children: React.ReactNode }) => Promise<React.ReactNode>;
type OrgCloudAgentLayoutComponent = (props: {
  children: React.ReactNode;
  params: Promise<{ id: string }>;
}) => Promise<React.ReactNode>;

const CloudAgentLayout = jest.requireActual<{ default: CloudAgentLayoutComponent }>(
  '@/app/(app)/cloud/(agent)/layout'
).default;
const OrgCloudAgentLayout = jest.requireActual<{ default: OrgCloudAgentLayoutComponent }>(
  '@/app/(app)/organizations/[id]/cloud/(agent)/layout'
).default;

function withQueryClient(element: React.ReactNode): React.ReactNode {
  return React.createElement(QueryClientProvider, { client: new QueryClient() }, element);
}

function pendingChild(): React.ReactNode {
  function PendingChild(): React.ReactNode {
    throw deferredNever();
  }
  return React.createElement(PendingChild);
}

async function renderAll(element: React.ReactNode): Promise<string> {
  return new Promise((resolve, reject) => {
    const destination = new PassThrough();
    let html = '';
    let settled = false;
    destination.on('data', chunk => {
      html += chunk.toString();
    });
    destination.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(html);
    });

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      abort();
      reject(new Error('Page did not finish streaming'));
    }, 1_000);

    const { pipe, abort } = renderToPipeableStream(element, {
      onAllReady() {
        clearTimeout(timeout);
        pipe(destination);
      },
      onShellError(error) {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(error);
      },
      onError() {},
    });
  });
}

async function renderShellWhileElementPending(element: React.ReactNode): Promise<string> {
  return new Promise((resolve, reject) => {
    const destination = new PassThrough();
    let html = '';
    let settled = false;
    destination.on('data', chunk => {
      html += chunk.toString();
    });

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      abort();
      reject(new Error('Shell did not flush while suspended content was pending'));
    }, 1_000);

    const { pipe, abort } = renderToPipeableStream(element, {
      onShellReady() {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        pipe(destination);
        setImmediate(() => {
          abort();
          resolve(html);
        });
      },
      onShellError(error) {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(error);
      },
      onError() {},
    });
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSidebarGate = { promise: Promise.resolve(), resolve: () => undefined };
  mockSidebarSuspendedOnce = false;
  mockSidebarPending = false;
  mockSidebarProps = undefined;
  mockGetUserFromAuthOrRedirect.mockResolvedValue({ id: 'synthetic-user' });
});

describe('CloudAgentLayout', () => {
  it('renders the sidebar with prefetched data on the server', async () => {
    const tree = await CloudAgentLayout({
      children: React.createElement('main', null, 'child route content'),
    });

    const html = await renderAll(withQueryClient(tree));

    expect(html).toContain('sidebar shell');
    expect(html).toContain('prefetched sidebar row');
    expect(html).toContain('child route content');
    expect(mockSidebarProps?.children).toBeDefined();
  });

  it('keeps the hydrated sidebar rendered while child route content is pending', async () => {
    const tree = await CloudAgentLayout({ children: pendingChild() });

    const html = await renderShellWhileElementPending(withQueryClient(tree));

    expect(html).toContain('sidebar shell');
    expect(html).toContain('prefetched sidebar row');
  });

  it('streams child route content while sidebar prefetch is pending', async () => {
    mockSidebarPending = true;
    const tree = await CloudAgentLayout({
      children: React.createElement('main', null, 'child route content'),
    });

    const html = await renderShellWhileElementPending(withQueryClient(tree));

    expect(html).toContain('sidebar-fallback');
    expect(html).toContain('child route content');
    expect(html).not.toContain('sidebar shell');
    expect(html).not.toContain('prefetched sidebar row');
  });
});

describe('OrgCloudAgentLayout', () => {
  it('renders the sidebar with prefetched data on the server', async () => {
    const tree = await OrgCloudAgentLayout({
      children: React.createElement('main', null, 'child route content'),
      params: Promise.resolve({ id: 'synthetic-org' }),
    });

    const html = await renderAll(withQueryClient(tree));

    expect(html).toContain('sidebar shell');
    expect(html).toContain('prefetched sidebar row');
    expect(html).toContain('child route content');
    expect(mockSidebarProps?.children).toBeDefined();
  });

  it('keeps the hydrated sidebar rendered while child route content is pending', async () => {
    const tree = await OrgCloudAgentLayout({
      children: pendingChild(),
      params: Promise.resolve({ id: 'synthetic-org' }),
    });

    const html = await renderShellWhileElementPending(withQueryClient(tree));

    expect(html).toContain('sidebar shell');
    expect(html).toContain('prefetched sidebar row');
  });

  it('streams child route content while sidebar prefetch is pending', async () => {
    mockSidebarPending = true;
    const tree = await OrgCloudAgentLayout({
      children: React.createElement('main', null, 'child route content'),
      params: Promise.resolve({ id: 'synthetic-org' }),
    });

    const html = await renderShellWhileElementPending(withQueryClient(tree));

    expect(html).toContain('sidebar-fallback');
    expect(html).toContain('child route content');
    expect(html).not.toContain('sidebar shell');
    expect(html).not.toContain('prefetched sidebar row');
  });
});
