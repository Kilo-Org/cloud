import { createRequire } from 'node:module';
import { describe, expect, test } from '@jest/globals';
import React, { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'react-dom/client';
import { BrowserSessionModeContext } from '@/lib/auth/browser-sign-out';
import { PASSKEY_WEB_SIGN_IN_HEADER } from '@/lib/auth/passkey-browser-session';
import type { SignInHint } from '@/hooks/useSignInHint';
import SignInPage from '@/app/users/sign_in/page';
import { AuthErrorNotification } from './AuthErrorNotification';

const mockSignOut = jest.fn();
const mockToastError = jest.fn();
const mockSignIn = jest.fn();
const mockBrowserSessions = jest.fn((): 'development' | null => 'development');

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: async () => ({ user: null }),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session-config', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session-config'),
  utsBrowserSessionEnvironment: () => mockBrowserSessions(),
}));
jest.mock('@/components/auth/AuthPageLayout', () => ({
  AuthPageLayout: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/components/AnimatedLogoMark', () => ({ AnimatedLogoMark: () => null }));
jest.mock('@/lib/auth/claude/use-claude-sign-in-configured', () => ({
  useClaudeSignInConfigured: () => false,
}));
jest.mock('@/components/auth/sign-in/AuthProviderButtons.module.css', () => ({
  anacondaButton: 'anacondaButton',
}));
jest.mock('react-turnstile', () => () => null);

const googleHint = {
  lastAuthMethod: 'google',
  lastLogin: '2026-01-01T00:00:00.000Z',
} satisfies SignInHint;
const mockHint = jest.fn<SignInHint, []>(() => googleHint);
jest.mock('@/hooks/useSignInHint', () => ({
  useSignInHint: () => ({
    hint: mockHint(),
    isLoaded: true,
    clearHint: jest.fn(),
    saveHint: jest.fn(),
  }),
}));
jest.mock('@simplewebauthn/browser', () => ({
  browserSupportsWebAuthn: () => true,
  startAuthentication: async () => ({ id: 'fixture-passkey' }),
}));

jest.mock('next-auth/react', () => ({
  signOut: (...args: unknown[]) => mockSignOut(...args),
  signIn: (...args: unknown[]) => mockSignIn(...args),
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

  test.each([
    ['SIGN-OUT-REQUIRED', 'Error'],
    ['different_browser_account', 'Error'],
    ['LINKING-FAILED', 'Account Linking Failed'],
  ])('does not turn the raw %s error into a sign-out action', (error, expectedTitle) => {
    const html = renderToStaticMarkup(createElement(AuthErrorNotification, { error }));

    expect(html).toContain(expectedTitle);
    expect(html).not.toContain('Signed In to Another Account');
    expect(html).not.toContain('>Sign out</button>');
  });
});

/** The receipt a browser-session outcome carries into the Continue request. */
const alreadyCurrentReceipt = 'c'.repeat(43);

type SignInScenario = {
  name: string;
  query: Record<string, string>;
  status: number;
  reply: { error: string } | { outcome: string; receipt: string } | { ticket: string };
  outcome: string;
  /** The deployed Web session family: `uts` opts the passkey ceremony into the browser check. */
  enabled: boolean;
  workosHint?: boolean;
  recoveryControl?: 'Sign out' | 'Sign out of this browser';
  nextAuthCallback?: string;
  /** The Continue control's destination, when the sign-in page's callback carries tracking. */
  continueHref?: string;
  /** The notice's sign-out end stays in flight, so the toast's retry can overlap it. */
  overlap?: boolean;
};

const signInScenarios: SignInScenario[] = [
  {
    name: 'typed conflict in the current ceremony',
    query: { error: 'SIGN-OUT-REQUIRED' },
    status: 409,
    reply: { error: 'different_browser_account' },
    outcome: 'Signed In to Another Account',
    enabled: true,
    recoveryControl: 'Sign out',
  },
  {
    name: 'overlapping notice and retry-toast sign-out',
    query: { error: 'SIGN-OUT-REQUIRED' },
    status: 409,
    reply: { error: 'different_browser_account' },
    outcome: 'Signed In to Another Account',
    enabled: true,
    recoveryControl: 'Sign out',
    overlap: true,
  },
  {
    name: 'typed already-current outcome',
    query: { error: 'browser_session_current' },
    status: 200,
    reply: { outcome: 'browser_session_current', receipt: alreadyCurrentReceipt },
    outcome: 'This browser is already signed in to this Kilo account.',
    enabled: true,
  },
  {
    name: 'typed already-current outcome carrying sign-in tracking',
    query: { error: 'browser_session_current', utm_campaign: 'launch' },
    status: 200,
    reply: { outcome: 'browser_session_current', receipt: alreadyCurrentReceipt },
    outcome: 'This browser is already signed in to this Kilo account.',
    enabled: true,
    continueHref: '/users/after-sign-in?utm_campaign=launch',
  },
  {
    name: 'stale browser while the normal form uses a WorkOS hint',
    query: {},
    status: 409,
    reply: { error: 'browser_session_ended' },
    outcome: 'Reset Your Browser Sign-in',
    enabled: true,
    workosHint: true,
    recoveryControl: 'Sign out of this browser',
  },
  {
    name: 'unrecognized refusal',
    query: { error: 'browser_session_ended' },
    status: 409,
    reply: { error: 'SIGN-OUT-REQUIRED' },
    outcome: 'That sign-in attempt expired.',
    enabled: true,
  },
  {
    name: 'unverified assertion',
    query: {},
    status: 401,
    reply: { error: 'VERIFICATION_FAILED' },
    outcome: 'That passkey could not sign you in.',
    enabled: true,
  },
  {
    name: 'subjectless refusal',
    query: {},
    status: 403,
    reply: { error: 'browser_session_refused' },
    outcome: 'Passkey sign-in could not finish.',
    enabled: true,
  },
  {
    name: 'unavailable session check',
    query: {},
    status: 503,
    reply: { error: 'browser_session_unavailable' },
    outcome: 'We could not check your current sign-in.',
    enabled: true,
  },
  {
    name: 'linking continuation',
    query: { callbackPath: '/api/auth/pending-link/complete', error: 'LINKING-FAILED' },
    status: 200,
    reply: { ticket: 'test-ticket' },
    outcome: 'Waiting for your passkey…',
    enabled: false,
    nextAuthCallback: '/users/after-sign-in?callbackPath=%2Fapi%2Fauth%2Fpending-link%2Fcomplete',
  },
  {
    name: 'editor continuation',
    query: { source: 'code-oss' },
    status: 200,
    reply: { ticket: 'test-ticket' },
    outcome: 'Waiting for your passkey…',
    enabled: false,
    workosHint: true,
    nextAuthCallback: '/users/after-sign-in?source=code-oss',
  },
  {
    name: 'flag off',
    query: { error: 'SIGN-OUT-REQUIRED' },
    status: 200,
    reply: { ticket: 'test-ticket' },
    outcome: 'Waiting for your passkey…',
    enabled: false,
    nextAuthCallback: '/users/after-sign-in',
  },
];

test.each(signInScenarios)('normal sign-in form: $name', async scenario => {
  const { query, status, reply, outcome, enabled } = scenario;
  const { workosHint, recoveryControl, nextAuthCallback, overlap } = scenario;
  const continueHref = scenario.continueHref ?? '/users/after-sign-in';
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
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = [...Object.keys(globals), 'location', 'localStorage'].map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  const end = '/api/auth/uts/end';
  const endReceipt = 'e'.repeat(43);
  const prepared = () => Response.json({ status: 'prepared', receipt: endReceipt });
  const ended = () => Response.json({ status: 'ended' });
  // The notice's sign-out ends whichever session this browser holds; only the sidebar's Sign out
  // asks the server to revoke every browser of the original account.
  const prepare = {
    method: 'POST',
    cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'prepare', revokeAllBrowsers: false }),
  };
  const commit = {
    method: 'POST',
    cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'commit', receipt: endReceipt }),
  };
  const webHeaders = {
    'Content-Type': 'application/json',
    [PASSKEY_WEB_SIGN_IN_HEADER]: '1',
  };
  const plainHeaders = { 'Content-Type': 'application/json' };
  const pendingEnd = overlap ? Promise.withResolvers<Response>() : undefined;
  const setItem = jest.fn();
  let root: Root | undefined;
  let restoreFetch: (() => void) | undefined;

  const button = (label: string) =>
    [...container.querySelectorAll('button')].find(item => item.textContent?.trim() === label);
  const click = (label: string) => {
    const control = button(label);
    if (!control) throw new Error(`Expected button: ${label}`);
    control.click();
  };

  try {
    document.oninput = null;
    Object.assign(globalThis, globals);
    Object.defineProperty(window, 'location', { configurable: true, value: { assign } });
    Object.defineProperty(window, 'localStorage', { configurable: true, value: { setItem } });
    mockSignOut.mockClear();
    mockSignIn.mockClear();
    mockBrowserSessions.mockReturnValue(enabled ? 'development' : null);
    if (workosHint) {
      mockHint.mockReturnValue({
        lastAuthMethod: 'workos',
        lastLogin: '2026-01-01T00:00:00.000Z',
        orgId: 'test-organization',
      });
    }
    mockToastError.mockClear();
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    restoreFetch = () => fetchSpy.mockRestore();
    fetchSpy.mockRejectedValue(new Error('Unexpected fetch'));
    // A UTS deployment checks the browser binding before minting options, and its passkey
    // requests carry the Web opt-in header. Without UTS the same ceremony returns a ticket.
    if (enabled) fetchSpy.mockResolvedValueOnce(new Response(null, { status: 204 }));
    fetchSpy.mockResolvedValueOnce(Response.json({ challengeId: 'challenge', options: {} }));
    fetchSpy.mockResolvedValueOnce(Response.json(reply, { status }));
    if ('outcome' in reply) {
      fetchSpy.mockResolvedValueOnce(Response.json({ outcome: 'browser_session_signed_in' }));
    }
    if (recoveryControl) {
      fetchSpy
        .mockResolvedValueOnce(prepared())
        .mockResolvedValueOnce(
          new Response(null, { status: 503, headers: { 'Retry-After': '7' } })
        );
      if (overlap) {
        if (!pendingEnd) throw new Error('The overlap end request was not deferred');
        fetchSpy.mockImplementationOnce(() => pendingEnd.promise);
      } else {
        fetchSpy.mockResolvedValueOnce(prepared()).mockResolvedValueOnce(ended());
      }
    }

    // Load React DOM after installing linkedom's globals.
    const { createRoot } = await import('react-dom/client');
    const mountedRoot = createRoot(container);
    root = mountedRoot;
    const page = await SignInPage({ searchParams: Promise.resolve(query) });
    await act(async () => {
      mountedRoot.render(
        createElement(
          BrowserSessionModeContext.Provider,
          { value: enabled ? 'uts' : 'nextauth' },
          page
        )
      );
    });

    expect(container.textContent).not.toContain('Signed In to Another Account');
    expect(button('Sign out')).toBeUndefined();
    expect(button('Sign out of this browser')).toBeUndefined();
    expect(container.querySelector('a[href="/users/after-sign-in"]')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    await act(async () => click('← Back to sign in options'));
    if (workosHint) expect(button('Sign in with Enterprise SSO')).toBeDefined();
    await act(async () => click('Sign in with a passkey'));

    expect(fetchSpy).toHaveBeenCalledTimes(enabled ? 3 : 2);
    if (enabled) {
      expect(fetchSpy).toHaveBeenNthCalledWith(1, '/api/auth/uts/binding', {
        method: 'POST',
        mode: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
      });
    }
    const optionsCall = enabled ? 2 : 1;
    const verifyCall = enabled ? 3 : 2;
    expect(fetchSpy).toHaveBeenNthCalledWith(
      optionsCall,
      '/api/auth/passkey/authenticate',
      expect.objectContaining({ headers: enabled ? webHeaders : plainHeaders })
    );
    expect(fetchSpy).toHaveBeenNthCalledWith(
      verifyCall,
      '/api/auth/passkey/authenticate',
      expect.objectContaining({ headers: enabled ? webHeaders : plainHeaders })
    );
    if (nextAuthCallback) {
      expect(mockSignIn.mock.calls).toEqual([
        ['passkey', { ticket: 'test-ticket', callbackUrl: nextAuthCallback }],
      ]);
    } else {
      expect(mockSignIn).not.toHaveBeenCalled();
    }
    expect(mockSignOut).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(container.textContent).toContain(outcome);
    if ('outcome' in reply) {
      // The Continue control goes where this sign-in would have gone, tracking included.
      expect(button('Continue')).toBeDefined();
      expect(container.textContent).not.toContain('Signed In to Another Account');
      await act(async () => click('Continue'));
      expect(fetchSpy).toHaveBeenLastCalledWith('/api/auth/passkey/authenticate', {
        method: 'POST',
        mode: 'same-origin',
        redirect: 'error',
        headers: webHeaders,
        body: JSON.stringify({ action: 'continue', receipt: alreadyCurrentReceipt }),
      });
      expect(assign).toHaveBeenCalledWith(continueHref);
    } else {
      expect(button('Continue')).toBeUndefined();
    }
    if (outcome !== 'Signed In to Another Account') {
      expect(container.textContent).not.toContain('Signed In to Another Account');
      expect(button('Sign out')).toBeUndefined();
    }
    if (recoveryControl === 'Sign out of this browser') {
      expect(fetchSpy.mock.calls[1]?.[1]).toMatchObject({ mode: 'same-origin', redirect: 'error' });
      expect(container.textContent).toContain(
        'This action signs out whichever account is currently signed in to this browser, even if it changed in another tab.'
      );
    } else {
      expect(button('Sign out of this browser')).toBeUndefined();
    }
    if (!recoveryControl) {
      return;
    }

    fetchSpy.mockClear();

    // The browser stays here until the server confirms the end: prepare pins this browser's
    // authority, and commit publishes the end for the receipt it handed back.
    await act(async () => click(recoveryControl));
    expect(fetchSpy.mock.calls).toEqual([
      [end, prepare],
      [end, commit],
    ]);
    expect(assign).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith(
      "Sign-out isn't confirmed yet.",
      expect.objectContaining({ action: expect.objectContaining({ label: 'Try again' }) })
    );

    if (overlap) {
      // A failed attempt frees the notice again, so the user is not left on a dead control.
      expect(button('Signing out…')).toBeUndefined();
      expect(button(recoveryControl)?.disabled).toBe(false);

      // The failed attempt released both controls; the toast's retry is admitted and the notice
      // shows that same attempt, so neither offers a second one while it is in flight.
      const retry = mockToastError.mock.calls[0]?.[1]?.action?.onClick;
      if (!retry) throw new Error('Expected the sign-out toast to offer a retry');
      await act(async () => retry());
      expect(fetchSpy.mock.calls).toEqual([
        [end, prepare],
        [end, commit],
        [end, commit],
      ]);
      expect(button('Signing out…')?.disabled).toBe(true);
      expect(button(recoveryControl)).toBeUndefined();

      // The same retry pressed again ends nothing a second time, so no second peer notice either.
      await act(async () => retry());
      expect(fetchSpy.mock.calls).toEqual([
        [end, prepare],
        [end, commit],
        [end, commit],
      ]);
      expect(assign).not.toHaveBeenCalled();

      if (!pendingEnd) throw new Error('The overlap end request was not deferred');
      await act(async () => pendingEnd.resolve(ended()));
      expect(assign).toHaveBeenCalledTimes(1);
      expect(assign).toHaveBeenCalledWith('/users/sign_in');
      expect(setItem).toHaveBeenCalledTimes(1);
      expect(mockSignOut).not.toHaveBeenCalled();
      expect(button('Signing out…')?.disabled).toBe(true);
      return;
    }

    await act(async () => click(recoveryControl));
    expect(fetchSpy.mock.calls).toEqual([
      [end, prepare],
      [end, commit],
      [end, prepare],
      [end, commit],
    ]);
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith('/users/sign_in');
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(mockSignOut).not.toHaveBeenCalled();
  } finally {
    try {
      await act(async () => root?.unmount());
    } finally {
      restoreFetch?.();
      mockHint.mockReturnValue(googleHint);
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    }
  }
});
