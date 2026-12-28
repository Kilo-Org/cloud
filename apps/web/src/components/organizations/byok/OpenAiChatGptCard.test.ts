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
  Dialog: ({ children, open }: { children: ReactNode; open?: boolean }) => (open ? children : null),
  DialogTrigger: 'button',
  DialogContent: ({ children }: { children: ReactNode }) => children,
  DialogHeader: ({ children }: { children: ReactNode }) => children,
  DialogTitle: ({ children }: { children: ReactNode }) => children,
  DialogDescription: ({ children }: { children: ReactNode }) => children,
  DialogFooter: ({ children }: { children: ReactNode }) => children,
}));

import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { OpenAiChatGptCardView, type OpenAiChatGptCardViewProps } from './OpenAiChatGptCard';
import type { OpenAiChatGptStatus } from '@/lib/openai-chatgpt/status';
import { CHATGPT_USAGE_SETTINGS_URL } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/usage-limit';

const CONNECTED_AT = '2026-09-16T12:00:00.000Z';
const RECONNECT_MESSAGE = 'Your ChatGPT connection has expired. Reconnect to continue.';
const CONNECT_LABEL = 'Sign in with ChatGPT';

function render(props: OpenAiChatGptCardViewProps): string {
  return renderToStaticMarkup(createElement(OpenAiChatGptCardView, props));
}

function renderStatus(status: OpenAiChatGptStatus): string {
  return render({ status });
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
      expect(parseHTML(state.html).document.querySelector('h3')?.textContent).toBe(
        'Your ChatGPT subscription'
      );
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

  it('uses the outline variant for card actions so the page keeps one primary action', () => {
    for (const state of STATES) {
      const buttons = [...state.html.matchAll(/<button([^>]*)>/g)];
      for (const [, attrs] of buttons) {
        if (attrs.includes('role="switch"')) continue;
        expect(attrs).not.toContain('bg-primary');
      }
    }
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
    expect(html).toContain('since 9/16/2026');
    expect(html.match(/Disconnect/g)).toHaveLength(1);
    expect(html).not.toContain(CONNECT_LABEL);
  });

  it('shows the Enabled switch beside the Connected badge while enabled', () => {
    const html = renderStatus({
      state: 'connected',
      email: 'user@example.com',
      subject: 'subject-1',
      connectedAt: CONNECTED_AT,
      enabled: true,
    });

    expect(html).toContain('Enabled');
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
    expect(html).toContain('Enabled');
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

    expect(html).not.toContain('Enabled');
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

  it('shows the generic copy with the stored status for an unknown code', () => {
    const html = render({ status: STORED_RECONNECT_STATUS, authErrorCode: 'unexpected_error' });

    expect(html.replace(/&#x27;/g, "'")).toContain("We couldn't connect ChatGPT. Try again.");
    expect(html).toContain('Needs reconnect');
    expect(html.match(/Reconnect with ChatGPT/g)).toHaveLength(1);
    expect(html.match(/>Disconnect</g)).toHaveLength(1);
  });

  it.each(['SIGNUP-UNAVAILABLE', 'USER-NOT-FOUND', 'signup-unavailable', 'user-not-found'])(
    'uses the connection failure copy instead of signup or account recovery copy for %s',
    authErrorCode => {
      const html = render({ status: STORED_RECONNECT_STATUS, authErrorCode });

      expect(html.replace(/&#x27;/g, "'")).toContain("We couldn't connect ChatGPT. Try again.");
      expect(html).not.toContain('complete your signup');
      expect(html).not.toContain('could not find an account');
      expect(html).toContain('Needs reconnect');
      expect(html.match(/Reconnect with ChatGPT/g)).toHaveLength(1);
      expect(html.match(/>Disconnect</g)).toHaveLength(1);
    }
  );

  it('shows specific guidance for a shared auth error with the stored status', () => {
    const html = render({
      status: STORED_RECONNECT_STATUS,
      authErrorCode: 'ACCOUNT-ALREADY-LINKED',
    });

    expect(html).toContain('This account is or was linked to another Kilo account.');
    expect(html).not.toContain("We couldn't connect ChatGPT. Try again.");
    expect(html).toContain('Needs reconnect');
    expect(html.match(/Reconnect with ChatGPT/g)).toHaveLength(1);
    expect(html.match(/>Disconnect</g)).toHaveLength(1);
  });

  it('shows specific guidance for a standard OAuth error', () => {
    const html = render({
      status: STORED_RECONNECT_STATUS,
      authErrorCode: 'OAuthCallback',
    });

    expect(html).toContain('We could not complete sign-in with your provider.');
    expect(html).not.toContain("We couldn't connect ChatGPT. Try again.");
  });

  it('shows specific guidance for a common provider OAuth error', () => {
    const html = render({
      status: STORED_RECONNECT_STATUS,
      authErrorCode: 'server_error',
    });

    expect(html).toContain('OpenAI had a temporary problem completing the connection.');
    expect(html).not.toContain("We couldn't connect ChatGPT. Try again.");
  });

  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty'])(
    'falls back to the generic copy for the object key %s',
    authErrorCode => {
      const html = render({ status: STORED_RECONNECT_STATUS, authErrorCode });

      expect(html.replace(/&#x27;/g, "'")).toContain("We couldn't connect ChatGPT. Try again.");
      expect(html).not.toContain('function');
    }
  );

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

  it('shows the failure alert beside the live connection when a declined attempt is reported late', () => {
    const html = render({
      status: {
        state: 'connected',
        email: 'user@example.com',
        subject: 'subject-1',
        connectedAt: CONNECTED_AT,
        enabled: true,
      },
      authErrorCode: 'access_denied',
    });

    expect(html).toContain('data-slot="alert"');
    expect(html).toContain('ChatGPT was not connected. Try again.');
    expect(html).toContain('Connected as user@example.com');
    expect(html).toContain('role="switch"');
    expect(html.match(/>Disconnect</g)).toHaveLength(1);
  });
});

describe('OpenAiChatGptCard loading state', () => {
  it('renders a skeleton instead of connection actions', () => {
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

describe('OpenAiChatGptCard organization scope', () => {
  it.each([{ state: 'disconnected' }, { state: 'connected', email: 'user@example.com' }] as const)(
    'makes clear that the $state subscription is personal',
    status => {
      const html = render({ status, isOrganization: true });
      expect(html).toContain(
        'For your requests only. Other members connect their own ChatGPT accounts.'
      );
      expect(html).toContain('View models');
    }
  );
});

describe('startOpenAiChatGptConnect', () => {
  const originalFetch = global.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  const AUTHORIZE_URL = 'https://auth.openai.com/api/accounts/authorize?state=s1';
  let mockFetch: jest.Mock<typeof fetch>;
  let mockAssign: jest.Mock;
  let testWindow: { location: { assign: jest.Mock; hostname: string } };

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    mockFetch = jest.fn<typeof fetch>();
    mockAssign = jest.fn();
    testWindow = { location: { assign: mockAssign, hostname: 'app.kilo.ai' } };
    global.fetch = mockFetch as unknown as typeof fetch;
    (globalThis as { window?: unknown }).window = testWindow;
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

  it('navigates to the redirect URL returned by the linking session without a second request', async () => {
    const { startOpenAiChatGptConnect, signIn } = await loadConnect();
    const createLinkingSession = jest.fn(async () => ({
      success: true,
      redirectUrl: AUTHORIZE_URL,
    }));

    await startOpenAiChatGptConnect(createLinkingSession);

    expect(createLinkingSession).toHaveBeenCalledTimes(1);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockAssign).toHaveBeenCalledWith(AUTHORIZE_URL);
    expect(signIn).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'missing', result: { success: true } },
    { label: 'empty', result: { success: true, redirectUrl: '' } },
    { label: 'not a URL', result: { success: true, redirectUrl: 'not a url' } },
  ] as const)(
    'throws and does not navigate when the redirect URL is $label',
    async ({ result }) => {
      const { startOpenAiChatGptConnect } = await loadConnect();
      const createLinkingSession = jest.fn(async () => result);

      await expect(startOpenAiChatGptConnect(createLinkingSession)).rejects.toThrow(
        'Invalid ChatGPT connection start response'
      );
      expect(mockAssign).not.toHaveBeenCalled();
    }
  );

  it('throws and does not navigate when the redirect URL is not https on a non-loopback host', async () => {
    const { startOpenAiChatGptConnect } = await loadConnect();
    const createLinkingSession = jest.fn(async () => ({
      success: true,
      redirectUrl: 'http://auth.openai.com/api/accounts/authorize?state=s1',
    }));

    await expect(startOpenAiChatGptConnect(createLinkingSession)).rejects.toThrow(
      'Unexpected ChatGPT authorization URL'
    );
    expect(mockAssign).not.toHaveBeenCalled();
  });

  it.each(['localhost', ['127', '0', '0', '1'].join('.')])(
    'allows an http redirect URL on the %s loopback host',
    async host => {
      const { startOpenAiChatGptConnect } = await loadConnect();
      testWindow.location.hostname = host;
      const loopbackUrl = `http://${host}:3000/api/accounts/authorize?state=s1`;
      const createLinkingSession = jest.fn(async () => ({
        success: true,
        redirectUrl: loopbackUrl,
      }));

      await startOpenAiChatGptConnect(createLinkingSession);

      expect(mockAssign).toHaveBeenCalledWith(loopbackUrl);
    }
  );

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
