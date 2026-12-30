import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type { Organization } from '@kilocode/db/schema';
import type * as SnapshotModule from './use-organization-snapshot';

const mockUseOrganizationWithMembers = jest.fn();

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: (...args: unknown[]) => mockUseOrganizationWithMembers(...args),
}));

type OrganizationSnapshot = Pick<Organization, 'plan' | 'settings'>;

function createDom() {
  const requireHere = createRequire(__filename);
  const requireNext = createRequire(requireHere.resolve('next/package.json'));
  const { parseHTML } = requireNext('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const globals = {
    window,
    document,
    React,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries(globals)) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return {
    container,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

let useOrganizationSnapshot: typeof SnapshotModule.useOrganizationSnapshot;

beforeAll(async () => {
  ({ useOrganizationSnapshot } = await import('./use-organization-snapshot'));
});

function Probe({
  organizationId,
  initialOrganization,
}: {
  organizationId: string;
  initialOrganization: OrganizationSnapshot | undefined;
}) {
  const latest = useOrganizationSnapshot(organizationId, initialOrganization);
  return createElement('output', null, JSON.stringify(latest ?? null));
}

describe('useOrganizationSnapshot', () => {
  let dom: ReturnType<typeof createDom>;
  let root: Root | undefined;

  beforeEach(() => {
    dom = createDom();
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = undefined;
    }
    dom.cleanup();
    jest.clearAllMocks();
  });

  async function mountAndRender(
    organizationId: string,
    initialOrganization: OrganizationSnapshot | undefined
  ) {
    const { createRoot } = await import('react-dom/client');
    root ??= createRoot(dom.container);
    await act(async () => {
      root?.render(createElement(Probe, { organizationId, initialOrganization }));
    });
  }

  function currentSnapshot() {
    const output = dom.container.querySelector('output');
    if (!output) throw new Error('Missing rendered snapshot');
    return JSON.parse(output.textContent ?? 'null') as OrganizationSnapshot | null;
  }

  it('prefers initialOrganization over cached data on first render', async () => {
    mockUseOrganizationWithMembers.mockReturnValue({
      data: { plan: 'teams', settings: { default_model: 'cached' } },
      dataUpdatedAt: Number.MAX_SAFE_INTEGER,
    });

    await mountAndRender('org-1', {
      plan: 'enterprise',
      settings: { default_model: 'fresh' } as Organization['settings'],
    });

    expect(mockUseOrganizationWithMembers).toHaveBeenCalledWith('org-1', { enabled: false });
    expect(currentSnapshot()).toEqual({
      plan: 'enterprise',
      settings: { default_model: 'fresh' },
    });
  });

  it('uses query updates and keeps them across re-renders with a new snapshot object of the same content', async () => {
    const serverSettings = { default_model: 'fresh' } as Organization['settings'];
    mockUseOrganizationWithMembers.mockReturnValue({
      data: { plan: 'teams', settings: { default_model: 'cached' } },
      dataUpdatedAt: 100,
    });

    await mountAndRender('org-1', { plan: 'teams', settings: serverSettings });
    expect(currentSnapshot()?.settings).toEqual({ default_model: 'fresh' });

    mockUseOrganizationWithMembers.mockReturnValue({
      data: { plan: 'enterprise', settings: { default_model: 'updated' } },
      dataUpdatedAt: 200,
    });
    await mountAndRender('org-1', {
      plan: 'teams',
      settings: { default_model: 'fresh' } as Organization['settings'],
    });
    expect(currentSnapshot()).toEqual({
      plan: 'enterprise',
      settings: { default_model: 'updated' },
    });

    await mountAndRender('org-1', {
      plan: 'teams',
      settings: { default_model: 'fresh' } as Organization['settings'],
    });
    expect(currentSnapshot()).toEqual({
      plan: 'enterprise',
      settings: { default_model: 'updated' },
    });
  });

  it('uses query data whose value changed in the same millisecond as the mount', async () => {
    mockUseOrganizationWithMembers.mockReturnValue({
      data: { plan: 'teams', settings: { default_model: 'cached-before' } },
      dataUpdatedAt: 100,
    });

    await mountAndRender('org-1', {
      plan: 'teams',
      settings: { default_model: 'fresh' } as Organization['settings'],
    });
    expect(currentSnapshot()?.settings).toEqual({ default_model: 'fresh' });

    mockUseOrganizationWithMembers.mockReturnValue({
      data: { plan: 'enterprise', settings: { default_model: 'cached-after' } },
      dataUpdatedAt: 100,
    });
    await mountAndRender('org-1', {
      plan: 'teams',
      settings: { default_model: 'fresh' } as Organization['settings'],
    });
    expect(currentSnapshot()).toEqual({
      plan: 'enterprise',
      settings: { default_model: 'cached-after' },
    });
  });

  it('prefers a new server snapshot over previously updated cached data', async () => {
    const serverSettings = { default_model: 'server-1' } as Organization['settings'];
    mockUseOrganizationWithMembers.mockReturnValue({
      data: { plan: 'teams', settings: { default_model: 'cached' } },
      dataUpdatedAt: 100,
    });

    await mountAndRender('org-1', { plan: 'teams', settings: serverSettings });
    mockUseOrganizationWithMembers.mockReturnValue({
      data: { plan: 'enterprise', settings: { default_model: 'cached-updated' } },
      dataUpdatedAt: 200,
    });
    await mountAndRender('org-1', { plan: 'teams', settings: serverSettings });
    expect(currentSnapshot()).toEqual({
      plan: 'enterprise',
      settings: { default_model: 'cached-updated' },
    });

    const refreshedSettings = { default_model: 'server-2' } as Organization['settings'];
    await mountAndRender('org-1', { plan: 'teams', settings: refreshedSettings });
    expect(currentSnapshot()).toEqual({ plan: 'teams', settings: { default_model: 'server-2' } });

    mockUseOrganizationWithMembers.mockReturnValue({
      data: { plan: 'enterprise', settings: { default_model: 'cached-after-refresh' } },
      dataUpdatedAt: 300,
    });
    await mountAndRender('org-1', { plan: 'teams', settings: refreshedSettings });
    expect(currentSnapshot()).toEqual({
      plan: 'enterprise',
      settings: { default_model: 'cached-after-refresh' },
    });
  });

  it('returns query data when no server snapshot is provided', async () => {
    mockUseOrganizationWithMembers.mockReturnValue({
      data: { plan: 'teams', settings: {} },
      dataUpdatedAt: 0,
    });

    await mountAndRender('org-1', undefined);

    expect(mockUseOrganizationWithMembers).toHaveBeenCalledWith('org-1', { enabled: true });
    expect(currentSnapshot()).toEqual({ plan: 'teams', settings: {} });
  });
});
