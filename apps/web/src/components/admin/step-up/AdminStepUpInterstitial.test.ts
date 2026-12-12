jest.mock('@tanstack/react-query', () => ({
  useQuery: () => mockQueryState,
  useQueryClient: () => ({ setQueryData: jest.fn() }),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    stepUp: { getStatus: { queryOptions: () => ({ queryKey: ['step-up-status'] }) } },
  }),
}));
jest.mock('next-auth/react', () => ({ signOut: jest.fn() }));
jest.mock('next/navigation', () => ({ usePathname: () => '/admin' }));
jest.mock('@/lib/auth/browser-sign-out', () => ({
  useBrowserSignOut: () => mockBrowserSignOut,
}));

import { describe, expect, it } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act } from 'react';
import type { AdminStepUpInterstitial as InterstitialComponent } from './AdminStepUpInterstitial';
import type { StepUpRequirement } from './step-up-error';

let AdminStepUpInterstitial!: typeof InterstitialComponent;
const mockBrowserSignOut = jest.fn(async (_options?: unknown) => true);

beforeAll(async () => {
  ({ AdminStepUpInterstitial } = await import('./AdminStepUpInterstitial'));
});

type QueryState = {
  isSuccess: boolean;
  isLoading: boolean;
  isError: boolean;
  data?: {
    enrolled: boolean;
    sessionBound: boolean;
    unavailable?: boolean;
  };
  refetch?: jest.Mock;
};

let mockQueryState: QueryState;

const requireFromHere = createRequire(__filename);
const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
const {
  parseHTML,
}: {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
} = requireFromNext('linkedom');

async function render(
  requirement: StepUpRequirement,
  {
    variant,
    expectedUserId,
    location = new URL('http://localhost:3000/admin'),
    afterRender,
  }: {
    variant?: 'page';
    expectedUserId?: string;
    location?: URL;
    afterRender?: (container: HTMLElement) => Promise<void>;
  } = {}
): Promise<string> {
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  document.oninput = null;
  Object.defineProperties(window, {
    location: { value: location, configurable: true },
    history: {
      value: {
        state: null,
        replaceState(_state: unknown, _unused: string, url: string) {
          location.href = new URL(url, location).href;
        },
      },
      configurable: true,
    },
  });
  const globals = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = new Map(
    Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  );
  Object.assign(globalThis, globals);
  try {
    // React DOM reads the browser globals when it loads.
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          React.createElement(AdminStepUpInterstitial, { requirement, variant, expectedUserId })
        );
      });
      await afterRender?.(container);
      return container.innerHTML;
    } finally {
      await act(async () => root.unmount());
    }
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

describe('AdminStepUpInterstitial', () => {
  it('renders while the passkey status is loading', async () => {
    mockQueryState = { isSuccess: false, isLoading: true, isError: false };
    const html = await render({ code: 'MFA_REQUIRED' });
    expect(html).toContain('Verify it is you');
    expect(html).toContain('Checking your passkeys');
  });

  it('offers enrollment for NOT_ENROLLED', async () => {
    mockQueryState = {
      isSuccess: true,
      isLoading: false,
      isError: false,
      data: { enrolled: false, sessionBound: true },
    };
    expect(await render({ code: 'NOT_ENROLLED' })).toContain('Add a passkey');
  });

  it('offers verification for MFA_REQUIRED', async () => {
    mockQueryState = {
      isSuccess: true,
      isLoading: false,
      isError: false,
      data: { enrolled: true, sessionBound: true },
    };
    expect(await render({ code: 'MFA_REQUIRED' })).toContain('Verify with passkey');
  });

  it('offers sign-in for SESSION_UNBOUND', async () => {
    mockQueryState = {
      isSuccess: true,
      isLoading: false,
      isError: false,
      data: { enrolled: true, sessionBound: false },
    };
    expect(await render({ code: 'SESSION_UNBOUND' })).toContain('Sign out and sign in again');
  });

  it('scrubs the issuer recovery flag and returns to the production secrets tab after re-auth', async () => {
    const location = new URL(
      'http://localhost:3000/admin/secrets?tab=production&reauth_required=1'
    );
    mockBrowserSignOut.mockClear();

    await render(
      { code: 'MFA_REQUIRED' },
      {
        location,
        expectedUserId: 'original-operator',
        afterRender: async container => {
          expect(`${location.pathname}${location.search}`).toBe('/admin/secrets?tab=production');
          expect(mockBrowserSignOut).not.toHaveBeenCalled();

          const button = container.querySelector('button');
          if (!button) throw new Error('Missing recovery button');
          expect(button.textContent).toBe('Sign out and sign in again');
          await act(async () => button.click());
        },
      }
    );

    expect(mockBrowserSignOut).toHaveBeenCalledWith(
      expect.objectContaining({
        callbackUrl: '/api/auth/uts/start?callbackPath=%2Fadmin%2Fsecrets%3Ftab%3Dproduction',
        expectedUserId: 'original-operator',
        revokeAllBrowsers: false,
      })
    );
  });

  it('uses an h1 and page landmark variant when replacing the shell', async () => {
    mockQueryState = {
      isSuccess: true,
      isLoading: false,
      isError: false,
      data: { enrolled: true, sessionBound: true },
    };
    const html = await render({ code: 'MFA_REQUIRED' }, { variant: 'page' });
    expect(html).toContain('<h1');
  });

  it('shows a retry when the status read fails', async () => {
    const refetch = jest.fn();
    mockQueryState = { isSuccess: false, isLoading: false, isError: true, refetch };
    const html = await render({ code: 'MFA_REQUIRED' });
    expect(html).toContain('Could not check verification status');
    expect(html).toContain('Retry status check');
  });
});
