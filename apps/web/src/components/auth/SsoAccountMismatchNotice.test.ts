/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist `jest.mock` above imports, so the mocked module and the component that imports it are required after the mock registers. */
import * as React from 'react';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot, type Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import type { SsoAccountMismatchNotice as SsoAccountMismatchNoticeType } from './SsoAccountMismatchNotice';

const mockViewer: {
  status: 'authenticated' | 'unauthenticated' | 'loading';
  kiloUserId: string | undefined;
} = { status: 'authenticated', kiloUserId: undefined };
jest.mock('@/components/auth/UtsSessionProvider', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@/components/auth/UtsSessionProvider'
  );
  const { useRef } = jest.requireActual<typeof React>('react');
  return {
    ...actual,
    usePinnedViewerUserId: (expectedUserId: string | undefined) => {
      const pinned = useRef<string | undefined>(undefined);
      const candidate = expectedUserId ?? mockViewer.kiloUserId;
      if (pinned.current === undefined && candidate !== undefined) {
        pinned.current = candidate;
      }
      return {
        pinnedUserId: pinned.current,
        identityPending: expectedUserId === undefined && mockViewer.status === 'loading',
      };
    },
  };
});
const mockAssign = jest.fn();
const mockToastError = jest.fn();
jest.mock('sonner', () => ({
  toast: { error: (...args: unknown[]) => mockToastError(...args) },
}));

// @swc/jest compiles JSX with the classic runtime, and the component imports no
// React default, so its `React.createElement` calls need React on the global.
Object.assign(globalThis, { React });

const { SsoAccountMismatchNotice } = require('./SsoAccountMismatchNotice') as {
  SsoAccountMismatchNotice: typeof SsoAccountMismatchNoticeType;
};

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

const END_RECEIPT = 'r'.repeat(43);

function utsEndResponder(): typeof fetch {
  return jest.fn(
    async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const body =
        typeof init?.body === 'string' ? (JSON.parse(init.body) as { action?: string }) : null;
      if (body?.action === 'prepare') {
        return Response.json({ status: 'prepared', receipt: END_RECEIPT }, { status: 200 });
      }
      return Response.json({ status: 'ended' }, { status: 200 });
    }
  ) as typeof fetch;
}

const SWITCH_HREF_PREFIX = '/users/sign_in?';

describe('SsoAccountMismatchNotice sign-out failure', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    mockAssign.mockReset();
    mockToastError.mockReset();
    mockViewer.status = 'authenticated';
    mockViewer.kiloUserId = undefined;
    global.fetch = utsEndResponder();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  test('re-enables the action and explains the failure when UTS end rejects', async () => {
    let calls = 0;
    global.fetch = jest.fn(
      async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        calls += 1;
        if (calls === 1) throw new Error('network down');
        const body =
          typeof init?.body === 'string' ? (JSON.parse(init.body) as { action?: string }) : null;
        if (body?.action === 'prepare') {
          return Response.json({ status: 'prepared', receipt: END_RECEIPT }, { status: 200 });
        }
        return Response.json({ status: 'ended' }, { status: 200 });
      }
    ) as typeof fetch;

    const mounted = mountNotice();
    try {
      await act(async () => {
        actionButton(mounted.container).click();
      });
      await flush();

      const button = actionButton(mounted.container);
      expect(button.disabled).toBe(false);
      expect(button.getAttribute('aria-busy')).toBeNull();

      const error = mounted.container.querySelector('[data-sign-out-error]');
      expect(error).not.toBeNull();
      expect(error?.textContent).toContain('try again');
      expect(mockToastError).toHaveBeenCalledWith("Sign-out isn't confirmed yet.", undefined);

      await act(async () => {
        button.click();
      });
      await flush();
      expect(mounted.container.querySelector('[data-sign-out-error]')).toBeNull();
      expect(String(mockAssign.mock.calls[0]?.[0])).toContain(SWITCH_HREF_PREFIX);
    } finally {
      mounted.cleanup();
    }
  });
});

describe('SsoAccountMismatchNotice account binding', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    mockAssign.mockReset();
    global.fetch = utsEndResponder();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    mockViewer.status = 'authenticated';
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
      expect(path).toBe('/api/auth/uts/end');
      expect(JSON.parse(String(init?.body))).toEqual({
        action: 'prepare',
        expectedUserId: 'kilo-canonical-id',
        revokeAllBrowsers: false,
      });
      expect(String(mockAssign.mock.calls[0]?.[0])).toContain(SWITCH_HREF_PREFIX);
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

      expect(global.fetch).not.toHaveBeenCalled();
    } finally {
      mounted.cleanup();
    }
  });
});

describe('SsoAccountMismatchNotice server-rendered account', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    mockAssign.mockReset();
    global.fetch = utsEndResponder();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    mockViewer.status = 'authenticated';
    mockViewer.kiloUserId = undefined;
  });

  test('binds the action to the account the server rendered, not the newer viewer', async () => {
    mockViewer.kiloUserId = 'kilo-user-b';
    const mounted = mountNotice({ expectedUserId: 'kilo-user-a' });
    try {
      await act(async () => {
        actionButton(mounted.container).click();
      });
      await flush();

      const fetchMock = jest.mocked(global.fetch);
      const [path, init] = fetchMock.mock.calls[0] ?? [];
      expect(path).toBe('/api/auth/uts/end');
      expect(JSON.parse(String(init?.body))).toEqual({
        action: 'prepare',
        expectedUserId: 'kilo-user-a',
        revokeAllBrowsers: false,
      });
      expect(String(mockAssign.mock.calls[0]?.[0])).toContain(SWITCH_HREF_PREFIX);
    } finally {
      mounted.cleanup();
    }
  });

  test('a session_changed refusal leaves the newer account signed in', async () => {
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

      expect(JSON.parse(String(jest.mocked(global.fetch).mock.calls[0]?.[1]?.body))).toEqual({
        action: 'prepare',
        expectedUserId: 'kilo-user-a',
        revokeAllBrowsers: false,
      });
      expect(mockAssign).not.toHaveBeenCalled();
      expect(mounted.container.querySelector('[data-sign-out-error]')).not.toBeNull();
    } finally {
      mounted.cleanup();
    }
  });
});
