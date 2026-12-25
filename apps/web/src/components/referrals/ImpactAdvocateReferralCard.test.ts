import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from '@jest/globals';
import React, { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'react-dom/client';
import {
  QueryClient,
  QueryClientProvider,
  environmentManager,
  focusManager,
} from '@tanstack/react-query';

import {
  IMPACT_ADVOCATE_TOKEN_MAX_TTL_MS,
  IMPACT_ADVOCATE_TOKEN_QUERY_KEY,
  IMPACT_ADVOCATE_TOKEN_REFRESH_BUFFER_MS,
  IMPACT_ADVOCATE_TOKEN_URL,
  getImpactAdvocateTokenStaleTimeMs,
  isImpactAdvocateTokenExpired,
} from './ImpactAdvocateReferralCard.utils';

type MockUser = { id: string; google_user_email: string } | null | undefined;

let mockUser: MockUser;

jest.mock('@/hooks/useUser', () => ({
  useUser: () => ({ data: mockUser }),
}));

import {
  IMPACT_ADVOCATE_WIDGET_LOAD_TIMEOUT_MESSAGE,
  IMPACT_ADVOCATE_WIDGET_LOAD_TIMEOUT_MS,
  ImpactAdvocateReferralWidget,
  WidgetFallbackContent,
} from './ImpactAdvocateReferralCard';

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const requireFromHere = createRequire(__filename);
const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
const { parseHTML } = requireFromNext('linkedom') as LinkedomModule;

const PEER_SIGN_OUT = JSON.stringify({
  event: 'session',
  data: { trigger: 'signout' },
  timestamp: 1764331200,
});

const USER_A = { id: 'user-a', google_user_email: 'a@example.test' };
const USER_B = { id: 'user-b', google_user_email: 'b@example.test' };
const START = new Date('2026-12-01T00:00:00.000Z');
const TOKEN_TTL_SECONDS = 60 * 60;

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

type TestDom = {
  window: typeof globalThis;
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
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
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
    window,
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

function makeJwt(expSeconds: number): string {
  const payload = Buffer.from(JSON.stringify({ exp: expSeconds })).toString('base64url');
  return `header.${payload}.signature`;
}

describe('IMPACT_ADVOCATE_TOKEN_URL', () => {
  it('always requests the Kilo Pass Advocate token', () => {
    expect(IMPACT_ADVOCATE_TOKEN_URL).toBe('/api/impact-advocate/token?product=kilo_pass');
  });
});

describe('Impact Advocate token cache expiry', () => {
  it('derives staleTime from explicit expiry minus the refresh buffer, capped at the max TTL', () => {
    const now = START.getTime();
    const expiresAt = new Date(now + TOKEN_TTL_SECONDS * 1000).toISOString();

    expect(
      getImpactAdvocateTokenStaleTimeMs(
        { token: 'opaque', widgetId: 'w', expiresAt, expiresIn: TOKEN_TTL_SECONDS },
        now
      )
    ).toBe(TOKEN_TTL_SECONDS * 1000 - IMPACT_ADVOCATE_TOKEN_REFRESH_BUFFER_MS);

    expect(
      getImpactAdvocateTokenStaleTimeMs(
        { token: 'opaque', widgetId: 'w', expiresIn: 10 * 60 * 60 },
        now
      )
    ).toBe(IMPACT_ADVOCATE_TOKEN_MAX_TTL_MS);
  });

  it('falls back to the JWT exp claim and fails closed when expiry is unknown', () => {
    const now = START.getTime();
    const expSeconds = Math.floor(now / 1000) + 1800;
    const token = makeJwt(expSeconds);

    expect(getImpactAdvocateTokenStaleTimeMs({ token, widgetId: 'w' }, now)).toBe(
      1800 * 1000 - IMPACT_ADVOCATE_TOKEN_REFRESH_BUFFER_MS
    );
    expect(getImpactAdvocateTokenStaleTimeMs({ token: 'not-a-jwt', widgetId: 'w' }, now)).toBe(0);
    expect(
      getImpactAdvocateTokenStaleTimeMs(
        { token: makeJwt(Math.floor(now / 1000) + 30), widgetId: 'w' },
        now
      )
    ).toBe(0);
  });

  it('detects expired tokens and anchors relative expiry to when the token was cached', () => {
    const now = START.getTime();
    const expiresAt = new Date(now + TOKEN_TTL_SECONDS * 1000).toISOString();

    expect(
      isImpactAdvocateTokenExpired(
        { token: 'opaque', widgetId: 'w', expiresAt },
        now + TOKEN_TTL_SECONDS * 1000 + 1
      )
    ).toBe(true);
    expect(isImpactAdvocateTokenExpired({ token: 'opaque', widgetId: 'w', expiresAt }, now)).toBe(
      false
    );

    expect(
      isImpactAdvocateTokenExpired(
        { token: 'opaque', widgetId: 'w', expiresIn: TOKEN_TTL_SECONDS },
        now + 1800 * 1000,
        now
      )
    ).toBe(false);
    expect(
      isImpactAdvocateTokenExpired(
        { token: 'opaque', widgetId: 'w', expiresIn: TOKEN_TTL_SECONDS },
        now + TOKEN_TTL_SECONDS * 1000 + 1,
        now
      )
    ).toBe(true);
    expect(isImpactAdvocateTokenExpired({ token: 'not-a-jwt', widgetId: 'w' }, now)).toBe(false);
  });
});

describe('ImpactAdvocateReferralWidget token cache', () => {
  let dom: TestDom | undefined;
  let root: Root | undefined;
  let client: QueryClient | undefined;
  let fetchMock: jest.SpiedFunction<typeof fetch> | undefined;
  let fetchCount = 0;
  const isServerAtImport = environmentManager.isServer();

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }
    root = undefined;
    client?.clear();
    client = undefined;
    focusManager.setFocused(undefined);
    environmentManager.setIsServer(() => isServerAtImport);
    fetchMock?.mockRestore();
    fetchMock = undefined;
    fetchCount = 0;
    mockUser = undefined;
    jest.useRealTimers();
    dom?.restore();
    dom = undefined;
  });

  function installTokenFetch(options: { expiresIn?: number | null } = {}) {
    fetchMock = jest.spyOn(globalThis, 'fetch');
    fetchMock.mockImplementation(async () => {
      fetchCount += 1;
      const nowMs = Date.now();
      const expiresIn = options.expiresIn === null ? undefined : (options.expiresIn ?? 3600);
      return Response.json({
        token: makeJwt(Math.floor((nowMs + (expiresIn ?? 3600) * 1000) / 1000)),
        widgetId: 'widget-1',
        ...(expiresIn === undefined
          ? {}
          : {
              expiresIn,
              expiresAt: new Date(nowMs + expiresIn * 1000).toISOString(),
            }),
      });
    });
  }

  function recordEmbedCreation(dom: TestDom) {
    const tokensAtCreation: Array<string | undefined> = [];
    const createElement = dom.document.createElement.bind(dom.document);
    Object.defineProperty(dom.document, 'createElement', {
      configurable: true,
      value: (tagName: string, options?: ElementCreationOptions) => {
        if (tagName.toLowerCase() === 'impact-embed') {
          tokensAtCreation.push(window.impactToken);
        }
        return createElement(tagName as 'div', options);
      },
    });
    return tokensAtCreation;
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

  async function renderWidget() {
    if (!dom) throw new Error('Install the DOM before mounting');
    if (root === undefined) {
      const { createRoot } = await import('react-dom/client');
      root = createRoot(dom.container);
    }
    await act(async () => {
      root?.render(
        createElement(
          QueryClientProvider,
          { client: ensureClient() },
          createElement(ImpactAdvocateReferralWidget)
        )
      );
    });
  }

  function ensureClient() {
    if (client === undefined) {
      client = new QueryClient({
        defaultOptions: { queries: { staleTime: 60 * 1000 } },
      });
    }
    return client;
  }

  async function unmountWidget() {
    if (!root) return;
    await act(async () => {
      root?.render(
        createElement(
          QueryClientProvider,
          { client: ensureClient() },
          createElement(React.Fragment, null)
        )
      );
    });
  }

  async function toggleFocus() {
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
    });
  }

  it('reuses the cached token across remounts and focus within server expiry', async () => {
    jest.useFakeTimers({ now: START });
    environmentManager.setIsServer(() => false);
    dom = installDom();
    mockUser = USER_A;
    installTokenFetch();

    await renderWidget();
    await settle(() => fetchCount === 1, 'the first token fetch');
    await settle(() => window.impactToken !== undefined, 'window.impactToken to be set');

    await act(async () => {
      await jest.advanceTimersByTimeAsync(
        TOKEN_TTL_SECONDS * 1000 - 2 * IMPACT_ADVOCATE_TOKEN_REFRESH_BUFFER_MS
      );
    });
    await toggleFocus();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(5);
    });
    expect(fetchCount).toBe(1);

    await unmountWidget();
    await renderWidget();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(5);
    });
    expect(fetchCount).toBe(1);
  });

  it('refetches once the server-issued expiry window enters the refresh buffer', async () => {
    jest.useFakeTimers({ now: START });
    environmentManager.setIsServer(() => false);
    dom = installDom();
    mockUser = USER_A;
    installTokenFetch();

    await renderWidget();
    await settle(() => fetchCount === 1, 'the first token fetch');

    await act(async () => {
      await jest.advanceTimersByTimeAsync(
        TOKEN_TTL_SECONDS * 1000 - IMPACT_ADVOCATE_TOKEN_REFRESH_BUFFER_MS + 1000
      );
    });
    await toggleFocus();
    await settle(() => fetchCount === 2, 'the refreshed token fetch');
  });

  it('installs each token before creating its embed and remounts a matching embed after a refresh', async () => {
    jest.useFakeTimers({ now: START });
    environmentManager.setIsServer(() => false);
    dom = installDom();
    mockUser = USER_A;
    installTokenFetch();
    const tokensAtCreation = recordEmbedCreation(dom);

    await renderWidget();
    await settle(() => fetchCount === 1, 'the first token fetch');
    await settle(() => dom!.container.querySelector('impact-embed') !== null, 'the first embed');

    const initialToken = window.impactToken;
    const initialEmbed = dom.container.querySelector('impact-embed');
    expect(initialToken).toBeDefined();
    expect(tokensAtCreation).toEqual([initialToken]);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(
        TOKEN_TTL_SECONDS * 1000 - IMPACT_ADVOCATE_TOKEN_REFRESH_BUFFER_MS + 1000
      );
    });
    await toggleFocus();
    await settle(() => fetchCount === 2, 'the refreshed token fetch');
    await settle(() => tokensAtCreation.length >= 2, 'the refreshed embed');

    expect(tokensAtCreation).toHaveLength(2);
    expect(tokensAtCreation[0]).toBe(initialToken);
    expect(tokensAtCreation[1]).toBe(window.impactToken);
    expect(window.impactToken).not.toBe(initialToken);
    expect(dom.container.querySelector('impact-embed')).not.toBeNull();
    expect(dom.container.querySelector('impact-embed')).not.toBe(initialEmbed);
  });

  it('remounts the embed when the widget changes while keeping the token installed', async () => {
    jest.useFakeTimers({ now: START });
    environmentManager.setIsServer(() => false);
    dom = installDom();
    mockUser = USER_A;
    const token = makeJwt(Math.floor((START.getTime() + TOKEN_TTL_SECONDS * 1000) / 1000));
    const expiresAt = new Date(START.getTime() + TOKEN_TTL_SECONDS * 1000).toISOString();
    fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const widgetId = fetchCount === 0 ? 'widget-1' : 'widget-2';
      fetchCount += 1;
      return Response.json({
        token,
        widgetId,
        expiresIn: TOKEN_TTL_SECONDS,
        expiresAt,
      });
    });
    const tokensAtCreation = recordEmbedCreation(dom);

    await renderWidget();
    await settle(() => fetchCount === 1, 'the first token fetch');
    await settle(() => dom!.container.querySelector('impact-embed') !== null, 'the first embed');
    const firstEmbed = dom.container.querySelector('impact-embed');
    expect(tokensAtCreation).toEqual([token]);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(
        TOKEN_TTL_SECONDS * 1000 - IMPACT_ADVOCATE_TOKEN_REFRESH_BUFFER_MS + 1000
      );
    });
    await toggleFocus();
    await settle(() => fetchCount === 2, 'the widget refresh fetch');
    await settle(() => {
      const embed = dom!.container.querySelector('impact-embed');
      return embed !== null && embed !== firstEmbed;
    }, 'the remounted embed');

    expect(tokensAtCreation).toEqual([token, token]);
    expect(window.impactToken).toBe(token);
    expect(dom.container.querySelector('impact-embed')).not.toBe(firstEmbed);
  });

  it('does not serve a cached token that expired while unmounted and refetches first', async () => {
    jest.useFakeTimers({ now: START });
    environmentManager.setIsServer(() => false);
    dom = installDom();
    mockUser = USER_A;
    installTokenFetch({ expiresIn: 60 });

    await renderWidget();
    await settle(() => fetchCount === 1, 'the first token fetch');
    await settle(() => window.impactToken !== undefined, 'the first widget token');
    const firstToken = window.impactToken;

    await unmountWidget();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(61 * 1000);
    });

    let resolveFetch: ((response: Response) => void) | undefined;
    fetchMock!.mockImplementation(
      () =>
        new Promise<Response>(resolve => {
          fetchCount += 1;
          resolveFetch = resolve;
        })
    );

    await renderWidget();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
    });

    expect(fetchCount).toBe(2);
    expect(window.impactToken).toBeUndefined();
    expect(dom.container.textContent).toContain('Loading referral sharing');
    expect(dom.container.querySelector('impact-embed')).toBeNull();

    const refreshedAt = Date.now();
    await act(async () => {
      resolveFetch!(
        Response.json({
          token: makeJwt(Math.floor((refreshedAt + TOKEN_TTL_SECONDS * 1000) / 1000)),
          widgetId: 'widget-1',
          expiresIn: TOKEN_TTL_SECONDS,
          expiresAt: new Date(refreshedAt + TOKEN_TTL_SECONDS * 1000).toISOString(),
        })
      );
      await Promise.resolve();
    });
    await settle(() => window.impactToken !== undefined, 'the refreshed widget token');

    expect(window.impactToken).not.toBe(firstToken);
    expect(dom.container.querySelector('impact-embed')).not.toBeNull();
  });

  it('clears the installed token and removes the embed when the cached token expires or refresh fails', async () => {
    jest.useFakeTimers({ now: START });
    environmentManager.setIsServer(() => false);
    dom = installDom();
    mockUser = USER_A;
    installTokenFetch();

    await renderWidget();
    await settle(() => fetchCount === 1, 'the token fetch');
    await settle(() => window.impactToken !== undefined, 'the initial widget token');
    await settle(() => dom!.container.querySelector('impact-embed') !== null, 'the initial embed');

    let rejectRefresh: ((reason?: unknown) => void) | undefined;
    fetchMock!.mockImplementation(() => {
      fetchCount += 1;
      return new Promise<Response>((_, reject) => {
        rejectRefresh = reject;
      });
    });

    await act(async () => {
      await jest.advanceTimersByTimeAsync(TOKEN_TTL_SECONDS * 1000 + 1000);
    });
    await toggleFocus();
    await settle(
      () =>
        fetchCount === 2 &&
        window.impactToken === undefined &&
        dom!.container.querySelector('impact-embed') === null &&
        (dom!.container.textContent?.includes('Loading referral sharing') ?? false),
      'the pending refresh to clear the token and embed'
    );

    expect(window.impactToken).toBeUndefined();
    expect(dom.container.querySelector('impact-embed')).toBeNull();
    expect(dom.container.textContent).toContain('Loading referral sharing');

    await act(async () => {
      rejectRefresh?.(new Error('Referral sharing is temporarily unavailable.'));
      await Promise.resolve();
    });
    await settle(
      () =>
        dom!.container.textContent?.includes('Referral sharing is temporarily unavailable.') ??
        false,
      'the refresh error'
    );

    expect(window.impactToken).toBeUndefined();
    expect(dom.container.querySelector('impact-embed')).toBeNull();
  });

  it('leaves the browser global untouched and renders no embed while the token query is pending', async () => {
    jest.useFakeTimers({ now: START });
    environmentManager.setIsServer(() => false);
    dom = installDom();
    mockUser = USER_A;
    fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(() => {
      fetchCount += 1;
      return new Promise<Response>(() => {});
    });
    const tokensAtCreation = recordEmbedCreation(dom);

    await renderWidget();
    await settle(() => fetchCount === 1, 'the pending token fetch');
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
    });

    expect(window.impactToken).toBeUndefined();
    expect(tokensAtCreation).toEqual([]);
    expect(dom.container.querySelector('impact-embed')).toBeNull();
    expect(dom.container.textContent).toContain('Loading referral sharing');
  });

  it('renders the loading state without browser globals during server rendering', () => {
    environmentManager.setIsServer(() => true);
    mockUser = USER_A;
    const serverClient = new QueryClient();
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: serverClient },
        createElement(ImpactAdvocateReferralWidget)
      )
    );
    serverClient.clear();

    expect(html).toContain('Loading referral sharing');
    expect(html).not.toContain('impact-embed');
  });

  it('never fetches without an authenticated user identity', async () => {
    jest.useFakeTimers({ now: START });
    environmentManager.setIsServer(() => false);
    dom = installDom();
    installTokenFetch();

    for (const candidate of [undefined, null, { id: 'user-a', google_user_email: '' }]) {
      mockUser = candidate;
      await renderWidget();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(10);
      });
      expect(fetchCount).toBe(0);
      expect(
        ensureClient()
          .getQueryCache()
          .findAll({
            queryKey: [IMPACT_ADVOCATE_TOKEN_QUERY_KEY],
          })
      ).toHaveLength(0);
    }
  });

  it('prunes the previous user cache entry on switch and clears everything on sign-out', async () => {
    jest.useFakeTimers({ now: START });
    environmentManager.setIsServer(() => false);
    dom = installDom();
    mockUser = USER_A;
    installTokenFetch();

    await renderWidget();
    await settle(() => fetchCount === 1, 'the first user token fetch');
    await settle(() => window.impactToken !== undefined, 'the first user token');

    mockUser = USER_B;
    await renderWidget();
    await settle(() => fetchCount === 2, 'the second user token fetch');

    expect(
      ensureClient()
        .getQueryCache()
        .findAll({ queryKey: [IMPACT_ADVOCATE_TOKEN_QUERY_KEY] })
        .map(query => query.queryKey)
    ).toEqual([[IMPACT_ADVOCATE_TOKEN_QUERY_KEY, USER_B.id, USER_B.google_user_email]]);

    mockUser = null;
    await renderWidget();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
    });
    expect(
      ensureClient()
        .getQueryCache()
        .findAll({ queryKey: [IMPACT_ADVOCATE_TOKEN_QUERY_KEY] })
    ).toHaveLength(0);
    expect(window.impactToken).toBeUndefined();
    expect(fetchCount).toBe(2);
  });

  it('evicts cached tokens and clears the widget token on a peer sign-out notice', async () => {
    jest.useFakeTimers({ now: START });
    environmentManager.setIsServer(() => false);
    dom = installDom();
    mockUser = USER_A;
    installTokenFetch();

    await renderWidget();
    await settle(() => fetchCount === 1, 'the token fetch');
    await settle(() => window.impactToken !== undefined, 'the widget token');

    await act(async () => {
      const event = new dom!.window.Event('storage');
      Object.assign(event, { key: 'nextauth.message', newValue: PEER_SIGN_OUT, storageArea: null });
      dom!.window.dispatchEvent(event);
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
    });

    expect(
      ensureClient()
        .getQueryCache()
        .findAll({ queryKey: [IMPACT_ADVOCATE_TOKEN_QUERY_KEY] })
    ).toHaveLength(0);
    expect(window.impactToken).toBeUndefined();
    expect(fetchCount).toBe(1);
  });

  it('leaves a token installed by another writer when the widget unmounts', async () => {
    jest.useFakeTimers({ now: START });
    environmentManager.setIsServer(() => false);
    dom = installDom();
    mockUser = USER_A;
    installTokenFetch();

    await renderWidget();
    await settle(() => fetchCount === 1, 'the token fetch');
    await settle(() => window.impactToken !== undefined, 'the widget token');
    await settle(() => dom!.container.querySelector('impact-embed') !== null, 'the embed');

    window.impactToken = 'external-token';
    await unmountWidget();

    expect(window.impactToken).toBe('external-token');
    expect(dom.container.querySelector('impact-embed')).toBeNull();
  });
});

describe('WidgetFallbackContent', () => {
  it('replaces the widget loading copy with an ad blocker hint after the load timeout', () => {
    const html = renderToStaticMarkup(
      React.createElement(WidgetFallbackContent, {
        hasTimedOut: true,
      })
    );

    expect(IMPACT_ADVOCATE_WIDGET_LOAD_TIMEOUT_MS).toBe(10_000);
    expect(html).toContain('Referral widget did not load');
    expect(html).toContain(IMPACT_ADVOCATE_WIDGET_LOAD_TIMEOUT_MESSAGE);
    expect(html).toContain('Ad blockers or network filters');
    expect(html).toContain('Either allow the blocked domains');
    expect(html).not.toContain('Allow Kilo');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).not.toContain('Loading referral widget');
  });

  it('keeps the regular loading copy before the timeout', () => {
    const html = renderToStaticMarkup(
      React.createElement(WidgetFallbackContent, {
        hasTimedOut: false,
      })
    );

    expect(html).toContain('Loading referral widget');
    expect(html).not.toContain('Referral widget did not load');
  });
});
