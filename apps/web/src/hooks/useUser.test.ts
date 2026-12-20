import { createRequire } from 'node:module';
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import React, { act, createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Root } from 'react-dom/client';
import {
  UtsBrowserStatusContext,
  type UtsBrowserStatus,
} from '@/components/auth/uts-browser-status-context';
import { useUser } from './useUser';

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const requireFromHere = createRequire(__filename);
const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
const { parseHTML } = requireFromNext('linkedom') as LinkedomModule;

const DOM_GLOBALS = [
  'window',
  'document',
  'HTMLElement',
  'Element',
  'Node',
  'Event',
  'React',
  'IS_REACT_ACT_ENVIRONMENT',
] as const;

const seedUser = {
  id: 'seed-id',
  google_user_name: 'Seed',
  google_user_email: 'seed@example.com',
  is_admin: false,
};
const viewerUser = {
  id: 'viewer-id',
  google_user_name: 'Viewer',
  google_user_email: 'viewer@example.com',
  is_admin: true,
};

function activeStatus(overrides: Partial<UtsBrowserStatus> = {}): UtsBrowserStatus {
  return {
    status: 'loading',
    family: null,
    isNewUser: false,
    viewerAttempt: null,
    checkSettled: false,
    seedRetired: false,
    ...overrides,
  };
}

type TestDom = {
  document: Document;
  container: HTMLElement;
  restore: () => void;
};

function installDom(): TestDom {
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const name of DOM_GLOBALS) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  }
  document.oninput = null;
  Object.assign(globals, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    React,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return {
    document,
    container,
    restore: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globals, name);
      }
    },
  };
}

function Probe({ attempt }: { attempt?: string | null }) {
  const { data, isLoading, status, isPending, isSuccess } = useUser(attempt);
  const state = data === undefined ? 'undefined' : data === null ? 'null' : 'user';
  return createElement(
    'p',
    {
      'data-testid': 'probe',
      'data-state': state,
      'data-loading': String(isLoading),
      'data-status': status,
      'data-pending': String(isPending),
      'data-success': String(isSuccess),
    },
    data?.google_user_email ?? 'none'
  );
}

describe('useUser', () => {
  let dom: TestDom | undefined;
  let root: Root | undefined;
  let client: QueryClient | undefined;
  let mockFetch: jest.SpiedFunction<typeof fetch> | undefined;
  let requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }
    root = undefined;
    client?.clear();
    client = undefined;
    mockFetch?.mockRestore();
    mockFetch = undefined;
    jest.useRealTimers();
    dom?.restore();
    dom = undefined;
  });

  function answerWith(response: () => Response) {
    requests = [];
    mockFetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      requests.push({ input, init });
      return response();
    });
  }

  async function settle(predicate: () => boolean, what: string) {
    for (let attempt = 0; attempt < 50; attempt++) {
      if (predicate()) return;
      await act(async () => {
        await jest.advanceTimersByTimeAsync(5);
      });
    }
    throw new Error(`Did not reach ${what}`);
  }

  function probe() {
    if (!dom) throw new Error('Install the DOM before reading the probe');
    const node = dom.container.querySelector('[data-testid="probe"]');
    if (!node) throw new Error('Probe is missing');
    return {
      state: node.getAttribute('data-state') ?? '',
      loading: node.getAttribute('data-loading') ?? '',
      status: node.getAttribute('data-status') ?? '',
      pending: node.getAttribute('data-pending') ?? '',
      success: node.getAttribute('data-success') ?? '',
      text: node.textContent ?? '',
    };
  }

  async function render(
    status: UtsBrowserStatus | null,
    options: { attempt?: string | null; seed?: typeof seedUser } = {}
  ) {
    if (!dom) throw new Error('Install the DOM before mounting');
    jest.useFakeTimers();
    const { createRoot } = await import('react-dom/client');
    const queryClient = new QueryClient({
      defaultOptions: { queries: { staleTime: 60 * 1000 } },
    });
    if (options.seed !== undefined) queryClient.setQueryData(['user'], options.seed);
    client = queryClient;
    root = createRoot(dom.container);
    const probeElement = createElement(Probe, { attempt: options.attempt });
    const content =
      status === null
        ? probeElement
        : createElement(UtsBrowserStatusContext.Provider, { value: status }, probeElement);
    await act(async () => {
      root?.render(createElement(QueryClientProvider, { client: queryClient }, content));
    });
  }

  test('bare useUser inside UTS shares the session-scoped viewer query and ignores the SSR seed', async () => {
    dom = installDom();
    answerWith(() => Response.json(viewerUser));
    await render(
      activeStatus({
        status: 'authenticated',
        viewerAttempt: 'attempt-1',
        checkSettled: true,
        seedRetired: true,
      }),
      { seed: seedUser }
    );
    await settle(() => probe().text === 'viewer@example.com', 'the viewer answer');

    expect(probe()).toMatchObject({ state: 'user', loading: 'false' });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.input).toBe('/api/user');
    expect(requests[0]?.init).toMatchObject({ cache: 'no-store', signal: expect.any(AbortSignal) });
    expect(client?.getQueryData(['user', 'browser-session', 'attempt-1'])).toEqual(viewerUser);
    expect(client?.getQueryData(['user'])).toEqual(seedUser);
  });

  test('an unavailable or retired session withholds even a cached SSR seed and never fetches', async () => {
    dom = installDom();
    answerWith(() => Response.json(viewerUser));
    await render(
      activeStatus({
        status: 'loading',
        viewerAttempt: null,
        checkSettled: true,
        seedRetired: true,
      }),
      { seed: seedUser }
    );

    expect(probe()).toMatchObject({
      state: 'undefined',
      loading: 'true',
      status: 'pending',
      pending: 'true',
      success: 'false',
      text: 'none',
    });
    expect(requests).toHaveLength(0);
  });

  test('a peer sign-out before the first check retires the SSR seed immediately', async () => {
    dom = installDom();
    answerWith(() => Response.json(viewerUser));
    await render(
      activeStatus({
        status: 'loading',
        viewerAttempt: null,
        checkSettled: false,
        seedRetired: true,
      }),
      { seed: seedUser }
    );

    expect(probe()).toMatchObject({ state: 'undefined', loading: 'true', text: 'none' });
    expect(requests).toHaveLength(0);
  });

  test('initial hydration exposes the SSR seed until the first session check settles', async () => {
    dom = installDom();
    answerWith(() => Response.json(viewerUser));
    await render(activeStatus(), { seed: seedUser });

    expect(probe()).toMatchObject({
      state: 'user',
      loading: 'false',
      status: 'success',
      pending: 'false',
      success: 'true',
      text: 'seed@example.com',
    });
    expect(requests).toHaveLength(0);
  });

  test('waiting without a seed reports loading and never fetches /api/user', async () => {
    dom = installDom();
    answerWith(() => Response.json(viewerUser));
    await render(activeStatus());
    await act(async () => {
      await jest.advanceTimersByTimeAsync(25);
    });

    expect(probe()).toMatchObject({
      state: 'undefined',
      loading: 'true',
      status: 'pending',
      pending: 'true',
      success: 'false',
      text: 'none',
    });
    expect(requests).toHaveLength(0);
  });

  test('an unauthenticated session reports null without loading or fetching', async () => {
    dom = installDom();
    answerWith(() => Response.json(viewerUser));
    await render(
      activeStatus({
        status: 'unauthenticated',
        viewerAttempt: null,
        checkSettled: true,
        seedRetired: true,
      }),
      { seed: seedUser }
    );

    expect(probe()).toMatchObject({
      state: 'null',
      loading: 'false',
      status: 'success',
      pending: 'false',
      success: 'true',
      text: 'none',
    });
    expect(requests).toHaveLength(0);
  });

  test('outside UtsSessionProvider the legacy bare [user] query still fetches and caches', async () => {
    dom = installDom();
    answerWith(() => Response.json(viewerUser));
    await render(null);
    await settle(() => probe().text === 'viewer@example.com', 'the legacy user answer');

    expect(probe()).toMatchObject({ state: 'user', loading: 'false' });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.input).toBe('/api/user');
    expect(requests[0]?.init).toBeUndefined();
    expect(client?.getQueryData(['user'])).toEqual(viewerUser);
  });

  test('an explicit viewerAttempt keeps the explicit contract inside UtsSessionProvider', async () => {
    dom = installDom();
    answerWith(() => Response.json(viewerUser));
    await render(
      activeStatus({
        status: 'authenticated',
        viewerAttempt: 'provider-attempt',
        checkSettled: true,
        seedRetired: true,
      }),
      { attempt: 'explicit-attempt', seed: seedUser }
    );
    await settle(() => probe().text === 'viewer@example.com', 'the explicit viewer answer');

    expect(requests).toHaveLength(1);
    expect(client?.getQueryData(['user', 'browser-session', 'explicit-attempt'])).toEqual(
      viewerUser
    );
    expect(client?.getQueryData(['user', 'browser-session', 'provider-attempt'])).toBeUndefined();
  });
});
