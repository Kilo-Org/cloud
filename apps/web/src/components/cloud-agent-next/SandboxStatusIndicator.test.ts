import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type * as UtsSessionProvider from '@/components/auth/UtsSessionProvider';
import type { SandboxStatusSnapshot } from '@/routers/cloud-agent-next-schemas';
import { STREAM_TICKET_REAUTH_CHECK } from '@/lib/auth/browser-session-check';
import type { SandboxStatusIndicator as Indicator } from './SandboxStatusIndicator';

jest.mock('./SandboxComputeRate', () => ({ SandboxComputeRate: () => null }));
jest.mock('@/components/auth/UtsSessionProvider', () => ({
  checkBrowserSession: jest.fn(),
}));
jest.mock('./CloudAgentProvider', () => {
  const React = jest.requireActual('react') as {
    useSyncExternalStore: (
      subscribe: (listener: () => void) => () => void,
      getSnapshot: () => number,
      getServerSnapshot: () => number
    ) => void;
  };
  const store = {
    authFailureAt: 0,
    recoveryRequired: false,
    version: 0,
    listeners: new Set<() => void>(),
  };
  const notify = () => {
    store.version += 1;
    for (const listener of store.listeners) listener();
  };
  return {
    __authStore: store,
    __bumpAuthFailure: () => {
      store.authFailureAt = Date.now();
      notify();
    },
    __clearRecovery: () => {
      store.recoveryRequired = false;
      notify();
    },
    useAuthRecovery: () => {
      React.useSyncExternalStore(
        (listener: () => void) => {
          store.listeners.add(listener);
          return () => store.listeners.delete(listener);
        },
        () => store.version,
        () => store.version
      );
      return {
        authFailureAt: store.authFailureAt,
        recoveryRequired: store.recoveryRequired,
        setRecoveryRequired: (required: boolean) => {
          store.recoveryRequired = required;
          notify();
        },
      };
    },
  };
});

const {
  __authStore: authStore,
  __bumpAuthFailure: bumpAuthFailure,
  __clearRecovery: clearRecovery,
} = jest.requireMock<{
  __authStore: { authFailureAt: number; recoveryRequired: boolean };
  __bumpAuthFailure: () => void;
  __clearRecovery: () => void;
}>('./CloudAgentProvider');

import { publishSandboxStatusDisconnected, publishSandboxStatusPush } from './sandbox-status-push';
const { checkBrowserSession } = jest.requireMock<typeof UtsSessionProvider>(
  '@/components/auth/UtsSessionProvider'
);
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

describe('SandboxStatusIndicator', () => {
  let root: Root;
  let dom: ReturnType<typeof installDom>;
  let queryClient: QueryClient;
  let scopeId = '';

  function render() {
    act(() =>
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(SandboxStatusIndicator, {
            scopeId,
            sessionActive: false,
            signInCallbackPath: '/cloud/chat?sessionId=ses_test',
          })
        )
      )
    );
  }

  function publish(snapshot: SandboxStatusSnapshot, scope = scopeId) {
    publishSandboxStatusPush({ scopeId: scope, sessionId: 'workspace_test', snapshot });
  }

  async function settle() {
    for (let index = 0; index < 5; index++) {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }
  }

  function statusLabel() {
    return dom.container.querySelector('button')?.getAttribute('aria-label');
  }

  beforeEach(() => {
    jest.clearAllMocks();
    authStore.authFailureAt = 0;
    authStore.recoveryRequired = false;
    mockCheck.mockReset();
    scopeId = `worktree_test_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    dom = installDom();
    root = createRoot(dom.container);
  });

  afterEach(() => {
    act(() => root.unmount());
    queryClient.clear();
    dom.cleanup();
  });

  it('applies only frames for its shared worktree scope', async () => {
    render();
    await settle();
    expect(statusLabel()).toBe('Sandbox status: Unknown');

    await act(async () => {
      publish(snapshot, 'worktree_another');
    });
    expect(statusLabel()).toBe('Sandbox status: Unknown');

    await act(async () => {
      publish(snapshot);
    });
    expect(statusLabel()).toBe('Sandbox status: Active');
  });

  it('withdraws live status when the user socket drops', async () => {
    render();
    await settle();
    await act(async () => {
      publish(snapshot);
    });
    expect(statusLabel()).toBe('Sandbox status: Active');

    await act(async () => {
      publishSandboxStatusDisconnected();
    });

    expect(statusLabel()).toBe('Sandbox status: Unknown');
  });

  it('offers the sign-in link only after a confirmed signed-out check', async () => {
    mockCheck.mockResolvedValue({ kind: 'signed_out' });
    render();
    await settle();

    await act(async () => {
      bumpAuthFailure();
    });
    await settle();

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

  it('keeps the confirmed recovery across a remount and clears it after reauthentication', async () => {
    mockCheck.mockResolvedValue({ kind: 'signed_out' });
    render();
    await settle();
    await act(async () => {
      bumpAuthFailure();
    });
    await settle();
    expect(dom.container.querySelector('a')?.textContent).toBe('Sign in again');
    expect(mockCheck).toHaveBeenCalledTimes(1);

    // The subscription replays a cached sandbox snapshot on remount; that is
    // not authorization evidence, so the link must stay.
    await act(async () => {
      publish(snapshot);
    });
    act(() => root.unmount());
    root = createRoot(dom.container);
    render();
    await settle();
    // The replayed snapshot carries no live evidence; the page's bootstrap read
    // is what fills the badge again.
    expect(statusLabel()).toBe('Sandbox status: Unknown');
    expect(dom.container.querySelector('a')?.textContent).toBe('Sign in again');
    // The remount checks the still-outstanding failure once.
    expect(mockCheck).toHaveBeenCalledTimes(2);

    // A fresh ticket clears the recovery through the provider.
    await act(async () => {
      clearRecovery();
    });
    expect(dom.container.querySelector('a')).toBeNull();
  });

  it('keeps no prompt when the session check still reports a session', async () => {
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

    await act(async () => {
      bumpAuthFailure();
    });
    await settle();

    expect(dom.container.textContent).not.toContain('Sign in again');
  });

  it('checks nothing and prompts nothing on an access refusal', async () => {
    // An access refusal never advances the ticket failure token.
    render();
    await settle();

    expect(mockCheck).not.toHaveBeenCalled();
    expect(dom.container.textContent).not.toContain('Sign in again');
  });
});
