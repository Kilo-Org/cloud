import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type * as RoleTestingContextModule from './RoleTestingContext';
import type { useUrlOrganizationId as UseUrlOrganizationId } from '@/hooks/useUrlOrganizationId';

const mockUseOrganizationWithMembers = jest.fn();
let mockPathname: string | null = '/organizations/aaaaaaaa-1111-4111-8111-111111111111';
let mockViewer: {
  status: 'authenticated' | 'unauthenticated' | 'loading';
  identityPending: boolean;
  isAdmin: boolean;
} = { status: 'authenticated', identityPending: false, isAdmin: true };

jest.mock('next/navigation', () => ({
  usePathname: () => mockPathname,
}));

jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => mockViewer,
}));

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: (...args: unknown[]) => mockUseOrganizationWithMembers(...args),
}));

const ORG_A_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const ORG_B_ID = 'bbbbbbbb-2222-4222-8222-222222222222';
const ORG_A_PATH = `/organizations/${ORG_A_ID}`;
const ORG_B_PATH = `/organizations/${ORG_B_ID}`;

type RoleTestingModule = typeof RoleTestingContextModule;
let mod: RoleTestingModule;
let useUrlOrganizationId: typeof UseUrlOrganizationId;
let latest: ReturnType<RoleTestingModule['useRoleTesting']>;
let container: HTMLElement;
let root: Root;
let restoreGlobals: () => void;

function Probe() {
  latest = mod.useRoleTesting();
  return createElement(
    'output',
    {
      'data-assumed': latest.assumedRole ?? 'null',
      'data-original': latest.originalRole ?? 'null',
      'data-active': String(latest.isRoleTestingActive),
    },
    latest.showRoleDropdown ? 'dropdown' : 'hidden'
  );
}

function OrgIdProbe() {
  return createElement('output', null, useUrlOrganizationId() ?? 'null');
}

beforeAll(async () => {
  mod = await import('./RoleTestingContext');
  ({ useUrlOrganizationId } = await import('@/hooks/useUrlOrganizationId'));
});

beforeEach(async () => {
  mockViewer = { status: 'authenticated', identityPending: false, isAdmin: true };
  mockPathname = ORG_A_PATH;
  mockUseOrganizationWithMembers.mockReset().mockReturnValue({ data: { callerRole: 'member' } });

  const { parseHTML } = createRequire(__filename)('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const globals = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  );
  Object.assign(globalThis, globals);
  restoreGlobals = () => {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };

  const element = document.getElementById('root');
  if (!element) throw new Error('Test root missing');
  container = element;
  const { createRoot } = await import('react-dom/client');
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  restoreGlobals?.();
});

function renderProvider(pathname: string | null = mockPathname, isAdmin = true) {
  renderWithViewer(pathname, {
    status: isAdmin ? 'authenticated' : 'unauthenticated',
    identityPending: false,
    isAdmin,
  });
}

function renderWithViewer(
  pathname: string | null,
  viewer: {
    status: 'authenticated' | 'unauthenticated' | 'loading';
    identityPending: boolean;
    isAdmin: boolean;
  }
) {
  mockPathname = pathname;
  mockViewer = viewer;
  act(() => root.render(createElement(mod.RoleTestingProvider, null, createElement(Probe))));
}

describe('RoleTestingProvider', () => {
  it('derives originalRole from the active organization query cache', () => {
    mockUseOrganizationWithMembers.mockReturnValue({ data: { callerRole: 'admin' } });

    renderProvider(ORG_A_PATH, true);

    expect(mockUseOrganizationWithMembers).toHaveBeenCalledWith(ORG_A_ID, { enabled: true });
    expect(latest.originalRole).toBe('admin');
    expect(latest.assumedRole).toBeNull();
  });

  it('disables the organization query when the viewer is not an admin', () => {
    mockUseOrganizationWithMembers.mockReturnValue({ data: undefined });

    renderProvider(ORG_A_PATH, false);

    expect(mockUseOrganizationWithMembers).toHaveBeenCalledWith(ORG_A_ID, { enabled: false });
    expect(latest.originalRole).toBeNull();
    expect(latest.isRoleTestingActive).toBe(false);
  });

  it('clears a role override when switching organizations and does not resurrect it on return', () => {
    renderProvider(ORG_A_PATH, true);
    act(() => latest.setAssumedRole('member'));
    expect(latest.assumedRole).toBe('member');
    expect(latest.isRoleTestingActive).toBe(true);

    // Same cached callerRole and previous org had the same role; override must not leak.
    renderProvider(ORG_B_PATH, true);
    expect(latest.assumedRole).toBeNull();
    expect(mockUseOrganizationWithMembers).toHaveBeenLastCalledWith(ORG_B_ID, { enabled: true });

    renderProvider(ORG_A_PATH, true);
    expect(latest.assumedRole).toBeNull();
  });

  it('clears a role override when admin status is lost', () => {
    renderProvider(ORG_A_PATH, true);
    act(() => latest.setAssumedRole('KILO ADMIN'));
    expect(latest.assumedRole).toBe('KILO ADMIN');

    renderProvider(ORG_A_PATH, false);
    expect(latest.assumedRole).toBeNull();
    expect(latest.isRoleTestingActive).toBe(false);

    renderProvider(ORG_A_PATH, true);
    expect(latest.assumedRole).toBeNull();
  });

  it.each([
    {
      label: 'waiting/unavailable',
      viewer: { status: 'authenticated' as const, identityPending: true, isAdmin: false },
    },
    {
      label: 'loading',
      viewer: { status: 'loading' as const, identityPending: true, isAdmin: false },
    },
  ])(
    'keeps a role override while the viewer is $label and clears it once settled non-admin',
    ({ viewer }) => {
      renderProvider(ORG_A_PATH, true);
      act(() => latest.setAssumedRole('KILO ADMIN'));
      expect(latest.assumedRole).toBe('KILO ADMIN');

      renderWithViewer(ORG_A_PATH, viewer);
      expect(latest.assumedRole).toBe('KILO ADMIN');
      expect(latest.isRoleTestingActive).toBe(true);

      renderProvider(ORG_A_PATH, true);
      expect(latest.assumedRole).toBe('KILO ADMIN');

      renderWithViewer(ORG_A_PATH, {
        status: 'authenticated',
        identityPending: false,
        isAdmin: false,
      });
      expect(latest.assumedRole).toBeNull();
      expect(latest.isRoleTestingActive).toBe(false);

      renderProvider(ORG_A_PATH, true);
      expect(latest.assumedRole).toBeNull();
    }
  );

  it('clears a role override when a settled viewer confirms the session signed out', () => {
    renderProvider(ORG_A_PATH, true);
    act(() => latest.setAssumedRole('owner'));
    expect(latest.assumedRole).toBe('owner');

    renderWithViewer(ORG_A_PATH, {
      status: 'unauthenticated',
      identityPending: true,
      isAdmin: false,
    });

    expect(latest.assumedRole).toBeNull();
    expect(latest.isRoleTestingActive).toBe(false);
  });

  it('refuses to set a new override before admin status is confirmed, while allowing clear during pending', () => {
    renderWithViewer(ORG_A_PATH, {
      status: 'loading',
      identityPending: true,
      isAdmin: false,
    });
    act(() => latest.setAssumedRole('KILO ADMIN'));
    expect(latest.assumedRole).toBeNull();

    renderProvider(ORG_A_PATH, true);
    act(() => latest.setAssumedRole('owner'));
    expect(latest.assumedRole).toBe('owner');

    renderWithViewer(ORG_A_PATH, {
      status: 'authenticated',
      identityPending: true,
      isAdmin: false,
    });
    act(() => latest.setAssumedRole(null));
    expect(latest.assumedRole).toBeNull();
    expect(latest.isRoleTestingActive).toBe(false);
  });

  it('does not resurrect a role override after leaving and returning to an organization route', () => {
    renderProvider(ORG_A_PATH, true);
    act(() => latest.setAssumedRole('owner'));
    expect(latest.assumedRole).toBe('owner');

    renderProvider(null, true);
    expect(latest.assumedRole).toBeNull();
    expect(mockUseOrganizationWithMembers).toHaveBeenLastCalledWith('', { enabled: false });

    renderProvider(ORG_A_PATH, true);
    expect(latest.assumedRole).toBeNull();
  });

  it('does not re-render consumers when the provider updates with unchanged exposed state', () => {
    let renderCount = 0;
    function CountingProbe() {
      renderCount += 1;
      latest = mod.useRoleTesting();
      return createElement('output', null, latest.assumedRole ?? 'null');
    }
    const stableChild = createElement(CountingProbe);
    const rerenderProvider = () =>
      act(() => root.render(createElement(mod.RoleTestingProvider, null, stableChild)));

    rerenderProvider();
    expect(renderCount).toBe(1);

    // Navigation/query updates rerender the root provider with the same exposed values.
    rerenderProvider();
    expect(renderCount).toBe(1);

    act(() => latest.setAssumedRole('member'));
    expect(renderCount).toBe(2);
    expect(latest.assumedRole).toBe('member');
  });

  it.each(['', null])('returns a null organization id for pathname %p', pathname => {
    mockPathname = pathname;
    act(() => root.render(createElement(OrgIdProbe)));

    expect(container.textContent).toBe('null');
  });
});
