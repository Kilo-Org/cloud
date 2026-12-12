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

import { describe, expect, it } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act } from 'react';
import type { AdminStepUpInterstitial as InterstitialComponent } from './AdminStepUpInterstitial';
import type { StepUpRequirement } from './step-up-error';

let AdminStepUpInterstitial!: typeof InterstitialComponent;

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

async function render(requirement: StepUpRequirement, variant?: 'page'): Promise<string> {
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  document.oninput = null;
  Object.defineProperty(window, 'location', {
    value: new URL('http://localhost:3000/admin'),
    configurable: true,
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
        root.render(React.createElement(AdminStepUpInterstitial, { requirement, variant }));
      });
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

  it('uses an h1 and page landmark variant when replacing the shell', async () => {
    mockQueryState = {
      isSuccess: true,
      isLoading: false,
      isError: false,
      data: { enrolled: true, sessionBound: true },
    };
    const html = await render({ code: 'MFA_REQUIRED' }, 'page');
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
