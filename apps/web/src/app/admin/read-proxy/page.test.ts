import React, { act, createElement } from 'react';
import { createRequire } from 'node:module';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

let mockRevealedState: unknown = undefined;
let mockUseStateIndex = 0;
const mockStateUpdates: unknown[] = [];
let mockTokens: Array<{
  tokenId: string;
  name: string;
  service: string;
  lastFour: string;
  revokedAt: string | null;
  expiresAt: string;
  lastUsedAt: string | null;
  allowedBuckets?: string[];
}> = [];
const mockCancelQueries = jest.fn();
const mockRemoveQueries = jest.fn();
const mockInvalidateQueries = jest.fn();
const mockReload = jest.fn();
const mockMountedMutationOptions: Array<{
  mutationKey?: unknown[];
  mutationFn?: (variables: unknown, context: unknown) => Promise<unknown>;
  onSuccess?: (result: unknown) => void;
  onError?: (error: unknown) => void;
}> = [];
const mockLocalStorage = {
  getItem: jest.fn(),
  setItem: jest.fn(),
  removeItem: jest.fn(),
  clear: jest.fn(),
  key: jest.fn(),
  length: 0,
};
jest.mock('react', () => {
  const actual = jest.requireActual<typeof React>('react');
  const useState = actual.useState as (...args: unknown[]) => [unknown, (value: unknown) => void];
  return {
    ...actual,
    useState: (...args: unknown[]) => {
      const index = mockUseStateIndex++;
      const [state, setState] = useState(...args);
      const updateState = (value: unknown) => {
        mockStateUpdates.push(value);
        return setState(value);
      };
      if (index === 6 && mockRevealedState !== undefined) {
        return [mockRevealedState, updateState];
      }
      return [state, updateState];
    },
  };
});

jest.mock('@/lib/trpc/utils', () => ({ useTRPC: jest.fn() }));
jest.mock('@/app/admin/useAdminPermissions', () => ({ useAdminPermissions: jest.fn() }));
jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: jest.fn(),
  useUtsBrowserStatus: jest.fn(),
}));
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
    data: { tokens: mockTokens },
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
  useQueryClient: jest.fn(() => ({
    invalidateQueries: mockInvalidateQueries,
    cancelQueries: mockCancelQueries,
    removeQueries: mockRemoveQueries,
  })),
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
jest.mock('@/components/ui/input', () => ({
  Input: ({ onChange, ...props }: React.ComponentProps<'input'>) =>
    createElement('input', { ...props, onInput: onChange }),
}));

import AdminReadProxyPage, { resolveVisibleRevealedToken } from './page';
import { useTRPC } from '@/lib/trpc/utils';
import { useAdminPermissions } from '@/app/admin/useAdminPermissions';
import { useBrowserViewer, useUtsBrowserStatus } from '@/components/auth/UtsSessionProvider';
import { useMutation, useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';

const revealed = {
  token: 'kilo_irp_db_fixture',
  service: 'db' as const,
  viewerKey: 'viewer-a',
};

function mockAdminReadProxyDeps() {
  (useTRPC as unknown as jest.Mock).mockReturnValue({
    admin: {
      getPermissions: { queryKey: () => ['getPermissions'] },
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
  (useBrowserViewer as unknown as jest.Mock).mockReturnValue({
    status: 'authenticated',
    id: 'viewer-a',
    kiloUserId: 'viewer-a',
    identityPending: false,
    isAdmin: true,
  });
  (useUtsBrowserStatus as unknown as jest.Mock).mockReturnValue({
    viewerSession: 'session-1',
  });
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

type LinkedomModule = {
  parseHTML: (
    html: string,
    globals: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'> & { location: URL }
  ) => { window: typeof globalThis; document: Document };
};

type TrpcReadProxy = {
  listTokens: { queryOptions: () => Record<string, unknown>; queryKey: () => string[] };
  mintToken: {
    mutationOptions: () => {
      mutationKey: string[];
      mutationFn: jest.Mock;
    };
  };
  revokeToken: { mutationOptions: () => { mutationKey: string[]; mutationFn: jest.Mock } };
};

function mockTrpcOptions(mintToken: jest.Mock): TrpcReadProxy {
  return {
    admin: {
      getPermissions: { queryKey: () => ['getPermissions'] },
      readProxy: {
        listTokens: { queryOptions: () => ({}), queryKey: () => ['listTokens'] },
        mintToken: {
          mutationOptions: () => ({ mutationKey: ['mintToken'], mutationFn: mintToken }),
        },
        revokeToken: {
          mutationOptions: () => ({ mutationKey: ['revokeToken'], mutationFn: jest.fn() }),
        },
      },
    },
  } as unknown as TrpcReadProxy;
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
  if (setter) setter.call(input, value);
  else input.value = value;
  act(() => {
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function flush() {
  await act(async () => {
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  });
}

function dispatchStorageEvent({
  key,
  newValue,
  storageArea,
}: {
  key: string | null;
  newValue: string | null;
  storageArea?: unknown;
}) {
  const event = new Event('storage');
  const properties: Record<string, PropertyDescriptor> = {
    key: { value: key },
    newValue: { value: newValue },
  };
  if (storageArea !== undefined) properties.storageArea = { value: storageArea };
  Object.defineProperties(event, properties);
  window.dispatchEvent(event);
}

function peerSignOutNotice() {
  return JSON.stringify({ event: 'session', data: { trigger: 'signout' } });
}

function visibleToken() {
  return {
    tokenId: 'token-1',
    name: 'Visible Token',
    service: 'db',
    lastFour: '1234',
    revokedAt: null,
    expiresAt: '2099-01-01T00:00:00.000Z',
    lastUsedAt: null,
  };
}

async function withMountedPage(
  run: (container: HTMLElement, rerender: () => Promise<void>) => Promise<void>,
  options?: { mintToken?: jest.Mock }
) {
  mockCancelQueries.mockClear();
  mockRemoveQueries.mockClear();
  mockInvalidateQueries.mockClear();
  mockReload.mockClear();
  mockMountedMutationOptions.length = 0;
  const mintToken =
    options?.mintToken ??
    jest.fn(async () => ({
      ...revealed,
      summary: { allowedBuckets: undefined },
    }));
  (useTRPC as unknown as jest.Mock).mockReturnValue(mockTrpcOptions(mintToken));
  (useAdminPermissions as unknown as jest.Mock).mockReturnValue({
    isPermissionResolved: true,
    canUseInternalReadProxy: true,
    isError: false,
    refetch: jest.fn(),
  });
  (useBrowserViewer as unknown as jest.Mock).mockReturnValue({
    status: 'authenticated',
    id: 'viewer-a',
    kiloUserId: 'viewer-a',
    identityPending: false,
    isAdmin: true,
  });
  (useUtsBrowserStatus as unknown as jest.Mock).mockReturnValue({
    viewerSession: 'session-1',
  });
  (useMutation as unknown as jest.Mock).mockImplementation(
    (options: {
      mutationKey?: unknown[];
      mutationFn?: (variables: unknown, context: unknown) => Promise<unknown>;
      onSuccess?: (result: unknown) => void;
      onError?: (error: unknown) => void;
    }) => {
      mockMountedMutationOptions.push(options);
      return {
        mutate: (variables: unknown) => {
          void Promise.resolve(options.mutationFn?.(variables, undefined)).then(
            result => options.onSuccess?.(result),
            error => options.onError?.(error)
          );
        },
        reset: jest.fn(),
        isPending: false,
      };
    }
  );

  const requireFromHere = createRequire(__filename);
  const { parseHTML: parse } = requireFromHere('linkedom') as LinkedomModule;
  const location = new URL('https://example.test/admin/read-proxy') as URL & {
    reload: () => void;
  };
  location.reload = mockReload;
  const { window, document } = parse('<html><body><div id="root"></div></body></html>', {
    setTimeout,
    clearTimeout,
    location,
  });
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: mockLocalStorage,
  });
  document.oninput = null;
  const writeText = jest.fn(async (_text: string) => {});
  const navigator = Object.create(window.navigator, {
    clipboard: { value: { writeText }, configurable: true },
  }) as typeof globalThis.navigator;
  const globals = {
    React,
    window,
    document,
    navigator,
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
    const container = document.getElementById('root');
    if (!container) throw new Error('Test root missing');
    const root: Root = createRoot(container);
    const rerender = async () => {
      await act(async () => {
        root.render(createElement(AdminReadProxyPage));
      });
    };
    try {
      await rerender();
      await run(container, rerender);
    } finally {
      await act(async () => root.unmount());
    }
  } finally {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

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
      expect(bearerLabel?.textContent?.trim()).toBe(['Step 2: Copy', 'Bearer', 'Token'].join(' '));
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

describe('AdminReadProxyPage clipboard failure announcement', () => {
  it('announces a clipboard write failure via role="alert" and clears it on success', async () => {
    await withMountedPage(async container => {
      const buttons = () => Array.from(container.querySelectorAll('button'));
      const mintButton = buttons().find(button => button.textContent?.includes('Mint Token'));
      if (!mintButton) throw new Error('Mint button missing');
      act(() => {
        mintButton.click();
      });

      const labelInput = container.querySelector<HTMLInputElement>('#token-label');
      if (!labelInput) throw new Error('Label input missing');
      setInputValue(labelInput, 'test token');

      const submitButton = buttons()
        .filter(button => button.textContent?.trim() === 'Mint Token')
        .slice(-1)[0];
      if (!submitButton) throw new Error('Submit button missing');
      act(() => {
        submitButton.click();
      });
      await flush();

      const tokenInput = Array.from(container.querySelectorAll('input')).find(
        input => input.value === revealed.token
      );
      if (!tokenInput) throw new Error('Revealed token input missing');
      const copyButton = tokenInput.parentElement?.querySelector('button');
      if (!copyButton) throw new Error('Copy button missing');

      expect(container.querySelector('[role="alert"]')).toBeNull();

      const writeText = (
        globalThis as unknown as { navigator: { clipboard: { writeText: jest.Mock } } }
      ).navigator.clipboard.writeText;
      writeText.mockRejectedValueOnce(new Error('clipboard blocked'));
      act(() => {
        copyButton.click();
      });
      await flush();

      const alert = container.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain(
        'Browser blocked clipboard write. Select the text manually and press Cmd/Ctrl+C before closing.'
      );

      writeText.mockResolvedValueOnce(undefined);
      act(() => {
        copyButton.click();
      });
      await flush();

      expect(container.querySelector('[role="alert"]')).toBeNull();
    });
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

describe('AdminReadProxyPage session retirement', () => {
  afterEach(() => {
    mockTokens = [];
    mockRevealedState = undefined;
    mockUseStateIndex = 0;
    mockStateUpdates.length = 0;
  });

  it.each([
    [
      'unauthenticated',
      {
        status: 'unauthenticated',
        id: 'viewer-a',
        kiloUserId: 'viewer-a',
        identityPending: false,
        isAdmin: false,
      },
    ],
    [
      'resolved non-admin',
      {
        status: 'authenticated',
        id: 'viewer-a',
        kiloUserId: 'viewer-a',
        identityPending: false,
        isAdmin: false,
      },
    ],
  ])('does not mount admin queries on an %s mount', (_label, viewer) => {
    mockAdminReadProxyDeps();
    (useBrowserViewer as unknown as jest.Mock).mockReturnValue(viewer);
    (useQuery as unknown as jest.Mock).mockClear();
    mockUseStateIndex = 0;
    const html = renderToStaticMarkup(createElement(AdminReadProxyPage));
    expect(html).toBe('');
    expect(useQuery).not.toHaveBeenCalled();
  });

  it('retires the view, clears admin queries, and reloads on a peer-tab sign-out', async () => {
    mockTokens = [visibleToken()];
    await withMountedPage(async container => {
      expect(container.textContent).toContain('Visible Token');

      await act(async () => {
        dispatchStorageEvent({
          key: 'nextauth.message',
          newValue: peerSignOutNotice(),
          storageArea: mockLocalStorage,
        });
        await Promise.resolve();
      });

      expect(container.textContent).not.toContain('Visible Token');
      expect(container.textContent).toBe('');
      expect(mockCancelQueries).toHaveBeenCalledWith({ queryKey: ['listTokens'] });
      expect(mockCancelQueries).toHaveBeenCalledWith({ queryKey: ['getPermissions'] });
      expect(mockRemoveQueries).toHaveBeenCalledWith({ queryKey: ['listTokens'] });
      expect(mockRemoveQueries).toHaveBeenCalledWith({ queryKey: ['getPermissions'] });
      expect(mockReload).toHaveBeenCalledTimes(1);

      await act(async () => {
        dispatchStorageEvent({
          key: 'nextauth.message',
          newValue: peerSignOutNotice(),
          storageArea: mockLocalStorage,
        });
        await Promise.resolve();
      });
      expect(mockReload).toHaveBeenCalledTimes(1);
    });
  });

  it('keeps the view for non-localStorage and non-sign-out storage events', async () => {
    mockTokens = [visibleToken()];
    await withMountedPage(async container => {
      await act(async () => {
        dispatchStorageEvent({
          key: 'nextauth.message',
          newValue: peerSignOutNotice(),
          storageArea: { other: true },
        });
        dispatchStorageEvent({
          key: 'unrelated',
          newValue: peerSignOutNotice(),
          storageArea: mockLocalStorage,
        });
        dispatchStorageEvent({
          key: 'nextauth.message',
          newValue: JSON.stringify({ event: 'session', data: { trigger: 'signin' } }),
          storageArea: mockLocalStorage,
        });
        await Promise.resolve();
      });

      expect(container.textContent).toContain('Visible Token');
      expect(mockCancelQueries).not.toHaveBeenCalled();
      expect(mockRemoveQueries).not.toHaveBeenCalled();
      expect(mockReload).not.toHaveBeenCalled();
    });
  });

  it('retires without reloading on viewer and session transitions', async () => {
    const scenarios: Array<() => void> = [
      () => {
        (useBrowserViewer as unknown as jest.Mock).mockReturnValue({
          status: 'unauthenticated',
          id: 'viewer-a',
          kiloUserId: 'viewer-a',
          identityPending: false,
          isAdmin: false,
        });
      },
      () => {
        (useBrowserViewer as unknown as jest.Mock).mockReturnValue({
          status: 'authenticated',
          id: 'viewer-b',
          kiloUserId: 'viewer-b',
          identityPending: false,
          isAdmin: true,
        });
      },
      () => {
        (useUtsBrowserStatus as unknown as jest.Mock).mockReturnValue({
          viewerSession: 'session-2',
        });
      },
      () => {
        (useBrowserViewer as unknown as jest.Mock).mockReturnValue({
          status: 'authenticated',
          id: 'viewer-a',
          kiloUserId: 'viewer-a',
          identityPending: false,
          isAdmin: false,
        });
      },
    ];

    for (const scenario of scenarios) {
      mockTokens = [visibleToken()];
      await withMountedPage(async (container, rerender) => {
        expect(container.textContent).toContain('Visible Token');
        const queryCallsBeforeRetirement = (useQuery as jest.Mock).mock.calls.length;

        scenario();
        await rerender();

        expect(container.textContent).toBe('');
        expect((useQuery as jest.Mock).mock.calls.length).toBe(queryCallsBeforeRetirement);
        expect(mockCancelQueries).toHaveBeenCalledWith({ queryKey: ['listTokens'] });
        expect(mockCancelQueries).toHaveBeenCalledWith({ queryKey: ['getPermissions'] });
        expect(mockRemoveQueries).toHaveBeenCalledWith({ queryKey: ['listTokens'] });
        expect(mockRemoveQueries).toHaveBeenCalledWith({ queryKey: ['getPermissions'] });
        expect(mockReload).not.toHaveBeenCalled();
      });
    }
  });

  it('survives transient unavailable reads and still retires on a later replacement', async () => {
    mockTokens = [visibleToken()];
    await withMountedPage(async (container, rerender) => {
      expect(container.textContent).toContain('Visible Token');

      (useBrowserViewer as unknown as jest.Mock).mockReturnValue({
        status: 'authenticated',
        id: undefined,
        kiloUserId: undefined,
        identityPending: true,
        isAdmin: false,
      });
      (useUtsBrowserStatus as unknown as jest.Mock).mockReturnValue({
        viewerSession: null,
      });
      await rerender();
      expect(container.textContent).toContain('Visible Token');
      expect(mockCancelQueries).not.toHaveBeenCalled();

      (useBrowserViewer as unknown as jest.Mock).mockReturnValue({
        status: 'authenticated',
        id: 'viewer-a',
        kiloUserId: 'viewer-a',
        identityPending: false,
        isAdmin: true,
      });
      (useUtsBrowserStatus as unknown as jest.Mock).mockReturnValue({
        viewerSession: 'session-1',
      });
      await rerender();
      expect(container.textContent).toContain('Visible Token');
      expect(mockCancelQueries).not.toHaveBeenCalled();

      (useUtsBrowserStatus as unknown as jest.Mock).mockReturnValue({
        viewerSession: 'session-2',
      });
      await rerender();
      expect(container.textContent).toBe('');
      expect(mockCancelQueries).toHaveBeenCalledWith({ queryKey: ['listTokens'] });
      expect(mockCancelQueries).toHaveBeenCalledWith({ queryKey: ['getPermissions'] });
      expect(mockRemoveQueries).toHaveBeenCalledWith({ queryKey: ['listTokens'] });
      expect(mockRemoveQueries).toHaveBeenCalledWith({ queryKey: ['getPermissions'] });
      expect(mockReload).not.toHaveBeenCalled();
    });
  });

  it('ignores late mint and revoke callbacks after retirement', async () => {
    mockTokens = [visibleToken()];
    await withMountedPage(async container => {
      await act(async () => {
        dispatchStorageEvent({
          key: 'nextauth.message',
          newValue: peerSignOutNotice(),
          storageArea: mockLocalStorage,
        });
        await Promise.resolve();
      });
      expect(container.textContent).toBe('');
      expect(mockMountedMutationOptions.length).toBeGreaterThan(0);

      (toast.success as jest.Mock).mockClear();
      (toast.error as jest.Mock).mockClear();
      mockInvalidateQueries.mockReset();
      await act(async () => {
        for (const options of mockMountedMutationOptions) {
          options.onSuccess?.({ summary: { allowedBuckets: undefined } });
          options.onError?.(new Error('late failure'));
        }
        await Promise.resolve();
      });
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
      expect(mockInvalidateQueries).not.toHaveBeenCalled();
    });
  });

  it('does not reveal a token from a mint that resolves after retirement', async () => {
    let resolveMint: ((value: unknown) => void) | undefined;
    const mintToken = jest.fn(
      () =>
        new Promise(resolve => {
          resolveMint = resolve;
        })
    );
    mockTokens = [visibleToken()];
    await withMountedPage(
      async container => {
        const mintOptions = mockMountedMutationOptions.find(
          options => options.mutationKey?.[0] === 'mintToken'
        );
        if (!mintOptions?.mutationFn) throw new Error('Mint mutation missing');
        let pendingMint: Promise<unknown> | undefined;
        await act(async () => {
          pendingMint = mintOptions.mutationFn!(
            { service: 'db', name: 'Late token', ttlDays: 1 },
            undefined
          );
          await Promise.resolve();
        });
        if (!pendingMint) throw new Error('Mint mutation did not start');

        await act(async () => {
          dispatchStorageEvent({
            key: 'nextauth.message',
            newValue: peerSignOutNotice(),
            storageArea: mockLocalStorage,
          });
          await Promise.resolve();
        });
        expect(container.textContent).toBe('');

        mockStateUpdates.length = 0;
        await act(async () => {
          resolveMint?.({
            ...revealed,
            summary: { allowedBuckets: undefined },
          });
          await pendingMint;
        });
        expect(mockStateUpdates).toHaveLength(0);
      },
      { mintToken }
    );
  });
});
