jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));
jest.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));
jest.mock('react', () => {
  const actual = jest.requireActual('react') as Record<string, unknown>;
  let scope: Map<unknown, Map<string, unknown>> | null = null;
  return {
    ...actual,
    cache(fn: (...args: unknown[]) => unknown) {
      return (...args: unknown[]) => {
        const activeScope = scope;
        if (!activeScope) return fn(...args);
        let entries = activeScope.get(fn);
        if (!entries) {
          entries = new Map();
          activeScope.set(fn, entries);
        }
        const key = JSON.stringify(args);
        if (!entries.has(key)) entries.set(key, fn(...args));
        return entries.get(key);
      };
    },
    __beginServerRender() {
      scope = new Map();
    },
    __endServerRender() {
      scope = null;
    },
  };
});
jest.mock('next/headers', () => ({ cookies: jest.fn() }));
jest.mock('./unauthorized/page', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/ui/sidebar', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    SidebarProvider: ({ children, defaultOpen }: { children: unknown; defaultOpen?: boolean }) =>
      ReactActual.createElement(
        'div',
        { 'data-sidebar-default-open': String(defaultOpen) },
        children as React.ReactNode
      ),
    SidebarInset: ({ children }: { children: unknown }) => children,
  };
});
jest.mock('./components/AppSidebar', () => ({ AppSidebar: () => null }));
jest.mock('@/components/ui/sonner', () => ({ Toaster: () => null }));
jest.mock('@/app/admin/components/BuildInfo', () => ({ BuildInfo: () => null }));
jest.mock('@/components/AppShellSkipLink', () => ({ AppShellSkipLink: () => null }));
jest.mock('@/app/admin/components/AdminAccessDenied', () => ({
  AdminAccessDenied: ({ message }: { message: string }) => `ACCESS_DENIED:${message}`,
}));
jest.mock('@/components/admin/step-up/StepUpProvider', () => ({
  StepUpProvider: ({ children }: { children: unknown }) => children,
}));
jest.mock('@/components/admin/step-up/AdminStepUpInterstitial', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    AdminStepUpInterstitial: ({ requirement }: { requirement: { code: string } }) =>
      ReactActual.createElement('div', null, `INTERSTITIAL:${requirement.code}`),
  };
});

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const mockGetUserFromAuth = (
  jest.requireMock('@kilocode/web-shared/lib/user/server') as { getUserFromAuth: jest.Mock }
).getUserFromAuth;
type CookieStore = { get: (name: string) => { value: string } | undefined };
const mockCookies = (
  jest.requireMock('next/headers') as { cookies: jest.Mock<() => Promise<CookieStore>> }
).cookies;

import type AdminLayoutDefault from './layout';
import type { requireAdminPage as requireAdminPageFn } from '@/lib/admin/require-admin-page';
type Layout = typeof AdminLayoutDefault;
let AdminLayout!: Layout;
let requireAdminPage!: typeof requireAdminPageFn;

const mockReact = jest.requireMock('react') as {
  __beginServerRender: () => void;
  __endServerRender: () => void;
};

async function inServerRender<T>(run: () => Promise<T>): Promise<T> {
  mockReact.__beginServerRender();
  try {
    return await run();
  } finally {
    mockReact.__endServerRender();
  }
}

const user = { id: 'admin-1', is_admin: true };

async function render(children: React.ReactNode): Promise<string> {
  const element = await AdminLayout({ children });
  return renderToStaticMarkup(element as React.ReactElement);
}

beforeAll(async () => {
  ({ default: AdminLayout } = await import('./layout'));
  ({ requireAdminPage } = await import('@/lib/admin/require-admin-page'));
});

beforeEach(() => {
  mockCookies.mockResolvedValue({ get: () => undefined });
});

afterEach(() => {
  jest.clearAllMocks();
});

function stepUpRefusal(code: string) {
  return {
    user: null,
    stepUp: {
      code,
      actionClass: 'platform_read',
      purpose: 'session',
      maxAgeSeconds: 1800,
      binding: null,
    },
  };
}

describe('AdminLayout staff admission', () => {
  it('runs the server-component admission, with no exemption from step-up', async () => {
    mockGetUserFromAuth.mockResolvedValue({ user, credential: 'session' } as never);

    const html = await render(React.createElement('div', null, 'PAGE_CONTENT'));

    expect(html).toContain('PAGE_CONTENT');
    expect(mockGetUserFromAuth).toHaveBeenCalledWith({
      adminOnly: true,
      stepUpSurface: 'server-component',
    });
  });

  it.each(['MFA_REQUIRED', 'SESSION_UNBOUND', 'BEARER_NOT_ALLOWED', 'STEP_UP_UNAVAILABLE'])(
    'renders only the interstitial for %s',
    async code => {
      mockGetUserFromAuth.mockResolvedValue(stepUpRefusal(code) as never);

      const html = await render(React.createElement('div', null, 'PAGE_CONTENT'));

      expect(html).toContain(`INTERSTITIAL:${code}`);
      expect(html).not.toContain('PAGE_CONTENT');
    }
  );

  it('renders the non-admin page for any other refusal', async () => {
    mockGetUserFromAuth.mockResolvedValue({ user: null } as never);

    const html = await render(React.createElement('div', null, 'PAGE_CONTENT'));

    expect(html).not.toContain('INTERSTITIAL');
    expect(html).not.toContain('PAGE_CONTENT');
  });
});

describe('AdminLayout sidebar state', () => {
  it('passes defaultOpen=false when the sidebar_state cookie is false', async () => {
    mockGetUserFromAuth.mockResolvedValue({ user, credential: 'session' } as never);
    mockCookies.mockResolvedValue({
      get: (name: string) => (name === 'sidebar_state' ? { value: 'false' } : undefined),
    });

    const html = await render(React.createElement('div', null, 'PAGE_CONTENT'));

    expect(html).toContain('PAGE_CONTENT');
    expect(html).toContain('data-sidebar-default-open="false"');
  });

  it('defaults defaultOpen to true when the cookie is missing or unrecognized', async () => {
    mockGetUserFromAuth.mockResolvedValue({ user, credential: 'session' } as never);
    mockCookies.mockResolvedValue({ get: () => undefined });

    const html = await render(React.createElement('div', null, 'PAGE_CONTENT'));
    expect(html).toContain('data-sidebar-default-open="true"');

    mockCookies.mockResolvedValue({
      get: (name: string) => (name === 'sidebar_state' ? { value: 'unexpected' } : undefined),
    });

    const unrecognized = await render(React.createElement('div', null, 'PAGE_CONTENT'));
    expect(unrecognized).toContain('data-sidebar-default-open="true"');
  });
});

describe('AdminLayout admin network refusal', () => {
  it('shows the WARP message, not the non-admin page, to an off-network admin', async () => {
    mockGetUserFromAuth.mockResolvedValue({
      user: null,
      adminNetworkDenial: 'outside-allowlist',
    } as never);

    const html = await render(React.createElement('div', null, 'PAGE_CONTENT'));

    expect(html).toContain('ACCESS_DENIED:');
    expect(html).toContain('Cloudflare WARP');
    expect(html).not.toContain('PAGE_CONTENT');
  });
});

describe('AdminLayout and requireAdminPage staff admission sharing', () => {
  it('runs one staff admission per server render across layout and page', async () => {
    mockGetUserFromAuth.mockResolvedValue({ user, credential: 'session' } as never);

    const access = await inServerRender(async () => {
      const [layoutElement, pageAccess] = await Promise.all([
        AdminLayout({ children: React.createElement('div', null, 'PAGE_CONTENT') }),
        requireAdminPage(),
      ]);
      expect(renderToStaticMarkup(layoutElement as React.ReactElement)).toContain('PAGE_CONTENT');
      return pageAccess;
    });

    expect(access).toEqual({ user, stepUp: null });
    expect(mockGetUserFromAuth).toHaveBeenCalledTimes(1);
  });

  it('runs a fresh staff admission for every new server render', async () => {
    mockGetUserFromAuth.mockResolvedValue({ user, credential: 'session' } as never);

    for (let renderCount = 0; renderCount < 2; renderCount++) {
      await inServerRender(async () => {
        await AdminLayout({ children: React.createElement('div', null, 'PAGE_CONTENT') });
        await requireAdminPage();
      });
    }

    expect(mockGetUserFromAuth).toHaveBeenCalledTimes(2);
  });
});
