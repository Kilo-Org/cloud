import { createRequire } from 'node:module';
import * as React from 'react';
import type { Root } from 'react-dom/client';

jest.mock('@/lib/auth/browser-sign-out', () => ({ useBrowserSignOut: () => jest.fn() }));

const origin = 'https://app.example.test';
const location = '/users/after-sign-in?callbackPath=%2Fprofile';
const confirmed = { outcome: 'browser_session_signed_in', location, offerChatGptConnection: true };

async function mount(
  response: Response,
  check: (container: HTMLElement, assign: jest.Mock) => void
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
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response);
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

test.each([
  { outcome: 'guided_proof_verified', destination: '/users/move-account?flow=fixture' },
  {
    outcome: 'guided_enrollment_completed',
    destination: '/users/after-sign-in?callbackPath=%2Fprofile',
  },
])(
  'a $outcome result resumes the guided flow without announcing a session',
  async ({ outcome, destination }) => {
    await mount(Response.json({ outcome, location: destination }), (container, assign) => {
      expect(assign).toHaveBeenCalledTimes(1);
      expect(assign).toHaveBeenCalledWith(new URL(`${origin}${destination}`));
      expect(container.querySelector('a[href="/byok"]')).toBeNull();
      expect(container.querySelector('h1')?.textContent).not.toBe('Signed in with ChatGPT');
      expect(container.textContent).not.toContain('Signed in');
    });
  }
);

test('a guided result for an off-site destination is not followed', async () => {
  await mount(
    Response.json({
      outcome: 'guided_proof_verified',
      location: 'https://other.example.test/return',
    }),
    (container, assign) => {
      expect(assign).not.toHaveBeenCalled();
      expect(container.textContent).toContain('This sign-in cannot continue');
    }
  );
});

test('a guided result on an unsuccessful response is not followed', async () => {
  await mount(
    Response.json({ outcome: 'guided_enrollment_completed', location }, { status: 409 }),
    (container, assign) => {
      expect(assign).not.toHaveBeenCalled();
      expect(container.textContent).toContain('This sign-in cannot continue');
    }
  );
});
