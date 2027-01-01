import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ReactNode } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type {
  getNextGdprPollDelayMs as getNextGdprPollDelayMsFn,
  isHidden as isHiddenFn,
  UserAdminGdprRemoval as UserAdminGdprRemovalComponent,
} from './UserAdminGdprRemoval';

const mockAdminFetch = jest.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const mockRouterPush = jest.fn();
const mockToast = { error: jest.fn(), message: jest.fn() };

jest.mock('@/lib/admin/admin-fetch', () => ({
  adminFetch: (url: string, init?: RequestInit) => mockAdminFetch(url, init),
}));
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: mockRouterPush }) }));
jest.mock('sonner', () => ({ toast: mockToast }));
jest.mock('lucide-react', () => ({
  AlertTriangle: () => null,
  ExternalLink: () => null,
}));
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children }: { children?: ReactNode }) => createElement('a', null, children),
}));
jest.mock('@kilocode/db/user-soft-delete-reasons', () => ({
  isDeletionInProgressBlockedReason: (reason: string | null) => reason === 'in_progress',
  isGoneOrDeletingBlockedReason: (reason: string | null) => reason === 'in_progress',
}));
jest.mock('@/components/ui/card', () => ({
  Card: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  CardContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  CardDescription: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  CardHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  CardTitle: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children?: ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => createElement('button', { onClick, disabled }, children),
}));
jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
}));
jest.mock('@/components/ui/label', () => ({
  Label: ({ children }: { children?: ReactNode }) => createElement('label', null, children),
}));
jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children, open }: { children?: ReactNode; open?: boolean }) =>
    open ? createElement('div', null, children) : null,
  DialogContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogDescription: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogTitle: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}));

type DeletionPayload = {
  request: {
    id: string;
    status: string;
    target_email: string | null;
  } | null;
  steps: {
    id: string;
    step_key: string;
    status: string;
    last_error_code: string | null;
  }[];
};

type LinkedomModule = {
  parseHTML: (
    html: string,
    globals: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'> & {
      location: { protocol: string; href: string };
    }
  ) => { window: typeof globalThis; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const { window, document } = (requireFromHere('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { setTimeout, clearTimeout, location: { protocol: 'https:', href: '/' } }
  );
  let visibility: 'visible' | 'hidden' = 'visible';
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visibility,
  });
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => visibility === 'hidden',
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('React root missing');
  const globals = {
    window,
    React,
    document,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    HTMLInputElement: window.HTMLInputElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
  );
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  return {
    container,
    setVisibility: (next: 'visible' | 'hidden') => {
      visibility = next;
      document.dispatchEvent(new window.Event('visibilitychange'));
    },
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(resolvePromise => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await jest.advanceTimersByTimeAsync(0);
  });
}

async function advance(ms: number) {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
  await flush();
}

const activePayload = (): DeletionPayload => ({
  request: {
    id: 'req-1',
    status: 'pending',
    target_email: 'user@example.com',
  },
  steps: [
    {
      id: 'step-1',
      step_key: 'posthog',
      status: 'pending',
      last_error_code: null,
    },
  ],
});

describe('UserAdminGdprRemoval polling', () => {
  let dom: ReturnType<typeof installDom>;
  let root: Root | null;
  let createRoot: typeof createReactRoot;
  let UserAdminGdprRemoval: typeof UserAdminGdprRemovalComponent;
  let getNextGdprPollDelayMs: typeof getNextGdprPollDelayMsFn;
  let isHidden: typeof isHiddenFn;
  let payload: DeletionPayload;

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockAdminFetch.mockReset();
    mockRouterPush.mockReset();
    mockToast.error.mockReset();
    mockToast.message.mockReset();
    payload = activePayload();
    root = null;
    dom = installDom();
    ({ createRoot } = await import('react-dom/client'));
    ({ UserAdminGdprRemoval, getNextGdprPollDelayMs, isHidden } =
      await import('./UserAdminGdprRemoval'));
  });

  afterEach(() => {
    try {
      if (root) {
        const mountedRoot = root;
        act(() => mountedRoot.unmount());
      }
    } finally {
      try {
        dom.cleanup();
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    }
  });

  function respondWithPayload() {
    mockAdminFetch.mockImplementation(async () => Response.json(payload));
  }

  function userProps(id: string, blockedReason: string | null = null) {
    return {
      id,
      google_user_email: 'user@example.com',
      blocked_reason: blockedReason,
    } as Parameters<typeof UserAdminGdprRemoval>[0];
  }

  async function renderComponent(userId = 'user-1', blockedReason: string | null = null) {
    await act(async () => {
      root = createRoot(dom.container);
      root.render(createElement(UserAdminGdprRemoval, userProps(userId, blockedReason)));
    });
    await flush();
  }

  async function clickButton(label: string) {
    const button = Array.from(dom.container.querySelectorAll('button')).find(candidate =>
      candidate.textContent?.includes(label)
    );
    if (!button) throw new Error(`Missing button: ${label}`);
    await act(async () => {
      button.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();
  }

  async function setVisibility(next: 'visible' | 'hidden') {
    await act(async () => {
      dom.setVisibility(next);
    });
    await flush();
  }

  async function dispatchStorage(key: string, newValue: string, storageArea: unknown = null) {
    await act(async () => {
      const event = new Event('storage');
      Object.assign(event, { key, newValue, storageArea });
      window.dispatchEvent(event);
    });
    await flush();
  }

  it('backs off from 5s to a 60s cap', () => {
    expect([0, 1, 2, 3, 4, 5].map(getNextGdprPollDelayMs)).toEqual([
      5_000, 10_000, 20_000, 40_000, 60_000, 60_000,
    ]);
    expect(isHidden()).toBe(false);
  });

  it('pauses while hidden and refreshes immediately on return, then resumes at 5s', async () => {
    respondWithPayload();
    await renderComponent();
    expect(mockAdminFetch).toHaveBeenCalledTimes(1);

    await setVisibility('hidden');
    expect(isHidden()).toBe(true);
    await advance(60_000);
    expect(mockAdminFetch).toHaveBeenCalledTimes(1);

    await setVisibility('visible');
    expect(isHidden()).toBe(false);
    expect(mockAdminFetch).toHaveBeenCalledTimes(2);

    await advance(4_999);
    expect(mockAdminFetch).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(mockAdminFetch).toHaveBeenCalledTimes(3);
  });

  it('backs off on unchanged polls and resets when step or request state changes', async () => {
    respondWithPayload();
    await renderComponent();
    expect(mockAdminFetch).toHaveBeenCalledTimes(1);

    await advance(5_000);
    expect(mockAdminFetch).toHaveBeenCalledTimes(2);
    await advance(9_999);
    expect(mockAdminFetch).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(mockAdminFetch).toHaveBeenCalledTimes(3);
    await advance(19_999);
    expect(mockAdminFetch).toHaveBeenCalledTimes(3);
    await advance(1);
    expect(mockAdminFetch).toHaveBeenCalledTimes(4);
    await advance(39_999);
    expect(mockAdminFetch).toHaveBeenCalledTimes(4);
    await advance(1);
    expect(mockAdminFetch).toHaveBeenCalledTimes(5);
    await advance(59_999);
    expect(mockAdminFetch).toHaveBeenCalledTimes(5);
    await advance(1);
    expect(mockAdminFetch).toHaveBeenCalledTimes(6);
    await advance(60_000);
    expect(mockAdminFetch).toHaveBeenCalledTimes(7);

    const step = payload.steps[0];
    if (!step) throw new Error('Missing deletion step');
    step.last_error_code = 'boom';
    await advance(60_000);
    expect(mockAdminFetch).toHaveBeenCalledTimes(8);
    await advance(4_999);
    expect(mockAdminFetch).toHaveBeenCalledTimes(8);

    step.status = 'running';
    await advance(1);
    expect(mockAdminFetch).toHaveBeenCalledTimes(9);
    await advance(4_999);
    expect(mockAdminFetch).toHaveBeenCalledTimes(9);

    const request = payload.request;
    if (!request) throw new Error('Missing deletion request');
    payload.request = { ...request, status: 'in_progress' };
    await advance(1);
    expect(mockAdminFetch).toHaveBeenCalledTimes(10);
    await advance(4_999);
    expect(mockAdminFetch).toHaveBeenCalledTimes(10);
    await advance(1);
    expect(mockAdminFetch).toHaveBeenCalledTimes(11);
  });

  it('stops polling when the request reaches a terminal status', async () => {
    respondWithPayload();
    await renderComponent();
    expect(mockAdminFetch).toHaveBeenCalledTimes(1);

    payload.request = { ...payload.request!, status: 'completed' };
    await advance(5_000);
    expect(mockAdminFetch).toHaveBeenCalledTimes(2);

    await advance(600_000);
    expect(mockAdminFetch).toHaveBeenCalledTimes(2);
    await setVisibility('hidden');
    await setVisibility('visible');
    await advance(60_000);
    expect(mockAdminFetch).toHaveBeenCalledTimes(2);
  });

  it('does not overlap an in-flight poll when the tab becomes visible', async () => {
    const inFlightPoll = deferred<Response>();
    mockAdminFetch
      .mockImplementationOnce(async () => Response.json(payload))
      .mockImplementationOnce(() => inFlightPoll.promise)
      .mockImplementation(async () => Response.json(payload));
    await renderComponent();
    expect(mockAdminFetch).toHaveBeenCalledTimes(1);

    await advance(5_000);
    expect(mockAdminFetch).toHaveBeenCalledTimes(2);

    await setVisibility('hidden');
    await setVisibility('visible');
    expect(mockAdminFetch).toHaveBeenCalledTimes(2);

    await act(async () => {
      inFlightPoll.resolve(Response.json(payload));
      await Promise.resolve();
      await Promise.resolve();
      await jest.advanceTimersByTimeAsync(0);
    });
    await flush();
    expect(mockAdminFetch).toHaveBeenCalledTimes(3);

    await advance(4_999);
    expect(mockAdminFetch).toHaveBeenCalledTimes(3);
    await advance(1);
    expect(mockAdminFetch).toHaveBeenCalledTimes(4);
  });

  it('backs off failed polls, resets on failed visibility refresh, and retries', async () => {
    let callCount = 0;
    mockAdminFetch.mockImplementation(async () => {
      callCount += 1;
      if (callCount === 1) return Response.json(payload);
      if (callCount === 2) return Response.json({ error: 'temporary failure' }, { status: 503 });
      throw new Error('network down');
    });
    await renderComponent();
    expect(mockAdminFetch).toHaveBeenCalledTimes(1);

    await advance(5_000);
    expect(mockAdminFetch).toHaveBeenCalledTimes(2);
    await advance(9_999);
    expect(mockAdminFetch).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(mockAdminFetch).toHaveBeenCalledTimes(3);
    await advance(19_999);
    expect(mockAdminFetch).toHaveBeenCalledTimes(3);
    await advance(1);
    expect(mockAdminFetch).toHaveBeenCalledTimes(4);

    await setVisibility('hidden');
    await setVisibility('visible');
    expect(mockAdminFetch).toHaveBeenCalledTimes(5);

    await advance(4_999);
    expect(mockAdminFetch).toHaveBeenCalledTimes(5);
    await advance(1);
    expect(mockAdminFetch).toHaveBeenCalledTimes(6);
    await advance(9_999);
    expect(mockAdminFetch).toHaveBeenCalledTimes(6);
    await advance(1);
    expect(mockAdminFetch).toHaveBeenCalledTimes(7);
  });

  it('clears timers and ignores late responses after unmount', async () => {
    const inFlightPoll = deferred<Response>();
    mockAdminFetch
      .mockImplementationOnce(async () => Response.json(payload))
      .mockImplementationOnce(() => inFlightPoll.promise);
    await renderComponent();
    expect(mockAdminFetch).toHaveBeenCalledTimes(1);

    await advance(5_000);
    expect(mockAdminFetch).toHaveBeenCalledTimes(2);

    const mountedRoot = root;
    if (!mountedRoot) throw new Error('Missing React root');
    act(() => mountedRoot.unmount());
    root = null;

    await setVisibility('hidden');
    await setVisibility('visible');
    expect(mockAdminFetch).toHaveBeenCalledTimes(2);

    await act(async () => {
      inFlightPoll.resolve(Response.json(payload));
      await Promise.resolve();
      await Promise.resolve();
      await jest.advanceTimersByTimeAsync(0);
    });
    await advance(60_000);
    expect(mockAdminFetch).toHaveBeenCalledTimes(2);
  });

  it('resets state and reloads by userId when the active user changes', async () => {
    const user2Response = deferred<Response>();
    mockAdminFetch.mockImplementation(async url => {
      if (url.includes('userId=user-2')) {
        return user2Response.promise;
      }
      return Response.json(payload);
    });
    await renderComponent();
    expect(mockAdminFetch.mock.calls[0]?.[0]).toBe('/admin/api/users/gdpr-removal?userId=user-1');
    expect(dom.container.innerHTML).toContain('Open deletion queue');

    const mountedRoot = root;
    if (!mountedRoot) throw new Error('Missing React root');
    await act(async () => {
      mountedRoot.render(createElement(UserAdminGdprRemoval, userProps('user-2')));
    });
    await flush();

    const urls = mockAdminFetch.mock.calls.map(call => call[0]);
    expect(urls.at(-1)).toBe('/admin/api/users/gdpr-removal?userId=user-2');
    expect(urls.some(url => url.includes('requestId='))).toBe(false);
    expect(mockAdminFetch).toHaveBeenCalledTimes(2);
    expect(dom.container.innerHTML).not.toContain('Open deletion queue');

    await act(async () => {
      user2Response.resolve(Response.json({ request: null, steps: [] }));
    });
    await flush();
    expect(dom.container.innerHTML).toContain('Request Data Removal');
  });

  it('ignores a stale refresh response after the active user changes', async () => {
    const refreshResponse = deferred<Response>();
    mockAdminFetch.mockImplementation(async url => {
      if (url.includes('requestId=')) return refreshResponse.promise;
      if (url.includes('userId=user-2')) {
        return Response.json({ request: null, steps: [] });
      }
      return Response.json(payload);
    });
    await renderComponent();
    expect(dom.container.innerHTML).toContain('Open deletion queue');

    await clickButton('Refresh status');
    expect(mockAdminFetch.mock.calls.at(-1)?.[0]).toBe(
      '/admin/api/users/gdpr-removal?requestId=req-1'
    );

    const mountedRoot = root;
    if (!mountedRoot) throw new Error('Missing React root');
    await act(async () => {
      mountedRoot.render(createElement(UserAdminGdprRemoval, userProps('user-2')));
    });
    expect(dom.container.innerHTML).not.toContain('Open deletion queue');
    expect(dom.container.innerHTML).not.toContain('user@example.com');

    await act(async () => {
      refreshResponse.resolve(Response.json(payload));
    });
    await flush();
    expect(dom.container.innerHTML).toContain('Request Data Removal');
    expect(dom.container.innerHTML).not.toContain('Open deletion queue');

    await advance(60_000);
    const requestIdCalls = mockAdminFetch.mock.calls.filter(call =>
      String(call[0]).includes('requestId=')
    );
    expect(requestIdCalls).toHaveLength(1);
  });

  it('refreshes by userId when no deletion request is loaded', async () => {
    respondWithPayload();
    await renderComponent('user-1', 'in_progress');
    expect(mockAdminFetch).toHaveBeenCalledTimes(1);

    payload = { request: null, steps: [] };
    await clickButton('Refresh status');
    expect(mockAdminFetch.mock.calls[1]?.[0]).toBe('/admin/api/users/gdpr-removal?requestId=req-1');

    await clickButton('Refresh status');
    expect(mockAdminFetch.mock.calls[2]?.[0]).toBe('/admin/api/users/gdpr-removal?userId=user-1');
  });

  it('clears deletion state and stops polling on a peer-tab sign-out notice', async () => {
    respondWithPayload();
    await renderComponent();
    expect(dom.container.innerHTML).toContain('Open deletion queue');
    expect(dom.container.innerHTML).toContain('user@example.com');
    expect(mockAdminFetch).toHaveBeenCalledTimes(1);

    await dispatchStorage('unrelated-key', 'value');
    expect(dom.container.innerHTML).toContain('Open deletion queue');

    await dispatchStorage(
      'nextauth.message',
      JSON.stringify({ event: 'session', data: { trigger: 'signout' }, timestamp: 1 }),
      {}
    );
    expect(dom.container.innerHTML).toContain('Open deletion queue');

    await dispatchStorage(
      'nextauth.message',
      JSON.stringify({ event: 'session', data: { trigger: 'signout' }, timestamp: 1 })
    );
    expect(dom.container.innerHTML).toBe('');
    await advance(120_000);
    expect(mockAdminFetch).toHaveBeenCalledTimes(1);
  });

  it('ignores an in-flight load response that resolves after a peer-tab sign-out notice', async () => {
    const inFlightLoad = deferred<Response>();
    mockAdminFetch.mockImplementationOnce(() => inFlightLoad.promise);
    await renderComponent();
    expect(mockAdminFetch).toHaveBeenCalledTimes(1);

    await dispatchStorage(
      'nextauth.message',
      JSON.stringify({ event: 'session', data: { trigger: 'signout' }, timestamp: 1 })
    );
    expect(dom.container.innerHTML).toBe('');

    await act(async () => {
      inFlightLoad.resolve(Response.json(payload));
      await Promise.resolve();
      await Promise.resolve();
      await jest.advanceTimersByTimeAsync(0);
    });
    await flush();
    expect(dom.container.innerHTML).toBe('');
    await advance(120_000);
    expect(mockAdminFetch).toHaveBeenCalledTimes(1);
  });

  it('ignores an in-flight poll response that resolves after a peer-tab sign-out notice', async () => {
    const inFlightPoll = deferred<Response>();
    mockAdminFetch
      .mockImplementationOnce(async () => Response.json(payload))
      .mockImplementationOnce(() => inFlightPoll.promise);
    await renderComponent();
    expect(mockAdminFetch).toHaveBeenCalledTimes(1);

    await advance(5_000);
    expect(mockAdminFetch).toHaveBeenCalledTimes(2);

    await dispatchStorage(
      'nextauth.message',
      JSON.stringify({ event: 'session', data: { trigger: 'signout' }, timestamp: 1 })
    );
    expect(dom.container.innerHTML).toBe('');

    await act(async () => {
      inFlightPoll.resolve(Response.json(payload));
      await Promise.resolve();
      await Promise.resolve();
      await jest.advanceTimersByTimeAsync(0);
    });
    await flush();
    expect(dom.container.innerHTML).toBe('');
    await advance(120_000);
    expect(mockAdminFetch).toHaveBeenCalledTimes(2);
  });
});
