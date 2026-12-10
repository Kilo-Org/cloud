import { createRequire } from 'node:module';
import * as React from 'react';
import type { Root } from 'react-dom/client';

jest.mock('@/lib/auth/browser-sign-out', () => ({ useBrowserSignOut: () => jest.fn() }));
jest.mock('@/components/auth/AuthPageLayout', () => ({
  AuthPageLayout: ({ children }: { children: React.ReactNode }) =>
    React.createElement('main', null, children),
}));

const origin = 'https://app.example.test';
const location = '/users/after-sign-in?callbackPath=%2Fprofile';
const confirmed = { outcome: 'browser_session_signed_in', location, offerChatGptConnection: true };

async function mount(
  response: Response,
  check: (container: HTMLElement, assign: jest.Mock) => void,
  holdResponse = false
) {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { parseHTML } = requireFromNext('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  const assign = jest.fn();
  const globals = {
    window,
    self: window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Event: window.Event,
    Node: window.Node,
    React,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const originals = [...Object.keys(globals), 'location'].map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  const fetch = jest
    .spyOn(globalThis, 'fetch')
    .mockImplementationOnce(
      holdResponse ? () => new Promise<Response>(() => undefined) : async () => response
    );
  let root: Root | undefined;
  try {
    document.oninput = null;
    Object.assign(globalThis, globals);
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        origin,
        href: `${origin}/users/sign_in/finish?attempt=fixture&offerChatGptConnection=true`,
        assign,
      },
    });
    // Both modules read the DOM or its scoped mocks during initialization.
    const { createRoot } = await import('react-dom/client');
    const { default: Finish } = await import('./page');
    const renderedRoot = createRoot(container);
    root = renderedRoot;
    await React.act(async () => renderedRoot.render(React.createElement(Finish)));
    expect(container.querySelector('a[href="/byok"]')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    const action = container.querySelector('button');
    if (!action) throw new Error('Expected the confirmation action');
    await React.act(async () => action.click());
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      '/api/auth/uts/legacy-complete?attempt=fixture',
      expect.objectContaining({ method: 'POST', mode: 'same-origin' })
    );
    check(container, assign);
  } finally {
    if (root) await React.act(async () => root?.unmount());
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    fetch.mockRestore();
  }
}

test('a successful ChatGPT confirmation offers a separate settings visit without navigating or consenting', async () => {
  await mount(Response.json(confirmed), (container, assign) => {
    expect(container.querySelector('h1')?.textContent).toBe('Signed in with ChatGPT');
    expect(container.querySelector('a[href="/byok"]')?.textContent).toBe('Open BYOK settings');
    expect(container.querySelector(`a[href="${origin}${location}"]`)?.textContent).toBe('Continue');
    expect(assign).not.toHaveBeenCalled();
  });
});

test.each([
  {
    name: 'another provider',
    payload: { ...confirmed, offerChatGptConnection: undefined },
    status: 200,
    destination: `${origin}${location}`,
  },
  {
    name: 'a refused result',
    payload: {
      status: 'refused',
      location: '/users/sign_in?error=BLOCKED',
      offerChatGptConnection: true,
    },
    status: 403,
    destination: `${origin}/users/sign_in?error=BLOCKED`,
  },
  {
    name: 'an off-site destination',
    payload: { ...confirmed, location: 'https://other.example.test/return' },
    status: 200,
    destination: null,
  },
])('$name cannot render the ChatGPT offer', async ({ payload, status, destination }) => {
  await mount(Response.json(payload, { status }), (container, assign) => {
    expect(container.querySelector('a[href="/byok"]')).toBeNull();
    if (destination) expect(assign).toHaveBeenCalledWith(new URL(destination));
    else expect(assign).not.toHaveBeenCalled();
  });
});

test('a pending check shows Checking this browser with a disabled button', async () => {
  await mount(
    Response.json({}, { status: 503 }),
    container => {
      expect(container.textContent).toContain('Checking this browser…');
      const button = container.querySelector('button');
      expect(button?.textContent).toContain('Checking this browser…');
      expect(button?.hasAttribute('disabled')).toBe(true);
    },
    true
  );
});

test('an unavailable result shows Retry-After guidance and a safe Try again', async () => {
  await mount(
    Response.json({ error: 'unavailable' }, { status: 503, headers: { 'Retry-After': '7' } }),
    container => {
      expect(container.textContent).toContain('Sign-in could not be confirmed.');
      expect(container.textContent).toContain('Wait 7 seconds, then try again.');
      expect(container.querySelector('button')?.textContent).toBe('Try again');
      expect(container.querySelector('a[href="/users/sign_in"]')?.textContent).toContain(
        'Back to sign-in'
      );
    }
  );
});

test('a fresh sign-in result stops with a styled primary action', async () => {
  await mount(Response.json({}, { status: 400 }), container => {
    expect(container.textContent).toContain('This sign-in cannot continue.');
    expect(container.querySelector('a[href="/users/sign_in"]')?.textContent).toContain(
      'Start a new sign-in'
    );
  });
});

test('a different browser account result offers Sign out', async () => {
  await mount(Response.json({ error: 'different_browser_account' }, { status: 409 }), container => {
    expect(container.textContent).toContain('signed in to another account');
    expect(container.querySelector('button')?.textContent).toBe('Sign out');
  });
});
