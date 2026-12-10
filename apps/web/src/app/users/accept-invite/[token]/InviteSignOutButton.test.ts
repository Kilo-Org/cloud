/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist `jest.mock` above imports, so the mocked module and the component that imports it are required after the mock registers. */
import * as React from 'react';
import { createRequire } from 'module';
import { renderToStaticMarkup } from 'react-dom/server';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { InviteSignOutButton as InviteSignOutButtonType } from './InviteSignOutButton';

jest.mock('@/lib/auth/browser-sign-out', () => ({
  signOutBrowser: jest.fn(async () => undefined),
  useBrowserSessionMode: () => 'uts',
}));

// @swc/jest compiles JSX with the classic runtime, and the component imports no
// React default, so its `React.createElement` calls need React on the global.
Object.assign(globalThis, { React });

const { signOutBrowser } = require('@/lib/auth/browser-sign-out') as {
  signOutBrowser: jest.Mock;
};
const { InviteSignOutButton } = require('./InviteSignOutButton') as {
  InviteSignOutButton: typeof InviteSignOutButtonType;
};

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
        '../../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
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

describe('InviteSignOutButton', () => {
  beforeEach(() => {
    signOutBrowser.mockClear();
    signOutBrowser.mockResolvedValue(undefined);
  });

  it('says it signs out of this browser only', () => {
    const html = renderToStaticMarkup(
      React.createElement(InviteSignOutButton, {
        callbackPath: '/users/accept-invite/token-1',
        requireSso: false,
      })
    );
    expect(html).toContain('This signs you out of Kilo in this browser.');
    expect(html).not.toContain('all browsers');
  });

  it('signs out of this browser only, never every browser', async () => {
    const dom = installLinkedomDom();
    let root!: Root;
    act(() => {
      root = createRoot(dom.container);
      root.render(
        React.createElement(InviteSignOutButton, {
          callbackPath: '/users/accept-invite/token-1',
          requireSso: true,
          expectedUserId: 'user-1',
        })
      );
    });

    const button = dom.container.querySelector('button');
    if (!button) throw new Error('sign-out action not found');
    await act(async () => {
      (button as HTMLElement).click();
    });

    expect(signOutBrowser).toHaveBeenCalledTimes(1);
    expect(signOutBrowser).toHaveBeenCalledWith(
      'uts',
      expect.objectContaining({ revokeAllBrowsers: false, expectedUserId: 'user-1' })
    );

    act(() => {
      root.unmount();
    });
    dom.cleanup();
  });
});
