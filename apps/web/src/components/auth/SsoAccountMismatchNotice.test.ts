/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist `jest.mock` above imports, so the mocked module and the component that imports it are required after the mock registers. */
import * as React from 'react';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot, type Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import type { signOut as SignOutFn } from 'next-auth/react';
import type { SsoAccountMismatchNotice as SsoAccountMismatchNoticeType } from './SsoAccountMismatchNotice';

// The page's NextAuth session supplies the canonical Kilo account through the real provider
// hooks; this test mounts the notice alone, so the session is read live from `mockViewer`.
const mockViewer: {
  status: 'authenticated' | 'unauthenticated' | 'loading';
  id: string | undefined;
  kiloUserId: string | undefined;
} = { status: 'authenticated', id: undefined, kiloUserId: undefined };
jest.mock('next-auth/react', () => {
  const { createContext } = jest.requireActual<typeof React>('react');
  return {
    signOut: jest.fn(async () => undefined),
    SessionContext: createContext({
      get status() {
        return mockViewer.status;
      },
      get data() {
        return { kiloUserId: mockViewer.kiloUserId, user: { id: mockViewer.id } };
      },
    }),
  };
});
const mockAssign = jest.fn();

// @swc/jest compiles JSX with the classic runtime, and the component imports no
// React default, so its `React.createElement` calls need React on the global.
Object.assign(globalThis, { React });

const { signOut } = require('next-auth/react') as { signOut: typeof SignOutFn };
const { SsoAccountMismatchNotice } = require('./SsoAccountMismatchNotice') as {
  SsoAccountMismatchNotice: typeof SsoAccountMismatchNoticeType;
};

const mockedSignOut = jest.mocked(signOut);

const mismatch = { expectedEmail: 'a@example.com', signedInEmail: 'b@example.com' };
const searchParams = {
  sso: 'true',
  email: 'a@example.com',
  callbackPath: '/device-auth?code=ABC&app=1',
};

const renderNotice = () =>
  renderToStaticMarkup(React.createElement(SsoAccountMismatchNotice, { mismatch, searchParams }));

describe('SsoAccountMismatchNotice', () => {
  test('names both addresses and offers the single switch action', () => {
    const html = renderNotice();

    expect(html).toContain('data-account-mismatch');
    expect(html).toContain('role="alert"');
    expect(html).toContain('aria-live="assertive"');
    expect(html).toContain('aria-atomic="true"');
    expect(html).toContain('Wrong account signed in');
    expect(html).toContain('b@example.com');
    expect(html).toContain('a@example.com');
    expect(html).toContain('Sign out and continue as a@example.com');
  });

  test('offers no dismiss control and exactly one action', () => {
    const html = renderNotice();

    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).not.toContain('Close');
    expect(html).not.toContain('Dismiss');
  });

  test('lets the action label wrap instead of spilling out of a fixed-height control', () => {
    const html = renderNotice();
    const button = html.match(/<button[^>]*>/)?.[0] ?? '';

    // A work address is long enough that the nowrap label would cross the
    // button and card borders at 375px, so the control must wrap and take its
    // height from its content rather than the shared fixed control height.
    expect(button).toContain('whitespace-normal');
    expect(button).toContain('wrap-anywhere');
    expect(button).not.toContain('whitespace-nowrap');
    expect(button).not.toContain('h-control-default');
  });

  test('never puts an address other than the expected one into a URL', () => {
    const html = renderNotice();

    // The only action is a button, so the notice renders no link or URL at all.
    expect(html).not.toContain('href=');
    // The signed-in address never appears in URL-encoded form either.
    expect(html).not.toContain(encodeURIComponent(mismatch.signedInEmail));
  });
});

// --- Transient failure of the single action ---
//
// The notice's one action signs out and continues. A network failure must not
// strand the visitor: the action comes back enabled and an inline error says
// what happened and what to try. A static render never runs the click handler,
// so these tests mount the client component into a minimal DOM (`linkedom`, a
// transitive monorepo dependency).

type LinkedomParseHtml = (html: string) => {
  window: typeof globalThis & {
    HTMLElement: typeof HTMLElement;
    Element: typeof Element;
    Node: typeof Node;
    Text: typeof Text;
    Comment: typeof Comment;
    DocumentFragment: typeof DocumentFragment;
    Document: typeof Document;
    SVGElement: typeof SVGElement;
    Event: typeof Event;
    CustomEvent: typeof CustomEvent;
    navigator: Navigator;
  };
  document: Document;
};

function installLinkedomDom(): { cleanup: () => void; container: HTMLElement } {
  const requireFromHere = createRequire(__filename);
  const loadLinkedom = (): { parseHTML: LinkedomParseHtml } => {
    try {
      return requireFromHere('linkedom') as { parseHTML: LinkedomParseHtml };
    } catch {
      return requireFromHere(
        '../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
      ) as { parseHTML: LinkedomParseHtml };
    }
  };
  const { parseHTML } = loadLinkedom();

  const { window, document } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );

  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    Text: globalThis.Text,
    Comment: globalThis.Comment,
    DocumentFragment: globalThis.DocumentFragment,
    Document: globalThis.Document,
    SVGElement: globalThis.SVGElement,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    navigator: globalThis.navigator,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT,
  };

  Object.defineProperty(window, 'location', {
    value: { assign: mockAssign },
    configurable: true,
  });
  Object.defineProperty(window, 'localStorage', {
    value: { setItem: () => undefined },
    configurable: true,
  });
  Object.assign(globalThis, {
    window,
    document,
    HTMLElement: window.HTMLElement,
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
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');

  return {
    container: container as unknown as HTMLElement,
    cleanup: () => {
      Object.assign(globalThis, previous);
    },
  };
}

function mountNotice(props: { expectedUserId?: string } = {}): {
  container: HTMLElement;
  root: Root;
  cleanup: () => void;
} {
  const dom = installLinkedomDom();
  let root!: Root;
  act(() => {
    root = createRoot(dom.container);
    root.render(
      React.createElement(SsoAccountMismatchNotice, { mismatch, searchParams, ...props })
    );
  });

  return {
    container: dom.container,
    root,
    cleanup: () => {
      act(() => {
        root.unmount();
      });
      dom.cleanup();
    },
  };
}

function actionButton(container: HTMLElement): HTMLButtonElement {
  const button = container.querySelector('button');
  if (!button) throw new Error('sign-out action not found');
  return button as HTMLButtonElement;
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('SsoAccountMismatchNotice sign-out failure', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    mockedSignOut.mockReset();
    mockedSignOut.mockResolvedValue(undefined);
    mockViewer.status = 'authenticated';
    mockViewer.id = undefined;
    mockViewer.kiloUserId = undefined;
    global.fetch = jest.fn(
      async () =>
        new Response(JSON.stringify({ success: true, revoked: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
    ) as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  test('re-enables the action and explains the failure when sign-out rejects', async () => {
    mockedSignOut.mockRejectedValueOnce(new Error('network down'));

    const mounted = mountNotice();
    try {
      await act(async () => {
        actionButton(mounted.container).click();
      });
      await flush();

      // The single action must not stay disabled at "Signing out…".
      const button = actionButton(mounted.container);
      expect(button.disabled).toBe(false);
      expect(button.getAttribute('aria-busy')).toBeNull();

      const error = mounted.container.querySelector('[data-sign-out-error]');
      expect(error).not.toBeNull();
      expect(error?.textContent).toContain('try again');

      // Retrying runs the action again.
      await act(async () => {
        button.click();
      });
      await flush();
      expect(mockedSignOut).toHaveBeenCalledTimes(2);
    } finally {
      mounted.cleanup();
    }
  });

  test('clears the failure and retries when the action is pressed again', async () => {
    mockedSignOut.mockRejectedValueOnce(new Error('network down'));

    const mounted = mountNotice();
    try {
      await act(async () => {
        actionButton(mounted.container).click();
      });
      await flush();
      expect(mounted.container.querySelector('[data-sign-out-error]')).not.toBeNull();

      await act(async () => {
        actionButton(mounted.container).click();
      });
      await flush();

      expect(mockedSignOut).toHaveBeenCalledTimes(2);
      expect(mounted.container.querySelector('[data-sign-out-error]')).toBeNull();
    } finally {
      mounted.cleanup();
    }
  });

  test('keeps the signed-in session when the revocation request never answers', async () => {
    mockViewer.kiloUserId = 'kilo-user-a';
    global.fetch = jest.fn(async () => {
      throw new Error('revoke unreachable');
    }) as unknown as typeof fetch;

    const mounted = mountNotice();
    try {
      await act(async () => {
        actionButton(mounted.container).click();
      });
      await flush();

      // NextAuth's sign-out would discard the cookie, so a failed revocation must never reach it.
      expect(mockedSignOut).not.toHaveBeenCalled();
      expect(mounted.container.querySelector('[data-sign-out-error]')).not.toBeNull();
      expect(actionButton(mounted.container).disabled).toBe(false);
    } finally {
      mounted.cleanup();
    }
  });
});

/** The bound local revocation's confirmed answer: this browser's session is already cleared. */
function clearedLocalRevocation(): Response {
  return new Response(JSON.stringify({ success: true, revoked: true }), {
    status: 200,
    headers: { 'content-type': 'application/json', 'x-kilo-session-cleared': '1' },
  });
}

const SWITCH_HREF_PREFIX = '/users/sign_in?';

describe('SsoAccountMismatchNotice account binding', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    mockedSignOut.mockReset();
    mockedSignOut.mockResolvedValue(undefined);
    mockAssign.mockReset();
    global.fetch = jest.fn(async () => clearedLocalRevocation()) as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    mockViewer.status = 'authenticated';
    mockViewer.id = undefined;
    mockViewer.kiloUserId = undefined;
  });

  test('ends only this browser, bound to the canonical account the provider resolved', async () => {
    mockViewer.kiloUserId = 'kilo-canonical-id';
    const mounted = mountNotice();
    try {
      await act(async () => {
        actionButton(mounted.container).click();
      });
      await flush();

      const fetchMock = jest.mocked(global.fetch);
      const [path, init] = fetchMock.mock.calls[0] ?? [];
      expect(path).toBe('/api/auth/revoke-web-session');
      // An account switch never revokes the account's other browsers and devices.
      expect(JSON.parse(String(init?.body))).toEqual({
        expectedUserId: 'kilo-canonical-id',
        localOnly: true,
      });
      // The route cleared this browser's session, so no second, unbound NextAuth sign-out runs.
      expect(mockedSignOut).not.toHaveBeenCalled();
      expect(String(mockAssign.mock.calls[0]?.[0])).toContain(SWITCH_HREF_PREFIX);
    } finally {
      mounted.cleanup();
    }
  });

  test('an unbound switch requests local-only revocation and signs this browser out', async () => {
    const fetchMock = jest.mocked(global.fetch);
    fetchMock.mockResolvedValueOnce(Response.json({ revoked: false }));
    const mounted = mountNotice();
    try {
      await act(async () => {
        actionButton(mounted.container).click();
      });
      await flush();

      const [path, init] = fetchMock.mock.calls[0] ?? [];
      expect(path).toBe('/api/auth/revoke-web-session');
      expect(JSON.parse(String(init?.body))).toEqual({ localOnly: true });
      expect(mockedSignOut).toHaveBeenCalledTimes(1);
    } finally {
      mounted.cleanup();
    }
  });

  test('keeps the action closed while the viewer identity loads', async () => {
    mockViewer.status = 'loading';
    mockViewer.kiloUserId = undefined;
    const mounted = mountNotice();
    try {
      const button = actionButton(mounted.container);
      expect(button.disabled).toBe(true);

      await act(async () => {
        button.click();
      });
      await flush();

      // An unbound sign-out could revoke whatever account signed in after this page rendered.
      expect(global.fetch).not.toHaveBeenCalled();
      expect(mockedSignOut).not.toHaveBeenCalled();
    } finally {
      mounted.cleanup();
    }
  });
});

describe('SsoAccountMismatchNotice server-rendered account', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    mockedSignOut.mockReset();
    mockedSignOut.mockResolvedValue(undefined);
    mockAssign.mockReset();
    global.fetch = jest.fn(async () => clearedLocalRevocation()) as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    mockViewer.status = 'authenticated';
    mockViewer.id = undefined;
    mockViewer.kiloUserId = undefined;
  });

  test('binds the action to the account the server rendered, not the newer viewer', async () => {
    // Another account signed in after this page rendered. The card must not revoke it.
    mockViewer.id = 'sub-b';
    mockViewer.kiloUserId = 'kilo-user-b';
    const mounted = mountNotice({ expectedUserId: 'kilo-user-a' });
    try {
      await act(async () => {
        actionButton(mounted.container).click();
      });
      await flush();

      const fetchMock = jest.mocked(global.fetch);
      const [path, init] = fetchMock.mock.calls[0] ?? [];
      expect(path).toBe('/api/auth/revoke-web-session');
      expect(JSON.parse(String(init?.body))).toEqual({
        expectedUserId: 'kilo-user-a',
        localOnly: true,
      });
      expect(mockedSignOut).not.toHaveBeenCalled();
      expect(String(mockAssign.mock.calls[0]?.[0])).toContain(SWITCH_HREF_PREFIX);
    } finally {
      mounted.cleanup();
    }
  });

  test('a session_changed refusal leaves the newer account signed in', async () => {
    mockViewer.id = 'sub-b';
    mockViewer.kiloUserId = 'kilo-user-b';
    global.fetch = jest.fn(async () =>
      Response.json({ error: 'session_changed' }, { status: 409 })
    ) as unknown as typeof fetch;
    const mounted = mountNotice({ expectedUserId: 'kilo-user-a' });
    try {
      await act(async () => {
        actionButton(mounted.container).click();
      });
      await flush();

      // The revocation named the rendered account, so the route refused before touching the
      // newer one. NextAuth's sign-out never runs, so B's cookie stays.
      expect(JSON.parse(String(jest.mocked(global.fetch).mock.calls[0]?.[1]?.body))).toEqual({
        expectedUserId: 'kilo-user-a',
        localOnly: true,
      });
      expect(mockedSignOut).not.toHaveBeenCalled();
      expect(mounted.container.querySelector('[data-sign-out-error]')).not.toBeNull();
    } finally {
      mounted.cleanup();
    }
  });
});
