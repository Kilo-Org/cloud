import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type * as SandboxStatusStream from './sandbox-status-stream';
import type * as UtsSessionProvider from '@/components/auth/UtsSessionProvider';
import type { BrowserSessionCheck } from '@/components/auth/UtsSessionProvider';
import type { SandboxStatusSnapshot } from '@/routers/cloud-agent-next-schemas';
import { STREAM_TICKET_REAUTH_CHECK } from '@/lib/auth/browser-session-check';
import type { SandboxStatusIndicator as Indicator } from './SandboxStatusIndicator';

jest.mock('@kilocode/web-shared/lib/constants', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/constants'),
  CLOUD_AGENT_NEXT_WS_URL: 'wss://worker.test',
}));
jest.mock('./SandboxComputeRate', () => ({ SandboxComputeRate: () => null }));
jest.mock('@/lib/trpc/utils', () => {
  const mutationOptions = () => ({});
  const cloudAgentNext = {
    reportSandboxStatusStreamFailure: { mutationOptions },
  };
  return { useTRPC: () => ({ cloudAgentNext, organizations: { cloudAgentNext } }) };
});
jest.mock('@/components/auth/UtsSessionProvider', () => ({
  checkBrowserSession: jest.fn(),
}));
// The subscription is the boundary that reports a refusal; the indicator's own
// render and session check are the behaviour under test.
jest.mock('./sandbox-status-stream', () => ({
  subscribeSandboxStatus: jest.fn(() => () => undefined),
}));

const { subscribeSandboxStatus } =
  jest.requireMock<typeof SandboxStatusStream>('./sandbox-status-stream');
const { checkBrowserSession } = jest.requireMock<typeof UtsSessionProvider>(
  '@/components/auth/UtsSessionProvider'
);
const mockSubscribe = jest.mocked(subscribeSandboxStatus);
const mockCheck = jest.mocked(checkBrowserSession);

let SandboxStatusIndicator: typeof Indicator;

beforeAll(async () => {
  ({ SandboxStatusIndicator } = await import('./SandboxStatusIndicator'));
});

type LinkedomParseHtml = (html: string) => {
  document: Document;
  window: typeof globalThis & { Event: typeof Event };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { parseHTML } = requireFromNext('linkedom') as { parseHTML: LinkedomParseHtml };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const name of [
    'window',
    'document',
    'HTMLElement',
    'Element',
    'Node',
    'Event',
    'navigator',
    'self',
  ]) {
    previous.set(name, Object.getOwnPropertyDescriptor(globals, name));
  }
  const replacements = {
    React,
    window,
    document,
    // `next/link` falls back to an idle callback when no IntersectionObserver exists.
    self: window,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [name, value] of Object.entries(replacements)) {
    Object.defineProperty(globals, name, { value, configurable: true, writable: true });
  }
  Object.defineProperty(globals, 'navigator', {
    value: { onLine: true },
    configurable: true,
    writable: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globals, name, descriptor);
        else Reflect.deleteProperty(globals, name);
      }
    },
  };
}

const snapshot: SandboxStatusSnapshot = {
  status: 'active',
  provider: 'Cloudflare',
  observedAt: 1,
  detailCode: 'sandbox_ready',
  inactivityTimeoutMs: 300_000,
  estimatedSleepAt: 300_001,
};

describe('SandboxStatusIndicator re-authentication', () => {
  let root: Root;
  let dom: ReturnType<typeof installDom>;
  let queryClient: QueryClient;

  function render(callbackPath = '/cloud/chat?sessionId=ses_test') {
    act(() =>
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(SandboxStatusIndicator, {
            scopeId: 'worktree_test',
            cloudAgentSessionId: 'workspace_test',
            sessionActive: false,
            signInCallbackPath: callbackPath,
          })
        )
      )
    );
  }

  async function settle() {
    for (let index = 0; index < 5; index++) {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }
  }

  function config() {
    const latest = mockSubscribe.mock.calls.at(-1)?.[0];
    if (!latest) throw new Error('subscription missing');
    return latest;
  }

  async function disconnect(status: number) {
    await act(async () => {
      config().onDisconnected({ kind: 'refused', status });
    });
    await settle();
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockCheck.mockReset();
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    dom = installDom();
    root = createRoot(dom.container);
  });

  afterEach(() => {
    act(() => root.unmount());
    queryClient.clear();
    dom.cleanup();
  });

  it('offers a validated sign-in link after a refused ticket and an ended session', async () => {
    mockCheck.mockResolvedValue({ kind: 'signed_out' });
    render();
    await settle();

    await disconnect(401);

    expect(mockCheck).toHaveBeenCalledTimes(1);
    expect(mockCheck).toHaveBeenCalledWith(
      undefined,
      expect.any(Function),
      STREAM_TICKET_REAUTH_CHECK
    );
    const link = dom.container.querySelector('a');
    expect(link?.textContent).toBe('Sign in again');
    expect(link?.getAttribute('href')).toBe(
      '/users/sign_in?callbackPath=%2Fcloud%2Fchat%3FsessionId%3Dses_test'
    );
  });

  it('keeps the access-denied answer for a 403 and checks nothing', async () => {
    render();
    await settle();

    await disconnect(403);

    expect(mockCheck).not.toHaveBeenCalled();
    expect(dom.container.textContent).not.toContain('Sign in again');
  });

  it('does not offer a sign-in while the session check still reports a session', async () => {
    mockCheck.mockResolvedValue({
      kind: 'signed_in',
      signedIn: {
        status: 'signed_in',
        family: 'uts',
        expires: '2026-12-06T00:00:00.000Z',
        isNewUser: false,
      },
    });
    render();
    await settle();

    await disconnect(401);

    expect(mockCheck).toHaveBeenCalledTimes(1);
    expect(dom.container.textContent).not.toContain('Sign in again');
  });

  it('does not offer a sign-in when the session check is unavailable', async () => {
    const unavailable: BrowserSessionCheck = {
      kind: 'unavailable',
      retryAfterSeconds: 5,
      signedIn: null,
    };
    mockCheck.mockResolvedValue(unavailable);
    render();
    await settle();

    await disconnect(401);

    expect(dom.container.textContent).not.toContain('Sign in again');
  });

  it('withdraws the prompt when a fresh observation proves the session works', async () => {
    mockCheck.mockResolvedValue({ kind: 'signed_out' });
    render();
    await settle();
    await disconnect(401);
    expect(dom.container.textContent).toContain('Sign in again');

    await act(async () => {
      config().onSnapshot(snapshot);
    });

    expect(dom.container.textContent).not.toContain('Sign in again');
  });

  it('withdraws an earlier prompt when a later refusal is access denial', async () => {
    mockCheck.mockResolvedValue({ kind: 'signed_out' });
    render();
    await settle();
    await disconnect(401);
    expect(dom.container.textContent).toContain('Sign in again');

    await disconnect(403);

    expect(mockCheck).toHaveBeenCalledTimes(1);
    expect(dom.container.textContent).not.toContain('Sign in again');
  });
});
