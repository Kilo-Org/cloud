// The client hooks are stubbed before the card is loaded: the view renders
// without them, and the container only runs in the browser.
jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

jest.mock('next-auth/react', () => ({ signIn: jest.fn() }));

// The dialog primitives are stubbed so the usage-limit content renders as
// plain markup: Radix portals its content, which no server renderer emits.
jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children }: { children: ReactNode }) => children,
  DialogContent: ({ children }: { children: ReactNode }) => children,
  DialogHeader: ({ children }: { children: ReactNode }) => children,
  DialogTitle: ({ children }: { children: ReactNode }) => children,
  DialogDescription: ({ children }: { children: ReactNode }) => children,
  DialogFooter: ({ children }: { children: ReactNode }) => children,
}));

import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { OpenAiChatGptCardView, type OpenAiChatGptCardViewProps } from './OpenAiChatGptCard';
import type { OpenAiChatGptStatus } from '@/lib/openai-chatgpt/status';
import { CHATGPT_USAGE_SETTINGS_URL } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/usage-limit';

const ORG_ID = '00000000-0000-4000-8000-000000000001';

type StatusMutationOptions = {
  onMutate?: () => Promise<unknown> | unknown;
  onSuccess?: (status: OpenAiChatGptStatus) => unknown;
  onError?: (error: unknown) => unknown;
  onSettled?: (status: OpenAiChatGptStatus | undefined) => unknown;
};
const mockStatusQueryOptions = jest.fn((input: unknown, options: Record<string, unknown> = {}) => ({
  queryKey: ['openAiChatGpt', 'status', input],
  queryFn: async () => undefined,
  ...options,
}));
const mockMutationOptions = jest.fn((options: Record<string, unknown> = {}) => ({
  ...options,
  mutationFn: jest.fn(),
}));
const mockDisconnectMutationOptions = jest.fn((options: StatusMutationOptions = {}) => ({
  ...options,
  mutationFn: jest.fn(),
}));
const mockSetEnabledMutationOptions = jest.fn((options: StatusMutationOptions = {}) => ({
  ...options,
  mutationFn: jest.fn(),
}));
const mockTrpc = {
  openAiChatGpt: {
    status: {
      queryOptions: mockStatusQueryOptions,
      queryKey: (input: unknown) => ['openAiChatGpt', 'status', input],
    },
    disconnect: { mutationOptions: mockDisconnectMutationOptions },
    setEnabled: { mutationOptions: mockSetEnabledMutationOptions },
  },
  user: { linkAuthProvider: { mutationOptions: mockMutationOptions } },
};
const mockStatusQueryResult: {
  data: OpenAiChatGptStatus | undefined;
  isError: boolean;
  refetch: () => Promise<void>;
} = { data: undefined, isError: false, refetch: async () => undefined };
const mockUseMutationResult = {
  mutate: jest.fn(),
  mutateAsync: jest.fn(async () => undefined),
  isPending: false,
  isError: false,
  error: undefined,
  reset: jest.fn(),
};
const mockSetQueryData = jest.fn();
const mockInvalidateQueries = jest.fn();
const mockCancelQueries = jest.fn();
const mockQueryClient = {
  setQueryData: mockSetQueryData,
  invalidateQueries: mockInvalidateQueries,
  cancelQueries: mockCancelQueries,
};
jest.mock('@/lib/trpc/utils', () => ({ useTRPC: () => mockTrpc }));
jest.mock('@tanstack/react-query', () => ({
  useQuery: () => mockStatusQueryResult,
  useMutation: () => mockUseMutationResult,
  useQueryClient: () => mockQueryClient,
}));
jest.mock('@/components/profile/SignInMethodCodeDialog', () => ({
  SignInMethodCodeDialog: () => null,
}));

const CONNECTED_AT = '2026-09-16T12:00:00.000Z';
const RECONNECT_MESSAGE = 'Your ChatGPT connection has expired. Reconnect to continue.';
const CONNECT_LABEL = 'Sign in with ChatGPT';

function render(props: OpenAiChatGptCardViewProps): string {
  return renderToStaticMarkup(createElement(OpenAiChatGptCardView, props));
}

function renderStatus(status: OpenAiChatGptStatus): string {
  return render({ status });
}

/** The class attribute of the reserved-height body wrapper. */
function bodyClass(html: string): string | undefined {
  return html.match(/class="([^"]*min-h-\[7rem\][^"]*)"/)?.[1];
}

/** The opening tag of the reserved-height body wrapper. */
const BODY_WRAPPER_OPEN = '<div class="flex min-h-[7rem] flex-col justify-center gap-3">';

/** True when `needle` renders inside the element opened by `openTag`. */
function containsElement(html: string, openTag: string, needle: string): boolean {
  const start = html.indexOf(openTag);
  const target = html.indexOf(needle);
  if (start < 0 || target < start) return false;

  const div = /<\/?div\b/g;
  div.lastIndex = start;
  let depth = 0;
  let match: RegExpExecArray | null;
  while ((match = div.exec(html))) {
    if (match[0] === '</div') {
      depth -= 1;
      if (depth === 0) return target < match.index;
    } else {
      depth += 1;
    }
  }
  return false;
}

/** The class attribute of the card container itself. */
function cardClass(html: string): string | undefined {
  return html.match(/^<div class="([^"]*)"/)?.[1];
}

/** The card header title text. `CardTitle` renders as `<div class="type-heading">`. */
function cardTitle(html: string): string | undefined {
  return html.match(/class="type-heading">([^<]*)</)?.[1];
}

const STATES: Array<{ label: string; html: string }> = [
  { label: 'loading', html: render({ status: undefined }) },
  { label: 'disconnected', html: renderStatus({ state: 'disconnected' }) },
  {
    label: 'connected',
    html: renderStatus({
      state: 'connected',
      email: 'user@example.com',
      subject: 'subject-1',
      connectedAt: CONNECTED_AT,
    }),
  },
  {
    label: 'expired',
    html: renderStatus({
      state: 'error',
      email: 'user@example.com',
      subject: 'subject-1',
      connectedAt: CONNECTED_AT,
      errorMessage: RECONNECT_MESSAGE,
    }),
  },
  {
    label: 'declined authorization',
    html: render({
      status: { state: 'disconnected' },
      authErrorCode: 'access_denied',
    }),
  },
  {
    label: 'connect failed',
    html: render({ status: { state: 'disconnected' }, authErrorCode: 'connect_failed' }),
  },
  {
    label: 'declined reconnect with a stored connection',
    html: render({
      status: {
        state: 'error',
        email: 'user@example.com',
        subject: 'subject-1',
        connectedAt: CONNECTED_AT,
        errorMessage: RECONNECT_MESSAGE,
      },
      authErrorCode: 'access_denied',
    }),
  },
  {
    label: 'disconnect failed',
    html: render({
      status: {
        state: 'connected',
        email: 'user@example.com',
        subject: 'subject-1',
        connectedAt: CONNECTED_AT,
      },
      hasDisconnectError: true,
    }),
  },
  {
    label: 'status query failed',
    html: render({ status: undefined, hasLoadError: true }),
  },
  {
    label: 'connecting',
    html: render({ status: { state: 'disconnected' }, isConnecting: true }),
  },
  {
    label: 'disconnecting',
    html: render({
      status: {
        state: 'connected',
        email: 'user@example.com',
        subject: 'subject-1',
        connectedAt: CONNECTED_AT,
      },
      isDisconnecting: true,
    }),
  },
];

describe('OpenAiChatGptCard title', () => {
  it('names the ChatGPT connection so it never reads as the pasted OpenAI API key entry below it', () => {
    for (const state of STATES) {
      expect(cardTitle(state.html)).toBe('OpenAI (ChatGPT subscription)');
    }
  });
});

describe('OpenAiChatGptCard disconnected state', () => {
  it('explains the subscription connection and offers one connect action', () => {
    const html = renderStatus({ state: 'disconnected' });

    expect(html).toContain('OpenAI');
    expect(html).toContain('ChatGPT subscription');
    expect(html).toContain('No API key needed.');
    expect(html.match(/Sign in with ChatGPT/g)).toHaveLength(1);
    expect(html).not.toContain('Disconnect');
  });
});

describe('OpenAiChatGptCard connected state', () => {
  it('shows the connected indicator, the email, the date and one disconnect action', () => {
    const html = renderStatus({
      state: 'connected',
      email: 'user@example.com',
      subject: 'subject-1',
      connectedAt: CONNECTED_AT,
    });

    expect(html).toContain('Connected');
    expect(html).toContain('Connected as user@example.com');
    expect(html).toContain('Connected on Sep 16, 2026');
    expect(html.match(/Disconnect/g)).toHaveLength(1);
    expect(html).not.toContain(CONNECT_LABEL);
  });

  it('shows the Use for requests switch beside the Connected badge while enabled', () => {
    const html = renderStatus({
      state: 'connected',
      email: 'user@example.com',
      subject: 'subject-1',
      connectedAt: CONNECTED_AT,
      enabled: true,
    });

    expect(html).toContain('Use for requests');
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('>Connected<');
    expect(html).not.toContain('Turned off');
  });

  it('shows the Turned off badge and note, with the switch off, when disabled', () => {
    const html = renderStatus({
      state: 'connected',
      email: 'user@example.com',
      subject: 'subject-1',
      connectedAt: CONNECTED_AT,
      enabled: false,
    });

    expect(html).toContain('>Turned off<');
    expect(html).toContain('Use for requests');
    expect(html).toContain('aria-checked="false"');
    expect(html).not.toContain('>Connected<');
    expect(html.match(/Disconnect/g)).toHaveLength(1);
  });

  it('does not show the switch for an expired connection', () => {
    const html = renderStatus({
      state: 'error',
      email: 'user@example.com',
      connectedAt: CONNECTED_AT,
      errorMessage: RECONNECT_MESSAGE,
    });

    expect(html).not.toContain('Use for requests');
  });

  it('falls back to the account subject when the token has no email claim', () => {
    const html = renderStatus({
      state: 'connected',
      subject: 'subject-1',
      connectedAt: CONNECTED_AT,
    });

    expect(html).toContain('Connected as subject-1');
  });
});

describe('OpenAiChatGptCard expired state', () => {
  it('shows the stored message with a reconnect and a disconnect action', () => {
    const html = renderStatus({
      state: 'error',
      email: 'user@example.com',
      connectedAt: CONNECTED_AT,
      errorMessage: RECONNECT_MESSAGE,
    });

    expect(html).toContain(RECONNECT_MESSAGE);
    expect(html.match(/Reconnect with ChatGPT/g)).toHaveLength(1);
    expect(html.match(/>Disconnect</g)).toHaveLength(1);
  });
});

describe('OpenAiChatGptCard disconnect failure', () => {
  it('keeps one disconnect action so the click can be retried', () => {
    const html = render({
      status: {
        state: 'connected',
        email: 'user@example.com',
        subject: 'subject-1',
        connectedAt: CONNECTED_AT,
      },
      hasDisconnectError: true,
    });

    expect(html.replace(/&#x27;/g, "'")).toContain("We couldn't disconnect ChatGPT. Try again.");
    expect(html.match(/Disconnect/g)).toHaveLength(1);
  });
});

describe('OpenAiChatGptCard returned authorization errors', () => {
  const STORED_RECONNECT_STATUS: OpenAiChatGptStatus = {
    state: 'error',
    email: 'user@example.com',
    subject: 'subject-1',
    connectedAt: CONNECTED_AT,
    errorMessage: RECONNECT_MESSAGE,
  };

  it('shows the declined copy in the stored reconnect body, keeping its reconnect and disconnect actions', () => {
    const html = render({
      status: STORED_RECONNECT_STATUS,
      authErrorCode: 'access_denied',
    });

    expect(html.replace(/&#x27;/g, "'")).toContain('ChatGPT was not connected. Try again.');
    expect(html).toContain('data-slot="alert"');
    // The stored connection keeps its badge and its one-click actions.
    expect(html).toContain('Needs reconnect');
    expect(html.match(/Reconnect with ChatGPT/g)).toHaveLength(1);
    expect(html.match(/>Disconnect</g)).toHaveLength(1);
    // The returned failure is the body's single message: it replaces the
    // stored failure text instead of stacking a second row that would grow the
    // card and move the key list below it.
    expect(html).not.toContain(RECONNECT_MESSAGE);
  });

  it('shows the generic copy with the stored status for any other code', () => {
    const html = render({ status: STORED_RECONNECT_STATUS, authErrorCode: 'server_error' });

    expect(html.replace(/&#x27;/g, "'")).toContain("We couldn't connect ChatGPT. Try again.");
    expect(html).toContain('Needs reconnect');
    expect(html.match(/Reconnect with ChatGPT/g)).toHaveLength(1);
    expect(html.match(/>Disconnect</g)).toHaveLength(1);
  });

  it('names the expired linking session instead of the generic connect failure', () => {
    const html = render({ status: { state: 'disconnected' }, authErrorCode: 'TURNSTILE_REQUIRED' });

    expect(html).toContain('ChatGPT was not connected in time. Try again.');
    expect(html.match(/>Try again</g)).toHaveLength(1);
  });

  it('offers the promised Try again retry when the linking session fails', () => {
    const html = render({ status: { state: 'disconnected' }, authErrorCode: 'connect_failed' });

    expect(html.replace(/&#x27;/g, "'")).toContain("We couldn't connect ChatGPT. Try again.");
    // One retry control only, labelled with the action the message promises.
    expect(html.match(/>Try again</g)).toHaveLength(1);
    expect(html).not.toContain('>Sign in with ChatGPT<');
  });

  it('offers Try again for a declined authorization with no stored connection', () => {
    const html = render({ status: { state: 'disconnected' }, authErrorCode: 'access_denied' });

    expect(html.replace(/&#x27;/g, "'")).toContain('ChatGPT was not connected. Try again.');
    // The failure copy is the body's message, so the connect pitch is not
    // stacked under it.
    expect(html).not.toContain('No API key needed.');
    expect(html.match(/>Try again</g)).toHaveLength(1);
    expect(html).not.toContain('>Sign in with ChatGPT<');
  });

  it('keeps the plain connect label when the disconnected card has no error', () => {
    const html = renderStatus({ state: 'disconnected' });

    expect(html.match(/Sign in with ChatGPT/g)).toHaveLength(1);
    expect(html).not.toContain('>Try again<');
  });

  it('reports the stored live connection when a declined attempt is reported late', () => {
    const html = render({
      status: {
        state: 'connected',
        email: 'user@example.com',
        subject: 'subject-1',
        connectedAt: CONNECTED_AT,
      },
      authErrorCode: 'access_denied',
    });

    // A live connection has nothing to recover, and a failure alert beside
    // 'Connected as ...' would contradict it: the card reports the connection.
    expect(html).not.toContain('data-slot="alert"');
    expect(html).toContain('Connected as user@example.com');
    expect(html.match(/>Disconnect</g)).toHaveLength(1);
  });
});

describe('OpenAiChatGptCard loading state', () => {
  it('renders the reserved-height skeleton instead of any action', () => {
    const html = render({ status: undefined });

    expect(html).toContain('data-slot="skeleton"');
    expect(html).not.toContain(CONNECT_LABEL);
    expect(html).not.toContain('Disconnect');
    expect(html).not.toContain('Reconnect');
  });

  it('offers a retry instead of a stuck skeleton when the status query failed', () => {
    const html = render({ status: undefined, hasLoadError: true });

    expect(html.replace(/&#x27;/g, "'")).toContain(
      "We couldn't load your ChatGPT connection. Try again."
    );
    expect(html.match(/>Try again</g)).toHaveLength(1);
    expect(html).not.toContain('data-slot="skeleton"');
  });
});

describe('OpenAiChatGptCard in-progress states', () => {
  it('shows the redirecting label and blocks a second connect click while connecting', () => {
    const html = render({ status: { state: 'disconnected' }, isConnecting: true });

    expect(html).toContain('Redirecting to ChatGPT...');
    expect(html).not.toContain('>Sign in with ChatGPT<');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Redirecting to ChatGPT\.\.\.<\/button>/);
  });

  it('shows the redirecting label for the reconnect action', () => {
    const html = render({
      status: {
        state: 'error',
        email: 'user@example.com',
        connectedAt: CONNECTED_AT,
        errorMessage: RECONNECT_MESSAGE,
      },
      isConnecting: true,
    });

    expect(html).toContain('Redirecting to ChatGPT...');
    expect(html).not.toContain('>Reconnect with ChatGPT<');
  });

  it('shows the redirecting label on the stored connect action after a failed authorization', () => {
    const html = render({
      status: { state: 'disconnected' },
      authErrorCode: 'connect_failed',
      isConnecting: true,
    });

    expect(html).toContain('Redirecting to ChatGPT...');
    expect(html).not.toContain('>Try again<');
  });

  it('shows the disconnecting label and blocks a second disconnect click while disconnecting', () => {
    const html = render({
      status: {
        state: 'connected',
        email: 'user@example.com',
        subject: 'subject-1',
        connectedAt: CONNECTED_AT,
      },
      isDisconnecting: true,
    });

    expect(html).toContain('Disconnecting...');
    expect(html).not.toContain('>Disconnect<');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Disconnecting\.\.\.<\/button>/);
  });

  it('shows the disconnecting label on the failed-disconnect retry action', () => {
    const html = render({
      status: {
        state: 'connected',
        email: 'user@example.com',
        subject: 'subject-1',
        connectedAt: CONNECTED_AT,
      },
      hasDisconnectError: true,
      isDisconnecting: true,
    });

    expect(html).toContain('Disconnecting...');
    expect(html).not.toContain('>Disconnect<');
  });
});

describe('OpenAiChatGptCard layout', () => {
  it('keeps the same card and body container classes in every state', () => {
    const cardClasses = new Set(STATES.map(state => cardClass(state.html)));
    const bodyClasses = new Set(STATES.map(state => bodyClass(state.html)));

    expect(STATES).toHaveLength(11);
    expect(cardClasses.size).toBe(1);
    expect(bodyClasses.size).toBe(1);
    expect([...cardClasses][0]).toBeDefined();
    expect([...bodyClasses][0]).toContain('min-h-[7rem]');
  });

  it('keeps the same content padding in every state', () => {
    for (const state of STATES) {
      expect(state.html).toContain('class="p-6 pt-0"');
    }
  });

  it('reserves the status column in every state so the title wraps the same with and without a badge', () => {
    for (const state of STATES) {
      expect(state.html).toContain('min-w-[7.625rem]');
    }
  });

  it('renders the returned-error alert inside the reserved body height', () => {
    const html = render({
      status: { state: 'disconnected' },
      authErrorCode: 'access_denied',
    });
    const wrapperOpen = html.indexOf(BODY_WRAPPER_OPEN);
    const alert = html.indexOf('data-slot="alert"');

    // Inside the wrapper the alert is covered by the reservation in every
    // state; as a sibling above it the alert would add a row and push the key
    // list below the card down when it mounts.
    expect(alert).toBeGreaterThan(wrapperOpen);
    expect(containsElement(html, BODY_WRAPPER_OPEN, 'data-slot="alert"')).toBe(true);
  });
});

describe('startOpenAiChatGptConnect', () => {
  const originalFetch = global.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  let mockFetch: jest.Mock<typeof fetch>;
  let mockAssign: jest.Mock;

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    mockFetch = jest.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({ url: 'https://auth.openai.com/api/accounts/authorize?state=s1' }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        )
    );
    mockAssign = jest.fn();
    global.fetch = mockFetch as unknown as typeof fetch;
    (globalThis as { window?: unknown }).window = { location: { assign: mockAssign } };
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  async function loadConnect() {
    const connect = await import('@/lib/auth/openai/connect');
    const nextAuth = await import('next-auth/react');
    return {
      startOpenAiChatGptConnect: connect.startOpenAiChatGptConnect,
      signIn: jest.mocked(nextAuth.signIn),
    };
  }

  it('creates the account-linking session before starting standalone OpenAI authorization', async () => {
    const { startOpenAiChatGptConnect, signIn } = await loadConnect();
    const createLinkingSession = jest.fn(async () => ({}));

    await startOpenAiChatGptConnect(createLinkingSession);

    expect(createLinkingSession).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledWith('/api/auth/openai/connect/start', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    });
    expect(mockAssign).toHaveBeenCalledWith(
      'https://auth.openai.com/api/accounts/authorize?state=s1'
    );
    expect(signIn).not.toHaveBeenCalled();
    expect(createLinkingSession.mock.invocationCallOrder[0]).toBeLessThan(
      mockFetch.mock.invocationCallOrder[0]
    );
  });

  it('throws and does not navigate when the standalone start endpoint fails', async () => {
    const { startOpenAiChatGptConnect } = await loadConnect();
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'FORBIDDEN' }), { status: 403 })
    );
    const createLinkingSession = jest.fn(async () => ({}));

    await expect(startOpenAiChatGptConnect(createLinkingSession)).rejects.toThrow(
      'Failed to start ChatGPT connection'
    );
    expect(mockAssign).not.toHaveBeenCalled();
  });

  it('does not start the OpenAI authorization when the linking session fails', async () => {
    const { startOpenAiChatGptConnect, signIn } = await loadConnect();
    const createLinkingSession = jest.fn(async () => {
      throw new Error('linking session failed');
    });

    await expect(startOpenAiChatGptConnect(createLinkingSession)).rejects.toThrow(
      'linking session failed'
    );
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockAssign).not.toHaveBeenCalled();
    expect(signIn).not.toHaveBeenCalled();
  });
});

describe('OpenAiChatGptCard status query', () => {
  async function renderContainer(organizationId: string): Promise<string> {
    jest.resetModules();
    const [card, react, server] = await Promise.all([
      import('./OpenAiChatGptCard'),
      import('react'),
      import('react-dom/server'),
    ]);
    return server.renderToStaticMarkup(
      react.createElement(card.OpenAiChatGptCard, {
        organizationId,
        codeChallenge: null,
        onCodeChallengeChange: () => undefined,
      })
    );
  }

  beforeEach(() => {
    mockStatusQueryOptions.mockClear();
    mockDisconnectMutationOptions.mockClear();
    mockSetEnabledMutationOptions.mockClear();
    mockSetQueryData.mockClear();
    mockInvalidateQueries.mockClear();
    mockCancelQueries.mockClear();
    mockStatusQueryResult.data = undefined;
    mockStatusQueryResult.isError = false;
  });

  it('isolates the connection status read and retries only transient failures', async () => {
    await renderContainer(ORG_ID);
    // `renderContainer` resets the module registry before loading the card, so the
    // retry helpers must come from that same registry to match by reference.
    const { accountQueryRetryDelay, retryTransientAccountQuery } =
      await import('@/components/profile/account-query-retry');

    expect(mockStatusQueryOptions).toHaveBeenCalledWith(
      { organizationId: ORG_ID },
      {
        trpc: { context: { skipBatch: true } },
        retry: retryTransientAccountQuery,
        retryDelay: accountQueryRetryDelay,
      }
    );
  });

  it('keeps showing hydrated status when a background refetch fails', async () => {
    mockStatusQueryResult.data = {
      state: 'connected',
      email: 'user@example.com',
      connectedAt: CONNECTED_AT,
    };
    mockStatusQueryResult.isError = true;

    const html = await renderContainer(ORG_ID);

    expect(html).toContain('Connected as user@example.com');
    expect(html).not.toContain("We couldn't load your ChatGPT connection. Try again.");
  });

  it('writes the disconnect response to the status cache before invalidating', async () => {
    await renderContainer(ORG_ID);
    const options = mockDisconnectMutationOptions.mock.calls[0]?.[0];
    const disconnected: OpenAiChatGptStatus = { state: 'disconnected' };
    const statusKey = ['openAiChatGpt', 'status', { organizationId: ORG_ID }];

    await options?.onMutate?.();
    options?.onSuccess?.(disconnected);

    expect(mockCancelQueries).toHaveBeenCalledWith({ queryKey: statusKey });
    expect(mockSetQueryData).toHaveBeenCalledWith(statusKey, disconnected);
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: statusKey });
    expect(mockSetQueryData.mock.invocationCallOrder[0]).toBeLessThan(
      mockInvalidateQueries.mock.invocationCallOrder[0]
    );
  });

  it('writes the setEnabled response to the status cache before invalidating', async () => {
    await renderContainer(ORG_ID);
    const options = mockSetEnabledMutationOptions.mock.calls[0]?.[0];
    const disabled: OpenAiChatGptStatus = {
      state: 'connected',
      email: 'user@example.com',
      connectedAt: CONNECTED_AT,
      enabled: false,
    };
    const statusKey = ['openAiChatGpt', 'status', { organizationId: ORG_ID }];

    await options?.onMutate?.();
    options?.onSuccess?.(disabled);
    options?.onSettled?.(disabled);

    expect(mockCancelQueries).toHaveBeenCalledWith({ queryKey: statusKey });
    expect(mockSetQueryData).toHaveBeenCalledWith(statusKey, disabled);
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: statusKey });
    expect(mockSetQueryData.mock.invocationCallOrder[0]).toBeLessThan(
      mockInvalidateQueries.mock.invocationCallOrder[0]
    );
  });
});

describe('OpenAiChatGptCard usage limit', () => {
  const USAGE_LIMIT = { reachedAt: '2026-09-16T13:00:00.000Z', resetsAt: null, code: null };
  const USAGE_LIMIT_TITLE = 'ChatGPT usage limit reached';
  const USAGE_LINK_SUMMARY = 'View and manage your ChatGPT usage';

  /**
   * Renders through a fresh module registry, because @swc/jest emits the static
   * imports before the `jest.mock` calls: the stubbed dialog only applies to a
   * module that is required after the stub is registered.
   */
  async function renderWithStubbedDialog(props: OpenAiChatGptCardViewProps): Promise<string> {
    jest.resetModules();
    const [card, react, server] = await Promise.all([
      import('./OpenAiChatGptCard'),
      import('react'),
      import('react-dom/server'),
    ]);
    return server.renderToStaticMarkup(react.createElement(card.OpenAiChatGptCardView, props));
  }

  it('shows the usage-limit message for a connection whose recorded limit is current', async () => {
    const html = await renderWithStubbedDialog({
      status: {
        state: 'connected',
        email: 'user@example.com',
        connectedAt: CONNECTED_AT,
        usageLimit: USAGE_LIMIT,
      },
    });

    expect(html).toContain(USAGE_LIMIT_TITLE);
    expect(html).toContain('Review your usage settings in ChatGPT.');
    expect(html).toContain('Buy Kilo credits instead');
    expect(html).toContain(CHATGPT_USAGE_SETTINGS_URL);
  });

  it('hides the usage-limit message once it is dismissed', async () => {
    const html = await renderWithStubbedDialog({
      status: {
        state: 'connected',
        email: 'user@example.com',
        connectedAt: CONNECTED_AT,
        usageLimit: USAGE_LIMIT,
      },
      isUsageLimitDismissed: true,
    });

    expect(html).not.toContain(USAGE_LIMIT_TITLE);
  });

  it('shows no usage-limit message without a recorded limit', () => {
    const html = renderStatus({
      state: 'connected',
      email: 'user@example.com',
      connectedAt: CONNECTED_AT,
    });

    expect(html).not.toContain(USAGE_LIMIT_TITLE);
  });

  it('offers the usage link while the connection is live and not otherwise', () => {
    const connected = renderStatus({
      state: 'connected',
      email: 'user@example.com',
      connectedAt: CONNECTED_AT,
    });
    expect(connected).toContain(USAGE_LINK_SUMMARY);
    expect(connected).toContain(CHATGPT_USAGE_SETTINGS_URL);

    expect(renderStatus({ state: 'disconnected' })).not.toContain(USAGE_LINK_SUMMARY);
  });
});
