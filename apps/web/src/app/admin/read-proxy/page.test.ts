import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

let mockRevealedState: unknown = undefined;
let mockUseStateIndex = 0;
jest.mock('react', () => {
  const actual = jest.requireActual('react');
  return {
    ...actual,
    useState: (...args: unknown[]) => {
      const index = mockUseStateIndex++;
      const [state, setState] = actual.useState(...args);
      if (index === 5 && mockRevealedState !== undefined) {
        return [mockRevealedState, setState];
      }
      return [state, setState];
    },
  };
});

jest.mock('@/lib/trpc/utils', () => ({ useTRPC: jest.fn() }));
jest.mock('@/app/admin/useAdminPermissions', () => ({ useAdminPermissions: jest.fn() }));
jest.mock('@/components/auth/UtsSessionProvider', () => ({ useBrowserViewer: jest.fn() }));
jest.mock('@/components/admin/step-up/StepUpSignInAgainButton', () => ({
  REAUTH_REQUIRED_PARAM: 'reauth',
  reauthRequiredFromSearch: jest.fn(() => false),
}));
jest.mock('@/components/admin/step-up/UtsStepUpButton', () => ({
  UtsStepUpButton: jest.fn(() => null),
}));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock('@tanstack/react-query', () => ({
  useQuery: jest.fn(() => ({
    data: { tokens: [] },
    isLoading: false,
    isSuccess: true,
    isError: false,
    error: null,
    refetch: jest.fn(),
    isFetching: false,
  })),
  useMutation: jest.fn(() => ({
    mutate: jest.fn(),
    reset: jest.fn(),
    isPending: false,
  })),
  useQueryClient: jest.fn(() => ({ invalidateQueries: jest.fn() })),
}));
jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  DialogContent: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  DialogDescription: ({ children }: { children?: React.ReactNode }) =>
    createElement('p', null, children),
  DialogFooter: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  DialogHeader: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  DialogTitle: ({ children }: { children?: React.ReactNode }) =>
    createElement('h2', null, children),
}));
jest.mock('@/components/ui/select', () => ({
  Select: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  SelectContent: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  SelectItem: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  SelectTrigger: ({ children, ...props }: { children?: React.ReactNode; id?: string }) =>
    createElement('button', { type: 'button', ...props }, children),
  SelectValue: () => null,
}));

import AdminReadProxyPage, { resolveVisibleRevealedToken } from './page';
import { useTRPC } from '@/lib/trpc/utils';
import { useAdminPermissions } from '@/app/admin/useAdminPermissions';
import { useBrowserViewer } from '@/components/auth/UtsSessionProvider';

const revealed = {
  token: 'kilo_irp_db_fixture',
  service: 'db' as const,
  viewerKey: 'viewer-a',
};

function mockAdminReadProxyDeps() {
  (useTRPC as unknown as jest.Mock).mockReturnValue({
    admin: {
      readProxy: {
        listTokens: { queryOptions: () => ({}), queryKey: () => ['listTokens'] },
        mintToken: {
          mutationOptions: () => ({ mutationKey: ['mintToken'], mutationFn: jest.fn() }),
        },
        revokeToken: {
          mutationOptions: () => ({ mutationKey: ['revokeToken'], mutationFn: jest.fn() }),
        },
      },
    },
  });
  (useAdminPermissions as unknown as jest.Mock).mockReturnValue({
    isPermissionResolved: true,
    canUseInternalReadProxy: true,
    isError: false,
    refetch: jest.fn(),
  });
  (useBrowserViewer as unknown as jest.Mock).mockReturnValue({ id: 'viewer-a' });
}

describe('AdminReadProxyPage mint dialog', () => {
  function renderPage() {
    mockAdminReadProxyDeps();

    mockUseStateIndex = 0;
    const html = renderToStaticMarkup(createElement(AdminReadProxyPage));
    const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
    return document;
  }

  it.each([
    ['token-service', 'Service'],
    ['token-expiry', 'Expiry'],
  ])('associates the %s label with its select trigger', (id, labelText) => {
    const document = renderPage();
    const label = document.querySelector(`label[for="${id}"]`);
    expect(label?.textContent?.trim()).toBe(labelText);

    const trigger = document.getElementById(id);
    expect(trigger?.tagName).toBe('BUTTON');
  });
});

function hasReadOnlyAttribute(element: Element | null): boolean {
  return (
    element !== null &&
    Array.from(element.attributes).some(attribute => attribute.name.toLowerCase() === 'readonly')
  );
}

describe('AdminReadProxyPage reveal dialog', () => {
  afterEach(() => {
    mockRevealedState = undefined;
    mockUseStateIndex = 0;
  });

  function renderRevealedPage() {
    mockAdminReadProxyDeps();
    mockRevealedState = revealed;
    mockUseStateIndex = 0;
    const html = renderToStaticMarkup(createElement(AdminReadProxyPage));
    const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
    return document;
  }

  it('associates both read-only fields with their step labels', () => {
    try {
      const document = renderRevealedPage();

      const commandLabel = document.querySelector('label[for="token-quickstart-command"]');
      expect(commandLabel?.textContent?.trim()).toBe('Step 1: Run quickstart / login command');
      const commandInput = document.getElementById('token-quickstart-command');
      expect(commandInput?.tagName).toBe('INPUT');
      expect(hasReadOnlyAttribute(commandInput)).toBe(true);
      expect(commandInput?.getAttribute('value')).toContain('kilo-read.mjs login --service db');

      const bearerLabel = document.querySelector('label[for="token-bearer-value"]');
      expect(bearerLabel?.textContent?.trim()).toBe('Step 2: Copy Bearer Token');
      const bearerInput = document.getElementById('token-bearer-value');
      expect(bearerInput?.tagName).toBe('INPUT');
      expect(hasReadOnlyAttribute(bearerInput)).toBe(true);
      expect(bearerInput?.getAttribute('value')).toBe(revealed.token);

      const readOnlyInputs = Array.from(document.querySelectorAll('input')).filter(
        hasReadOnlyAttribute
      );
      expect(readOnlyInputs).toHaveLength(2);
      for (const input of readOnlyInputs) {
        const id = input.getAttribute('id');
        expect(id).toBeTruthy();
        expect(document.querySelector(`label[for="${id}"]`)).not.toBeNull();
      }
    } finally {
      mockRevealedState = undefined;
      mockUseStateIndex = 0;
    }
  });
});

describe('resolveVisibleRevealedToken', () => {
  it('shows the token only to the minting viewer while permission holds', () => {
    expect(resolveVisibleRevealedToken(revealed, 'viewer-a', true)).toBe(revealed);
  });

  it.each([
    ['sign-out (no viewer)', undefined, true],
    ['a different viewer', 'viewer-b', true],
    ['permission loss', 'viewer-a', false],
  ])('hides the token on %s', (_label, viewerKey, canUse) => {
    expect(resolveVisibleRevealedToken(revealed, viewerKey, canUse)).toBeNull();
  });

  it('hides a token minted before the viewer resolved', () => {
    expect(
      resolveVisibleRevealedToken({ ...revealed, viewerKey: undefined }, 'viewer-a', true)
    ).toBeNull();
    expect(resolveVisibleRevealedToken(revealed, undefined, false)).toBeNull();
    expect(resolveVisibleRevealedToken(null, 'viewer-a', true)).toBeNull();
  });
});
