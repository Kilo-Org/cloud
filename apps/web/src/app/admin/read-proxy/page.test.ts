import React, { act, createElement } from 'react';
import { createRequire } from 'node:module';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

let mockRevealedState: unknown = undefined;
let mockUseStateIndex = 0;
let mockListTokens: unknown[] = [];
const mockQueryEnabledOptions: Array<boolean | undefined> = [];
const mockTimeline: string[] = [];
const mockCancelQueries = jest.fn();
const mockRemoveQueries = jest.fn();
const mockQueryClient = {
  invalidateQueries: jest.fn(),
  cancelQueries: (options?: unknown) => {
    mockTimeline.push('cancel');
    mockCancelQueries(options);
  },
  removeQueries: (options?: unknown) => {
    mockTimeline.push('remove');
    mockRemoveQueries(options);
  },
};
jest.mock('react', () => {
  const actual = jest.requireActual('react');
  return {
    ...actual,
    useState: (...args: unknown[]) => {
      const index = mockUseStateIndex++;
      const [state, setState] = actual.useState(...args);
      if (index === 6 && mockRevealedState !== undefined) {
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
  useQuery: jest.fn((options?: { enabled?: boolean }) => {
    mockQueryEnabledOptions.push(options?.enabled);
    mockTimeline.push(`query:${String(options?.enabled)}`);
    return {
      data: { tokens: mockListTokens },
      isLoading: false,
      isSuccess: true,
      isError: false,
      error: null,
      refetch: jest.fn(),
      isFetching: false,
    };
  }),
  useMutation: jest.fn(() => ({
    mutate: jest.fn(),
    reset: jest.fn(),
    isPending: false,
  })),
  useQueryClient: jest.fn(() => mockQueryClient),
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
import { useBrowserViewer } from '@/components/auth/UtsSessionProvider';
import { useMutation } from '@tanstack/react-query';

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

type LinkedomModule = {
  parseHTML: (
    html: string,
    globals: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'> & { location: URL }
  ) => { window: typeof globalThis; document: Document };
};

type TrpcReadProxy = {
  getPermissions: { queryKey: () => string[] };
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

async function withMountedPage(
  run: (container: HTMLElement, rerender: () => Promise<void>) => Promise<void>
) {
  const mintToken = jest.fn(async () => ({
    token: revealed.token,
    summary: { allowedBuckets: undefined },
  }));
  (useTRPC as unknown as jest.Mock).mockReturnValue(mockTrpcOptions(mintToken));
  (useAdminPermissions as unknown as jest.Mock).mockReturnValue({
    isPermissionResolved: true,
    canUseInternalReadProxy: true,
    isError: false,
    refetch: jest.fn(),
  });
  (useBrowserViewer as unknown as jest.Mock).mockReturnValue({ id: 'viewer-a' });
  (useMutation as unknown as jest.Mock).mockImplementation(
    (options: {
      mutationFn?: (variables: unknown, context: unknown) => Promise<unknown>;
      onSuccess?: (result: unknown) => void;
      onError?: (error: unknown) => void;
    }) => ({
      mutate: (variables: unknown) => {
        void Promise.resolve(options.mutationFn?.(variables, undefined)).then(
          result => options.onSuccess?.(result),
          error => options.onError?.(error)
        );
      },
      reset: jest.fn(),
      isPending: false,
    })
  );

  const requireFromHere = createRequire(__filename);
  const { parseHTML: parse } = requireFromHere('linkedom') as LinkedomModule;
  const { window, document } = parse('<html><body><div id="root"></div></body></html>', {
    setTimeout,
    clearTimeout,
    location: new URL('https://example.test/admin/read-proxy'),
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
    try {
      const rerender = async () => {
        await act(async () => {
          root.render(createElement(AdminReadProxyPage));
        });
      };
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

const peerSignOutNotice = JSON.stringify({
  event: 'session',
  data: { trigger: 'signout' },
  timestamp: 1764331200,
});

const mockTokenRow = {
  tokenId: 'token_123',
  name: 'Sensitive token label',
  service: 'db',
  lastFour: 'abcd',
  revokedAt: null,
  expiresAt: '2099-01-01T00:00:00.000Z',
  lastUsedAt: null,
  allowedBuckets: undefined,
};

describe('AdminReadProxyPage session gating', () => {
  afterEach(() => {
    mockUseStateIndex = 0;
    mockListTokens = [];
    mockTimeline.length = 0;
    mockCancelQueries.mockReset();
    mockRemoveQueries.mockReset();
  });

  it.each([
    ['a signed-out viewer', { id: 'viewer-a', status: 'unauthenticated' }, 'Session ended'],
    [
      'a non-admin viewer',
      { id: 'viewer-a', status: 'authenticated', isAdmin: false },
      'Admin access required',
    ],
    ['a pending viewer', { status: 'loading' }, 'Checking session'],
  ])('does not render token rows for %s', (_label, viewer, expectedTitle) => {
    mockListTokens = [mockTokenRow];
    mockAdminReadProxyDeps();
    (useBrowserViewer as unknown as jest.Mock).mockReturnValue(viewer);
    mockUseStateIndex = 0;
    mockQueryEnabledOptions.length = 0;
    const html = renderToStaticMarkup(createElement(AdminReadProxyPage));
    const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
    expect(document.body.textContent).not.toContain('Sensitive token label');
    expect(document.body.textContent).toContain(expectedTitle);
    expect(mockQueryEnabledOptions.at(-1)).toBe(false);
  });

  it('clears token rows and cached token metadata on a peer-tab sign-out', async () => {
    mockListTokens = [mockTokenRow];
    try {
      await withMountedPage(async container => {
        mockQueryEnabledOptions.length = 0;
        expect(container.textContent).toContain('Sensitive token label');
        act(() => {
          const win = (
            globalThis as unknown as {
              window: { Event: typeof Event; dispatchEvent: (event: Event) => boolean };
            }
          ).window;
          const event = new win.Event('storage');
          Object.assign(event, {
            key: 'nextauth.message',
            newValue: peerSignOutNotice,
            storageArea: null,
          });
          win.dispatchEvent(event);
        });
        await flush();
        expect(container.textContent).not.toContain('Sensitive token label');
        expect(container.textContent).toContain('Session ended');
        expect(mockCancelQueries).toHaveBeenCalledWith({ queryKey: ['listTokens'] });
        expect(mockRemoveQueries).toHaveBeenCalledWith({ queryKey: ['listTokens'] });
        expect(mockCancelQueries).toHaveBeenCalledWith({ queryKey: ['getPermissions'] });
        expect(mockRemoveQueries).toHaveBeenCalledWith({ queryKey: ['getPermissions'] });
        expect(mockQueryEnabledOptions.at(-1)).toBe(false);
      });
    } finally {
      mockListTokens = [];
    }
  });

  it('clears cached permissions and tokens before enabling the next viewer queries', async () => {
    mockListTokens = [mockTokenRow];
    try {
      await withMountedPage(async (container, rerender) => {
        expect(container.textContent).toContain('Sensitive token label');
        mockCancelQueries.mockClear();
        mockRemoveQueries.mockClear();
        mockQueryEnabledOptions.length = 0;
        mockTimeline.length = 0;

        (useBrowserViewer as unknown as jest.Mock).mockReturnValue({ id: 'viewer-b' });
        await rerender();

        const enabledQueryIndex = mockTimeline.indexOf('query:true');
        expect(enabledQueryIndex).toBeGreaterThanOrEqual(0);
        expect(mockTimeline.lastIndexOf('cancel')).toBeGreaterThanOrEqual(0);
        expect(mockTimeline.lastIndexOf('remove')).toBeGreaterThanOrEqual(0);
        expect(mockTimeline.lastIndexOf('cancel')).toBeLessThan(enabledQueryIndex);
        expect(mockTimeline.lastIndexOf('remove')).toBeLessThan(enabledQueryIndex);
        expect(mockCancelQueries).toHaveBeenCalledWith({ queryKey: ['getPermissions'] });
        expect(mockRemoveQueries).toHaveBeenCalledWith({ queryKey: ['getPermissions'] });
        expect(mockCancelQueries).toHaveBeenCalledWith({ queryKey: ['listTokens'] });
        expect(mockRemoveQueries).toHaveBeenCalledWith({ queryKey: ['listTokens'] });
        expect(mockQueryEnabledOptions.at(-1)).toBe(true);
      });
    } finally {
      mockListTokens = [];
    }
  });

  it('keeps the session-ended card after a peer sign-out clears the resolved viewer', async () => {
    mockListTokens = [mockTokenRow];
    try {
      await withMountedPage(async container => {
        (useBrowserViewer as unknown as jest.Mock).mockReturnValue({ status: 'loading' });
        act(() => {
          const win = (
            globalThis as unknown as {
              window: { Event: typeof Event; dispatchEvent: (event: Event) => boolean };
            }
          ).window;
          const event = new win.Event('storage');
          Object.assign(event, {
            key: 'nextauth.message',
            newValue: peerSignOutNotice,
            storageArea: null,
          });
          win.dispatchEvent(event);
        });
        await flush();
        expect(container.textContent).toContain('Session ended');
        expect(container.textContent).not.toContain('Checking session');
      });
    } finally {
      mockListTokens = [];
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
