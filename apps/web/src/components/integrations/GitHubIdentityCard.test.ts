import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';

const mockMutationOptions: Record<
  string,
  { onSuccess?: () => void; onError?: (error: Error) => void }
> = {};
const mockMutationCalls: Array<{ op: string; input: unknown }> = [];
const mockInvalidateQueries = jest.fn(async () => undefined);
const mockSetSigningKey = jest.fn<(input: unknown, options?: unknown) => Promise<unknown>>();
const mockConfirm = jest.fn<(options: unknown) => Promise<boolean>>(async () => true);
const mockToastSuccess = jest.fn();

jest.mock('@tanstack/react-query', () => ({
  useMutation: (options: {
    __op?: string;
    onSuccess?: () => void;
    onError?: (error: Error) => void;
  }) => {
    const op = options.__op ?? 'unknown';
    mockMutationOptions[op] = options;
    return {
      isPending: false,
      mutate: (input: unknown) => {
        mockMutationCalls.push({ op, input });
        options.onSuccess?.();
      },
    };
  },
  useQuery: () => ({
    data: undefined,
    isLoading: false,
    isError: false,
  }),
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    githubApps: {
      getUserAuthorization: {
        queryOptions: () => ({}),
        queryKey: () => ['githubApps', 'getUserAuthorization'],
      },
      connectUserAuthorization: {
        mutationOptions: (options: object) => ({ ...options, __op: 'connect' }),
      },
      disconnectUserAuthorization: {
        mutationOptions: (options: object) => ({ ...options, __op: 'disconnect' }),
      },
      generateUserSigningKey: {
        mutationOptions: (options: object) => ({ ...options, __op: 'generate' }),
      },
      removeUserSigningKey: {
        mutationOptions: (options: object) => ({ ...options, __op: 'remove' }),
      },
    },
  }),
  useRawTRPCClient: () => ({
    githubApps: { setUserSigningKey: { mutate: mockSetSigningKey } },
  }),
}));

jest.mock('@/components/ui/confirm', () => ({ useConfirm: () => mockConfirm }));
jest.mock('sonner', () => ({ toast: { success: mockToastSuccess, error: jest.fn() } }));
jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));
jest.mock('@/components/ui/card', () => {
  const Box = ({ children }: { children?: React.ReactNode }) => children;
  return {
    Card: Box,
    CardHeader: Box,
    CardTitle: Box,
    CardDescription: Box,
    CardContent: Box,
  };
});
jest.mock('@/components/ui/button', () => ({
  Button: (props: {
    children?: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
    type?: 'button' | 'submit';
  }) =>
    React.createElement(
      'button',
      { type: props.type ?? 'button', onClick: props.onClick, disabled: props.disabled },
      props.children
    ),
}));
jest.mock('@/components/ui/input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) =>
    React.createElement('input', props),
}));
jest.mock('@/components/ui/label', () => ({
  Label: ({ children, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) =>
    React.createElement('label', props, children),
}));
jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children?: React.ReactNode }) => children,
}));
jest.mock('@/components/ui/alert', () => {
  const Box = ({ children }: { children?: React.ReactNode }) => children;
  return { Alert: Box, AlertDescription: Box };
});

const IDENTITY = {
  authorizationId: '11111111-1111-4111-8111-111111111111',
  credentialVersion: 4,
  githubLogin: 'octocat',
  revokedAt: null,
  credentialSource: 'github_app' as 'github_app' | 'provided_token',
  expiresAt: null,
  connected: true,
  revoked: false,
  signingKeyVersion: 2,
  signingKeyEnabled: true,
  reconnectRequired: false,
  signingKey: null as { publicKey: string; updatedAt: string | null } | null,
  commitEmail: '42+octocat@users.noreply.github.com',
};

function setIdentity(
  identity: typeof IDENTITY | undefined,
  state: { isLoading?: boolean; isError?: boolean } = {}
) {
  const reactQuery = jest.requireMock('@tanstack/react-query') as {
    useQuery: jest.Mock;
  };
  reactQuery.useQuery = jest.fn(() => ({
    data: identity,
    isLoading: state.isLoading ?? false,
    isError: state.isError ?? false,
  })) as never;
}

async function renderCard() {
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

  const { createRoot } = await import('react-dom/client');
  const { GitHubIdentityCard } = await import('./GitHubIdentityCard');
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing root');
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(GitHubIdentityCard, { isInstalled: true }));
  });
  return {
    container,
    async cleanup() {
      await act(async () => root.unmount());
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

function findButton(container: Element, label: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find(element =>
    element.textContent?.includes(label)
  );
  if (!button) throw new Error(`Missing button: ${label}`);
  return button as HTMLButtonElement;
}

afterEach(() => {
  mockMutationCalls.length = 0;
  mockSetSigningKey.mockReset();
  mockConfirm.mockClear();
  mockToastSuccess.mockClear();
});

describe('GitHubIdentityCard commit signing', () => {
  test('hides the signing section for an account that is not enabled', async () => {
    setIdentity({ ...IDENTITY, signingKeyEnabled: false, signingKey: null });
    const { container, cleanup } = await renderCard();
    try {
      expect(container.textContent).not.toContain('Commit signing key');
      expect(container.textContent).not.toContain('Generate signing key');
    } finally {
      await cleanup();
    }
  });

  test('offers removal but no generation when a stored key belongs to a disabled account', async () => {
    setIdentity({
      ...IDENTITY,
      signingKeyEnabled: false,
      signingKey: { publicKey: 'ssh-ed25519 AAAA', updatedAt: null },
    });
    const { container, cleanup } = await renderCard();
    try {
      expect(container.textContent).toContain('Commit signing key (optional)');
      expect(container.textContent).not.toContain('Generate signing key');
      expect(container.textContent).not.toContain('Generate new key');
      expect(container.textContent).not.toContain('Provide your own key');
      expect(container.textContent).toContain('Remove key');
      expect(container.textContent).toContain(
        'Commit signing is not enabled for this account. You can still remove the stored key.'
      );
    } finally {
      await cleanup();
    }
  });

  test('offers generation and a paste path but no setup link before a key exists', async () => {
    setIdentity(IDENTITY);
    const { container, cleanup } = await renderCard();
    try {
      expect(container.textContent).toContain('Commit signing key (optional)');
      expect(container.textContent).toContain('Generate signing key');
      expect(container.textContent).toContain('Provide your own key');
      expect(container.querySelector('a[href="https://github.com/settings/ssh/new"]')).toBeNull();
    } finally {
      await cleanup();
    }
  });

  test('keeps the public key, committer email, and GitHub setup link visible after reload', async () => {
    setIdentity({
      ...IDENTITY,
      signingKey: {
        publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey',
        updatedAt: '2026-12-08T10:00:00.000Z',
      },
    });
    const { container, cleanup } = await renderCard();
    try {
      expect(container.textContent).toContain('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey');
      expect(container.textContent).toContain('42+octocat@users.noreply.github.com');
      expect(container.textContent).toContain('Signing Key');
      expect(
        container.querySelector('a[href="https://github.com/settings/ssh/new"]')?.textContent
      ).toContain('Add this public key on GitHub');
      expect(container.textContent).toContain('Generate new key');
      expect(container.textContent).toContain('Paste replacement key');
      expect(container.textContent).toContain('Remove key');
      expect(container.textContent).toContain(
        'any process inside it can ask Kilo to sign a commit'
      );
    } finally {
      await cleanup();
    }
  });

  test('generates with the current signing key revision and confirms replacement', async () => {
    setIdentity({
      ...IDENTITY,
      signingKey: { publicKey: 'ssh-ed25519 AAAA', updatedAt: null },
    });
    const { container, cleanup } = await renderCard();
    try {
      await act(async () => {
        findButton(container, 'Generate new key').click();
        await Promise.resolve();
      });
      expect(mockConfirm).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Replace your signing key?' })
      );
      expect(mockMutationCalls).toContainEqual({
        op: 'generate',
        input: { expected: { authorizationId: IDENTITY.authorizationId, signingKeyVersion: 2 } },
      });
      expect(mockToastSuccess).toHaveBeenCalledWith('Signing key generated');
    } finally {
      await cleanup();
    }
  });

  test('clears the private key textarea before awaiting the mutation', async () => {
    setIdentity(IDENTITY);
    let resolveMutation: (value: unknown) => void = () => undefined;
    mockSetSigningKey.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveMutation = resolve;
        })
    );
    const { container, cleanup } = await renderCard();
    try {
      await act(async () => {
        findButton(container, 'Provide your own key').click();
        await Promise.resolve();
      });
      const textarea = container.querySelector('textarea');
      if (!textarea) throw new Error('Missing textarea');
      textarea.value = 'test-signing-input';
      const form = container.querySelector('form');
      if (!form) throw new Error('Missing form');
      await act(async () => {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await Promise.resolve();
      });
      expect(textarea.value).toBe('');
      expect(mockSetSigningKey).toHaveBeenCalledTimes(1);
      expect(mockSetSigningKey.mock.calls[0][0]).toEqual({
        privateKey: 'test-signing-input',
        expected: { authorizationId: IDENTITY.authorizationId, signingKeyVersion: 2 },
      });
      await act(async () => {
        resolveMutation({ publicKey: 'ssh-ed25519 AAAA', signingKeyVersion: 3 });
        await Promise.resolve();
        await Promise.resolve();
      });
    } finally {
      await cleanup();
    }
  });

  test('shows the reconnect state instead of generate and paste without a generation', async () => {
    setIdentity({
      ...IDENTITY,
      reconnectRequired: true,
      signingKey: { publicKey: 'ssh-ed25519 AAAA', updatedAt: null },
    });
    const { container, cleanup } = await renderCard();
    try {
      expect(container.textContent).toContain('Commit signing key (optional)');
      expect(container.textContent).toContain(
        'Reconnect GitHub to enable commit signing. Disconnect, then connect your identity again.'
      );
      expect(container.textContent).not.toContain('Generate new key');
      expect(container.textContent).not.toContain('Paste replacement key');
      expect(container.textContent).toContain('Remove key');
    } finally {
      await cleanup();
    }
  });

  test('keeps removal but hides generate and paste for an expired connection with a stored key', async () => {
    setIdentity({
      ...IDENTITY,
      connected: false,
      revoked: true,
      credentialSource: 'provided_token',
      signingKey: { publicKey: 'ssh-ed25519 AAAA', updatedAt: null },
    });
    const { container, cleanup } = await renderCard();
    try {
      expect(container.textContent).toContain('Commit signing key (optional)');
      expect(container.textContent).toContain('Remove key');
      expect(container.textContent).not.toContain('Generate new key');
      expect(container.textContent).not.toContain('Paste replacement key');
      expect(container.textContent).toContain(
        'Connect your GitHub identity to generate or replace the signing key. You can still remove the stored key.'
      );
    } finally {
      await cleanup();
    }
  });

  test('excludes the stored key and committer address from session replay', async () => {
    setIdentity({
      ...IDENTITY,
      signingKey: { publicKey: 'ssh-ed25519 AAAAReplayTest', updatedAt: null },
    });
    const { container, cleanup } = await renderCard();
    try {
      const masked = container.querySelector('[data-ph-no-capture]');
      expect(masked).not.toBeNull();
      expect(masked?.className).toContain('ph-no-capture');
      expect(masked?.textContent).toContain('ssh-ed25519 AAAAReplayTest');
      expect(masked?.textContent).toContain('42+octocat@users.noreply.github.com');
      expect(findButton(masked as Element, 'Copy')).toBeTruthy();
    } finally {
      await cleanup();
    }
  });

  test('confirms before replacing a pasted key and keeps the input on cancel', async () => {
    setIdentity({
      ...IDENTITY,
      signingKey: { publicKey: 'ssh-ed25519 AAAA', updatedAt: null },
    });
    mockConfirm.mockResolvedValueOnce(false);
    const { container, cleanup } = await renderCard();
    try {
      await act(async () => {
        findButton(container, 'Paste replacement key').click();
        await Promise.resolve();
      });
      const textarea = container.querySelector('textarea');
      if (!textarea) throw new Error('Missing textarea');
      textarea.value = 'replacement-private-key';
      const form = container.querySelector('form');
      if (!form) throw new Error('Missing form');
      await act(async () => {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mockConfirm).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Replace your signing key?' })
      );
      expect(mockSetSigningKey).not.toHaveBeenCalled();
      expect(textarea.value).toBe('replacement-private-key');
    } finally {
      await cleanup();
    }
  });

  test('submits a confirmed pasted replacement and clears the input', async () => {
    setIdentity({
      ...IDENTITY,
      signingKey: { publicKey: 'ssh-ed25519 AAAA', updatedAt: null },
    });
    mockSetSigningKey.mockResolvedValue({ publicKey: 'ssh-ed25519 BBBB', signingKeyVersion: 3 });
    const { container, cleanup } = await renderCard();
    try {
      await act(async () => {
        findButton(container, 'Paste replacement key').click();
        await Promise.resolve();
      });
      const textarea = container.querySelector('textarea');
      if (!textarea) throw new Error('Missing textarea');
      textarea.value = 'replacement-private-key';
      const form = container.querySelector('form');
      if (!form) throw new Error('Missing form');
      await act(async () => {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mockConfirm).toHaveBeenCalledTimes(1);
      expect(mockSetSigningKey).toHaveBeenCalledWith(
        {
          privateKey: 'replacement-private-key',
          expected: { authorizationId: IDENTITY.authorizationId, signingKeyVersion: 2 },
        },
        { context: { skipBatch: true } }
      );
      expect(textarea.value).toBe('');
    } finally {
      await cleanup();
    }
  });

  test('does not render the signing section for a disconnected identity', async () => {
    setIdentity({ ...IDENTITY, connected: false, authorizationId: null as never });
    const { container, cleanup } = await renderCard();
    try {
      expect(container.textContent).not.toContain('Commit signing key');
    } finally {
      await cleanup();
    }
  });
});
