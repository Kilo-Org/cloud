import React from 'react';
import { PassThrough } from 'node:stream';
import { renderToPipeableStream } from 'react-dom/server';

Object.assign(globalThis, { React });

const mockGetUserFromAuthOrRedirect = jest.fn();
let mockSidebarPromise: Promise<never>;
let mockSidebarProps: { children?: React.ReactNode } | undefined;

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
jest.mock('@/components/cloud-agent-next/CloudSidebarLayout', () => ({
  CloudSidebarLayout: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', { 'data-testid': 'sidebar' }, 'sidebar shell', children),
}));
jest.mock('@/components/cloud-agent-next/server/PrefetchedCloudSidebar', () => ({
  PrefetchedCloudSidebar: (props: { children?: React.ReactNode }) => {
    mockSidebarProps = props;
    throw mockSidebarPromise;
  },
}));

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

function deferredNever(): Promise<never> {
  return new Promise<never>(() => undefined);
}

async function renderShellWhileSidebarPending(element: React.ReactNode): Promise<string> {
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
      reject(new Error('Child route shell did not flush while sidebar prefetch was pending'));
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
  mockSidebarPromise = deferredNever();
  mockSidebarProps = undefined;
  mockGetUserFromAuthOrRedirect.mockResolvedValue({ id: 'synthetic-user' });
});

describe('CloudAgentLayout', () => {
  it('streams child route content while sidebar prefetch is pending', async () => {
    const tree = await CloudAgentLayout({
      children: React.createElement('main', null, 'child route content'),
    });

    const html = await renderShellWhileSidebarPending(tree);

    expect(html).toContain('child route content');
    expect(html).toContain('sidebar shell');
    expect(mockSidebarProps?.children).toBeUndefined();
  });
});

describe('OrgCloudAgentLayout', () => {
  it('streams child route content while sidebar prefetch is pending', async () => {
    const tree = await OrgCloudAgentLayout({
      children: React.createElement('main', null, 'child route content'),
      params: Promise.resolve({ id: 'synthetic-org' }),
    });

    const html = await renderShellWhileSidebarPending(tree);

    expect(html).toContain('child route content');
    expect(html).toContain('sidebar shell');
    expect(mockSidebarProps?.children).toBeUndefined();
  });
});
