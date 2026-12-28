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
const mockStepUpProps: Array<{
  callbackPath?: string;
  forceSignInAgain?: boolean;
  verifyHint?: string;
}> = [];
let mockPermission = {
  isPermissionResolved: true,
  isSuperadmin: true,
  isError: false,
  refetch: mockRefetchPermissions,
};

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
  reauthRequiredFromSearch: (search: string) =>
    new URLSearchParams(search).get('reauth_required') === '1',
  scrubbedReauthUrl: (pathname: string, search: string, hash: string) => {
    const params = new URLSearchParams(search);
    params.delete('reauth_required');
    const rest = params.toString();
    return `${pathname}${rest === '' ? '' : `?${rest}`}${hash}`;
  },
}));
jest.mock('@/components/admin/step-up/UtsStepUpButton', () => ({
  UtsStepUpButton: (props: {
    callbackPath?: string;
    forceSignInAgain?: boolean;
    verifyHint?: string;
  }) => {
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

type ReplaceState = (data: unknown, unused: string, url?: string | URL | null) => void;

type PageOptions = {
  url?: string;
  replaceState?: ReplaceState;
  location?: { search: string; href: string };
};

async function withPage(
  run: (container: HTMLElement, replaceState: jest.Mock<ReplaceState>) => Promise<void>,
  options: PageOptions = {}
) {
  const requireFromHere = createRequire(__filename);
  const { parseHTML } = requireFromHere('linkedom') as LinkedomModule;
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>', {
    setTimeout,
    clearTimeout,
    location: new URL(options.url ?? 'https://example.test/admin/signing-keys'),
  });
  const replaceState: jest.Mock<ReplaceState> = options.replaceState
    ? jest.fn(options.replaceState)
    : jest.fn();
  Object.defineProperty(window, 'history', {
    configurable: true,
    writable: true,
    value: { replaceState },
  });
  const pageWindow = options.location
    ? (new Proxy(window, {
        get(target, property, receiver) {
          if (property === 'location') return options.location;
          return Reflect.get(target, property, receiver);
        },
      }) as typeof window)
    : window;
  document.oninput = null;
  const globals = {
    React,
    window: pageWindow,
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
      await run(container, replaceState);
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
    mockRefetchPermissions.mockReset();
    mockRefetchPermissions.mockResolvedValue({});
    mockStepUpProps.length = 0;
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
      expect(container.textContent).toContain(
        'Enter the full id of a UTS token or OIDC signing key.'
      );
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
      expect(container.textContent).toContain(
        `Removed ${KID} from signer 3. Verifiers reject tokens it signed until `
      );
      expect(kidInput(container).value).toBe('');
      expect(reasonInput(container).value).toBe('');
      expect(mockToast.success).toHaveBeenCalledWith(`Signing key ${KID} revoked.`);
    });
  });

  it('says that OIDC clients drop a removed OIDC key at their next key set fetch, not until a time', async () => {
    const oidcKid = `uts-oidc-03-${'A'.repeat(43)}`;
    mockRevoke.mockResolvedValue({
      outcome: 'revoked',
      kid: oidcKid,
      signer: 3,
      revokeUntil: 4_102_444_800_000,
    });
    await withPage(async container => {
      setInputValue(kidInput(container), oidcKid);
      setInputValue(reasonInput(container), 'INC-123');
      submitForm(container);
      await flush();

      expect(mockRevoke).toHaveBeenCalledWith({ kid: oidcKid, reason: 'INC-123' });
      expect(container.textContent).toContain(
        `Removed ${oidcKid} from signer 3 and the key set. OIDC clients stop trusting it when they next fetch the key set.`
      );
      expect(container.textContent).not.toContain('Verifiers reject tokens it signed until');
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

  it('rejects a whitespace-only reason before calling the revoke mutation', async () => {
    await withPage(async container => {
      setInputValue(kidInput(container), KID);
      setInputValue(reasonInput(container), '  \t\n  ');
      submitForm(container);

      expect(mockRevoke).not.toHaveBeenCalled();
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        'Enter a reason between 1 and 500 characters.'
      );
    });
  });

  it('accepts a trimmed 500-character reason and submits the trimmed value', async () => {
    const maxReason = 'r'.repeat(500);
    mockRevoke.mockResolvedValue({
      outcome: 'revoked',
      kid: KID,
      signer: 3,
      revokeUntil: 4_102_444_800_000,
    });
    await withPage(async container => {
      setInputValue(kidInput(container), KID);
      setInputValue(reasonInput(container), `  ${maxReason}  `);
      submitForm(container);
      await flush();

      expect(mockRevoke).toHaveBeenCalledWith({ kid: KID, reason: maxReason });
      expect(container.querySelector('[role="alert"]')).toBeNull();
    });
  });

  it('rejects a 501-character reason before calling the revoke mutation', async () => {
    await withPage(async container => {
      setInputValue(kidInput(container), KID);
      setInputValue(reasonInput(container), 'r'.repeat(501));
      submitForm(container);

      expect(mockRevoke).not.toHaveBeenCalled();
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        'Enter a reason between 1 and 500 characters.'
      );
    });
  });

  it('detects reauth_required on mount and scrubs only that flag from the URL', async () => {
    await withPage(
      async (container, replaceState) => {
        expect(container.textContent).toContain('Fresh passkey verification required');
        expect(container.textContent).toContain(
          'Your current browser session cannot complete passkey verification.'
        );
        expect(mockStepUpProps).toContainEqual({
          callbackPath: '/admin/signing-keys',
          forceSignInAgain: true,
          verifyHint: undefined,
        });
        expect(replaceState).toHaveBeenCalledTimes(1);
        expect(replaceState).toHaveBeenCalledWith(
          null,
          '',
          '/admin/signing-keys?tab=active#reasons'
        );
      },
      {
        url: 'https://example.test/admin/signing-keys?reauth_required=1&tab=active#reasons',
      }
    );
  });

  it('keeps the re-auth prompt visible when history.replaceState throws', async () => {
    await withPage(
      async (container, replaceState) => {
        expect(replaceState).toHaveBeenCalledTimes(1);
        expect(container.textContent).toContain('Fresh passkey verification required');
        expect(mockStepUpProps).toContainEqual({
          callbackPath: '/admin/signing-keys',
          forceSignInAgain: true,
          verifyHint: undefined,
        });
      },
      {
        url: 'https://example.test/admin/signing-keys?reauth_required=1',
        replaceState: () => {
          throw new Error('history unavailable');
        },
      }
    );
  });

  it('keeps the re-auth prompt visible when the current URL cannot be parsed', async () => {
    await withPage(
      async (container, replaceState) => {
        expect(replaceState).not.toHaveBeenCalled();
        expect(container.textContent).toContain('Fresh passkey verification required');
        expect(mockStepUpProps).toContainEqual({
          callbackPath: '/admin/signing-keys',
          forceSignInAgain: true,
          verifyHint: undefined,
        });
      },
      {
        url: 'https://example.test/admin/signing-keys?reauth_required=1',
        location: {
          search: '?reauth_required=1',
          href: 'not a valid url',
        },
      }
    );
  });

  it('does not scrub the URL or show the re-auth prompt without reauth_required', async () => {
    await withPage(async (container, replaceState) => {
      expect(replaceState).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain('Fresh passkey verification required');
    });
  });

  it('shows a non-step-up revocation error without the passkey banner and keeps inputs intact', async () => {
    mockRevoke.mockRejectedValue(new Error('signing key not found'));
    await withPage(async container => {
      setInputValue(kidInput(container), KID);
      setInputValue(reasonInput(container), 'INC-123');
      submitForm(container);
      await flush();

      expect(mockToast.error).toHaveBeenCalledWith('signing key not found');
      expect(container.textContent).not.toContain('Fresh passkey verification required');
      expect(kidInput(container).value).toBe(KID);
      expect(reasonInput(container).value).toBe('INC-123');
    });
  });

  it('falls back to a generic toast when the revocation error message is empty', async () => {
    mockRevoke.mockRejectedValue(new Error(''));
    await withPage(async container => {
      setInputValue(kidInput(container), KID);
      setInputValue(reasonInput(container), 'INC-123');
      submitForm(container);
      await flush();

      expect(mockToast.error).toHaveBeenCalledWith('Could not revoke the signing key.');
      expect(container.textContent).not.toContain('Fresh passkey verification required');
    });
  });

  it('clears the step-up banner and shows the result after a retry succeeds', async () => {
    mockRevoke.mockRejectedValueOnce(new Error('uts_step_up_required')).mockResolvedValueOnce({
      outcome: 'revoked',
      kid: KID,
      signer: 3,
      revokeUntil: 4_102_444_800_000,
    });
    await withPage(async container => {
      setInputValue(kidInput(container), KID);
      setInputValue(reasonInput(container), 'INC-123');
      submitForm(container);
      await flush();

      expect(container.textContent).toContain('Fresh passkey verification required');
      expect(mockToast.error).toHaveBeenCalledWith(
        'Verify with your passkey to revoke a signing key.'
      );

      submitForm(container);
      await flush();

      expect(mockRevoke).toHaveBeenCalledTimes(2);
      expect(container.textContent).not.toContain('Fresh passkey verification required');
      expect(container.textContent).toContain('Signing key revoked');
      expect(container.textContent).toContain(KID);
    });
  });

  it('clears a reauth_required banner and shows the result after a successful revocation', async () => {
    mockRevoke.mockResolvedValue({
      outcome: 'revoked',
      kid: KID,
      signer: 3,
      revokeUntil: 4_102_444_800_000,
    });
    await withPage(
      async container => {
        expect(container.textContent).toContain('Fresh passkey verification required');
        setInputValue(kidInput(container), KID);
        setInputValue(reasonInput(container), 'INC-123');
        submitForm(container);
        await flush();

        expect(container.textContent).not.toContain('Fresh passkey verification required');
        expect(container.textContent).toContain('Signing key revoked');
        expect(container.textContent).toContain(KID);
      },
      { url: 'https://example.test/admin/signing-keys?reauth_required=1' }
    );
  });

  it('shows the permission loading state without the revoke form', async () => {
    mockPermission = {
      isPermissionResolved: false,
      isSuperadmin: false,
      isError: false,
      refetch: mockRefetchPermissions,
    };
    await withPage(async container => {
      expect(container.textContent).toContain('Checking admin permissions…');
      expect(container.querySelector('form')).toBeNull();
    });
  });

  it('shows the permission error state and retries permissions on request', async () => {
    mockPermission = {
      isPermissionResolved: false,
      isSuperadmin: false,
      isError: true,
      refetch: mockRefetchPermissions,
    };
    await withPage(async container => {
      expect(container.textContent).toContain('Could not verify admin permissions');
      expect(container.querySelector('form')).toBeNull();
      const retry = Array.from(container.querySelectorAll('button')).find(
        button => button.textContent === 'Retry'
      );
      if (!retry) throw new Error('Retry button missing');
      act(() => {
        retry.dispatchEvent(new Event('click', { bubbles: true }));
      });
      expect(mockRefetchPermissions).toHaveBeenCalledTimes(1);
    });
  });
});
