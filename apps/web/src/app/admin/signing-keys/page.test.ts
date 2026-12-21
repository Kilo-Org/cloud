import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act, createElement, type ComponentProps, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import type AdminSigningKeysPageComponent from './page';

type RevokeInput = { kid: string; reason: string };
type RevokeResponse = {
  outcome: 'revoked';
  kid: string;
  signer: number;
  revokeUntil: number;
};

const KID = `uts-token-03-${'A'.repeat(43)}`;
const mockToast = { success: jest.fn(), error: jest.fn() };
const mockRevoke = jest.fn<(input: RevokeInput) => Promise<RevokeResponse>>();
const mockRefetchPermissions = jest.fn(async () => ({}));
const mockStepUpProps: Array<{ callbackPath?: string; forceSignInAgain?: boolean }> = [];
let mockPermission = {
  isPermissionResolved: true,
  isSuperadmin: true,
  isError: false,
  refetch: mockRefetchPermissions,
};
let mockReauthRequired = false;

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      signingKeys: {
        revoke: {
          mutationOptions: (options: Record<string, unknown> = {}) => ({
            ...options,
            mutationFn: (input: RevokeInput) => mockRevoke(input),
          }),
        },
      },
    },
  }),
}));
jest.mock('@/app/admin/useAdminPermissions', () => ({
  useAdminPermissions: () => mockPermission,
}));
jest.mock('@/app/admin/components/AdminPage', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    __esModule: true,
    default: ({ children }: { children?: ReactNode }) => react.createElement('div', null, children),
  };
});
jest.mock('@/components/admin/step-up/StepUpSignInAgainButton', () => ({
  REAUTH_REQUIRED_PARAM: 'reauth_required',
  reauthRequiredFromSearch: () => mockReauthRequired,
  scrubbedReauthUrl: (pathname: string) => pathname,
}));
jest.mock('@/components/admin/step-up/UtsStepUpButton', () => ({
  UtsStepUpButton: (props: { callbackPath?: string; forceSignInAgain?: boolean }) => {
    mockStepUpProps.push(props);
    return null;
  },
}));
jest.mock('@/components/ui/input', () => ({
  Input: ({ onChange, ...props }: ComponentProps<'input'>) =>
    createElement('input', { ...props, onInput: onChange }),
}));
jest.mock('sonner', () => ({ toast: mockToast }));

type LinkedomModule = {
  parseHTML: (
    html: string,
    globals: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'> & { location: URL }
  ) => { window: typeof globalThis; document: Document };
};

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
  if (setter) setter.call(input, value);
  else input.value = value;
  act(() => {
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function withPage(run: (container: HTMLElement) => Promise<void>) {
  const requireFromHere = createRequire(__filename);
  const { parseHTML } = requireFromHere('linkedom') as LinkedomModule;
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>', {
    setTimeout,
    clearTimeout,
    location: new URL('https://example.test/admin/signing-keys'),
  });
  document.oninput = null;
  const globals = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
  );
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  try {
    const { createRoot } = await import('react-dom/client');
    const Page = (await import('./page')).default as typeof AdminSigningKeysPageComponent;
    const container = document.getElementById('root');
    if (!container) throw new Error('Test root missing');
    const client = new QueryClient({
      defaultOptions: { mutations: { gcTime: Infinity, retry: false } },
    });
    const root: Root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client }, createElement(Page)));
      });
      await run(container);
    } finally {
      await act(async () => root.unmount());
      client.clear();
    }
  } finally {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

function formOf(container: HTMLElement): HTMLFormElement {
  const form = container.querySelector('form');
  if (!form) throw new Error('Signing-key form missing');
  return form;
}

function kidInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>('#signing-key-kid');
  if (!input) throw new Error('Signing-key id input missing');
  return input;
}

function reasonInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>('#signing-key-reason');
  if (!input) throw new Error('Signing-key reason input missing');
  return input;
}

function submitForm(container: HTMLElement) {
  act(() => {
    formOf(container).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

async function flush() {
  await act(async () => {
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  });
}

describe('AdminSigningKeysPage', () => {
  beforeEach(() => {
    mockRevoke.mockReset();
    mockToast.success.mockReset();
    mockToast.error.mockReset();
    mockStepUpProps.length = 0;
    mockReauthRequired = false;
    mockPermission = {
      isPermissionResolved: true,
      isSuperadmin: true,
      isError: false,
      refetch: mockRefetchPermissions,
    };
  });

  it('blocks a malformed key id before calling the revoke mutation', async () => {
    await withPage(async container => {
      setInputValue(kidInput(container), 'not-a-signing-key');
      setInputValue(reasonInput(container), 'INC-123');
      submitForm(container);

      expect(mockRevoke).not.toHaveBeenCalled();
      expect(container.textContent).toContain('Enter the full UTS token signing-key id.');
    });
  });

  it('submits the trimmed key id and reason and shows the revocation result', async () => {
    mockRevoke.mockResolvedValue({
      outcome: 'revoked',
      kid: KID,
      signer: 3,
      revokeUntil: 4_102_444_800_000,
    });
    await withPage(async container => {
      setInputValue(kidInput(container), `  ${KID}  `);
      setInputValue(reasonInput(container), '  INC-123  ');
      await act(async () => {
        formOf(container).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      await flush();

      expect(mockRevoke).toHaveBeenCalledWith({ kid: KID, reason: 'INC-123' });
      expect(container.textContent).toContain('Signing key revoked');
      expect(container.textContent).toContain(KID);
      expect(kidInput(container).value).toBe('');
      expect(reasonInput(container).value).toBe('');
      expect(mockToast.success).toHaveBeenCalledWith(`Signing key ${KID} revoked.`);
    });
  });

  it('shows the passkey step-up control when UTS reports a stale step-up proof', async () => {
    mockRevoke.mockRejectedValue(new Error('uts_step_up_required'));
    await withPage(async container => {
      setInputValue(kidInput(container), KID);
      setInputValue(reasonInput(container), 'INC-123');
      await act(async () => {
        formOf(container).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      await flush();

      expect(container.textContent).toContain('Fresh passkey verification required');
      expect(mockStepUpProps).toContainEqual(
        expect.objectContaining({
          callbackPath: '/admin/signing-keys',
          forceSignInAgain: false,
        })
      );
      expect(mockRevoke).toHaveBeenCalledWith({ kid: KID, reason: 'INC-123' });
    });
  });

  it('requires superadmin access before rendering the revoke form', async () => {
    mockPermission = {
      isPermissionResolved: true,
      isSuperadmin: false,
      isError: false,
      refetch: mockRefetchPermissions,
    };
    await withPage(async container => {
      expect(container.textContent).toContain('Superadmin access required');
      expect(container.querySelector('form')).toBeNull();
    });
  });
});
