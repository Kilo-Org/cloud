import { createRequire } from 'node:module';
import { describe, expect, test } from '@jest/globals';
import React, { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'react-dom/client';
import { BrowserSessionModeContext } from '@/lib/auth/browser-sign-out';
import { AuthErrorNotification } from './AuthErrorNotification';

const mockSignOut = jest.fn();
const mockToastError = jest.fn();

jest.mock('next-auth/react', () => ({
  signOut: (...args: unknown[]) => mockSignOut(...args),
}));
jest.mock('sonner', () => ({
  toast: { error: (...args: unknown[]) => mockToastError(...args) },
}));

// The component's JSX compiles to `React.createElement`, and Next supplies the
// binding its own build; here it comes from the test.
Object.assign(globalThis, { React });

describe('AuthErrorNotification', () => {
  test('links support from the full web app', () => {
    const html = renderToStaticMarkup(
      createElement(AuthErrorNotification, { error: 'SIGNUP-RATE-LIMITED' })
    );

    expect(html).toContain('href="https://kilo.ai/support"');
  });

  // The app shell renders no link out of itself, and the sign-in error text is
  // the one place this component would otherwise send the user to marketing.
  test.each(['SIGNUP-RATE-LIMITED', 'EMAIL-ALREADY-USED'])(
    '%s mentions support without a link inside the app shell',
    error => {
      const html = renderToStaticMarkup(
        createElement(AuthErrorNotification, { error, shell: true })
      );

      expect(html).toContain('contact support');
      expect(html).not.toContain('<a');
      expect(html).not.toContain('href=');
    }
  );

  test('the blocked-account notice renders no link inside the app shell', () => {
    const html = renderToStaticMarkup(
      createElement(AuthErrorNotification, { error: 'BLOCKED', shell: true })
    );

    expect(html).toContain('Account Blocked');
    expect(html).not.toContain('<a');
    expect(html).not.toContain('href=');
  });

  test('offers a new sign-in for a session that must sign in again', () => {
    const html = renderToStaticMarkup(
      createElement(AuthErrorNotification, { error: 'SIGN-IN-METHOD-REAUTH-REQUIRED' })
    );

    expect(html).toContain('Sign In Again');
    expect(html).toContain('Sign in again to change your sign-in methods.');
    expect(html).toContain('>Sign in again</button>');
  });

  test('names the new sign-in without an action inside the app shell', () => {
    const html = renderToStaticMarkup(
      createElement(AuthErrorNotification, {
        error: 'SIGN-IN-METHOD-REAUTH-REQUIRED',
        shell: true,
      })
    );

    expect(html).toContain('Sign in again to change your sign-in methods.');
    expect(html).not.toContain('>Sign in again</button>');
  });

  test('tells a browser held by another account to sign out first, with the sign-out control', () => {
    const html = renderToStaticMarkup(
      createElement(AuthErrorNotification, { error: 'SIGN-OUT-REQUIRED' })
    );

    expect(html).toContain('Signed In to Another Account');
    expect(html).toContain('sign out first, then sign in again.');
    expect(html).toContain('>Sign out</button>');
  });

  test('names the sign-out without an action inside the app shell', () => {
    const html = renderToStaticMarkup(
      createElement(AuthErrorNotification, { error: 'SIGN-OUT-REQUIRED', shell: true })
    );

    expect(html).toContain('sign out first, then sign in again.');
    expect(html).not.toContain('>Sign out</button>');
  });
});

test('signs the browser out only when the visitor clicks Sign out, keeping a retry', async () => {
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
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = [...Object.keys(globals), 'location'].map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  const end = ['/api/auth/uts/end', { method: 'POST' }];
  let root: Root | undefined;
  let restoreFetch: (() => void) | undefined;

  const signOutControl = () => {
    const button = [...container.querySelectorAll('button')].find(
      item => item.textContent?.trim() === 'Sign out'
    );
    if (!button) throw new Error('Sign out is not shown');
    return button;
  };

  try {
    document.oninput = null;
    Object.assign(globalThis, globals);
    Object.defineProperty(window, 'location', { configurable: true, value: { assign } });
    mockSignOut.mockClear();
    mockToastError.mockClear();
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    restoreFetch = () => fetchSpy.mockRestore();
    fetchSpy
      .mockRejectedValue(new Error('Unexpected fetch'))
      .mockResolvedValueOnce(new Response(null, { status: 503, headers: { 'Retry-After': '7' } }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    // Load React DOM after installing linkedom's globals.
    const { createRoot } = await import('react-dom/client');
    const mountedRoot = createRoot(container);
    root = mountedRoot;
    await act(async () => {
      mountedRoot.render(
        createElement(
          BrowserSessionModeContext.Provider,
          { value: 'uts' },
          createElement(AuthErrorNotification, { error: 'SIGN-OUT-REQUIRED' })
        )
      );
    });

    // The notice explains itself and ends nothing on its own.
    expect(container.textContent).toContain('Signed In to Another Account');
    expect(container.textContent).toContain(
      'This browser is still signed in to another Kilo account'
    );
    expect(fetchSpy).not.toHaveBeenCalled();

    // An end UTS has not confirmed keeps the browser here, with the control to try again.
    await act(async () => signOutControl().click());
    expect(fetchSpy.mock.calls).toEqual([end]);
    expect(assign).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith(
      "Sign-out isn't confirmed yet. Try again.",
      expect.objectContaining({ action: expect.objectContaining({ label: 'Try again' }) })
    );

    await act(async () => signOutControl().click());
    expect(fetchSpy.mock.calls).toEqual([end, end]);
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith('/users/sign_in');
    expect(mockSignOut).not.toHaveBeenCalled();
  } finally {
    try {
      await act(async () => root?.unmount());
    } finally {
      restoreFetch?.();
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    }
  }
});
