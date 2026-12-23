const mockNextAuthSignOut = jest.fn(async (_options: { callbackUrl: string }) => undefined);
// The page's NextAuth session, read live through the real provider hooks: the rendered account a
// real parent would expose, which a test can change between presses.
const mockViewer: {
  status: 'authenticated' | 'unauthenticated' | 'loading';
  id: string | undefined;
  kiloUserId: string | undefined;
} = { status: 'authenticated', id: undefined, kiloUserId: undefined };

jest.mock('next-auth/react', () => {
  const { createContext } = jest.requireActual<typeof ReactModule>('react');
  return {
    signOut: (options: { callbackUrl: string }) => mockNextAuthSignOut(options),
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
jest.mock('next/navigation', () => ({ usePathname: () => '/admin/users' }));
jest.mock('./StepUpDialog', () => ({
  StepUpCeremonyContent: () => 'Verify with passkey',
}));

import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from '@jest/globals';
import { act, createElement, StrictMode } from 'react';
import type * as ReactModule from 'react';
import type { Root } from 'react-dom/client';
import { AdminStepUpInterstitial } from './AdminStepUpInterstitial';
import { BrowserSessionModeContext, type BrowserSessionMode } from '@/lib/auth/browser-sign-out';
import {
  StepUpSignInAgainButton,
  reauthRequiredFromSearch,
  resolveStepUpCallbackPath,
  scrubbedReauthUrl,
  stepUpReauthCallbackUrl,
} from './StepUpSignInAgainButton';

describe('stepUpReauthCallbackUrl', () => {
  it('returns to the current admin path after a fresh sign-in', () => {
    expect(stepUpReauthCallbackUrl('/admin/users')).toBe(
      '/users/sign_in?callbackPath=%2Fadmin%2Fusers'
    );
  });

  it('falls back to the admin home for an empty path', () => {
    expect(stepUpReauthCallbackUrl('')).toBe('/users/sign_in?callbackPath=%2Fadmin');
  });
});

describe('resolveStepUpCallbackPath', () => {
  it('accepts a same-origin callback path with a query string', () => {
    expect(resolveStepUpCallbackPath('/admin/secrets?tab=production', '/admin/secrets')).toBe(
      '/admin/secrets?tab=production'
    );
    expect(
      stepUpReauthCallbackUrl(resolveStepUpCallbackPath('/admin/secrets?tab=production', '/admin'))
    ).toBe('/users/sign_in?callbackPath=%2Fadmin%2Fsecrets%3Ftab%3Dproduction');
  });

  it('rejects protocol-relative and off-origin callback paths', () => {
    expect(resolveStepUpCallbackPath('//evil.example/phish', '/admin/secrets')).toBe(
      '/admin/secrets'
    );
    expect(resolveStepUpCallbackPath('https://evil.example/phish', '/admin/secrets')).toBe(
      '/admin/secrets'
    );
    expect(resolveStepUpCallbackPath('/\\evil.example', '/admin/secrets')).toBe('/admin/secrets');
  });

  it('falls back to the pathname, then to the admin home', () => {
    expect(resolveStepUpCallbackPath(undefined, '/admin/users')).toBe('/admin/users');
    expect(resolveStepUpCallbackPath('', '/admin/users')).toBe('/admin/users');
    expect(resolveStepUpCallbackPath(undefined, null)).toBe('/admin');
    expect(resolveStepUpCallbackPath(undefined, '')).toBe('/admin');
  });
});

describe('reauth_required recovery flag', () => {
  it('detects the flag the UTS confirmation recovery returns with', () => {
    expect(reauthRequiredFromSearch('?reauth_required=1')).toBe(true);
    expect(reauthRequiredFromSearch('?reauth_required=0')).toBe(false);
    expect(reauthRequiredFromSearch('')).toBe(false);
    expect(reauthRequiredFromSearch('?other=1')).toBe(false);
  });

  it('scrubs only the flag, keeping other parameters and the fragment', () => {
    expect(scrubbedReauthUrl('/admin/secrets', '?reauth_required=1', '')).toBe('/admin/secrets');
    expect(scrubbedReauthUrl('/admin/secrets', '?a=1&reauth_required=1&b=2', '#frag')).toBe(
      '/admin/secrets?a=1&b=2#frag'
    );
    // The post-sign-in return still lands back on the admin secrets page.
    expect(stepUpReauthCallbackUrl('/admin/secrets')).toBe(
      '/users/sign_in?callbackPath=%2Fadmin%2Fsecrets'
    );
  });
});

// The button mounted with the real `signOutBrowser` into a linkedom document; only `fetch`,
// NextAuth's client, the page location and storage are fakes.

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
  'IS_REACT_ACT_ENVIRONMENT',
] as const;

const REVOKE = '/api/auth/revoke-web-session';
const END = '/api/auth/uts/end';
const END_RECEIPT = 'r'.repeat(43);
const CALLBACK = '/users/sign_in?callbackPath=%2Fadmin%2Fusers';

describe('StepUpSignInAgainButton', () => {
  const assign = jest.fn();
  const replaceState = jest.fn();
  const setItem = jest.fn((_key: string, _value: string) => undefined);
  let restoreDom: (() => void) | undefined;
  let root: Root | undefined;
  let fetchSpy: jest.SpiedFunction<typeof fetch> | undefined;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }
    root = undefined;
    fetchSpy?.mockRestore();
    fetchSpy = undefined;
    restoreDom?.();
    restoreDom = undefined;
    assign.mockClear();
    replaceState.mockClear();
    setItem.mockClear();
    mockNextAuthSignOut.mockClear();
    mockViewer.status = 'authenticated';
    mockViewer.id = undefined;
    mockViewer.kiloUserId = undefined;
  });

  async function mount(
    mode: BrowserSessionMode,
    answers: (number | 'network')[],
    options: {
      expectedUserId?: string;
      viewerId?: string;
      viewerSubject?: string;
      viewerStatus?: 'authenticated' | 'unauthenticated' | 'loading';
      revoked?: boolean;
      revokeAllBrowsers?: boolean;
      callbackPath?: string;
      interstitialUrl?: URL;
    } = {}
  ) {
    mockViewer.status = options.viewerStatus ?? 'authenticated';
    mockViewer.id = options.viewerSubject;
    mockViewer.kiloUserId = options.viewerId;
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    const globals = globalThis as unknown as Record<string, unknown>;
    const saved = new Map<string, PropertyDescriptor | undefined>();
    for (const name of DOM_GLOBALS) {
      saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    }
    document.oninput = null;
    const location = options.interstitialUrl;
    replaceState.mockImplementation((_state: unknown, _unused: string, url: string) => {
      if (location) location.href = new URL(url, location).href;
    });
    Object.defineProperties(window, {
      location: {
        value: location ? Object.assign(location, { assign }) : { assign },
        configurable: true,
      },
      history: { value: { state: null, replaceState }, configurable: true },
    });
    Object.defineProperty(window, 'localStorage', { value: { setItem }, configurable: true });
    Object.assign(globals, {
      window,
      document,
      HTMLElement: window.HTMLElement,
      Element: window.Element,
      Node: window.Node,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    restoreDom = () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globals, name);
      }
    };

    let answered = 0;
    fetchSpy = jest.spyOn(globalThis, 'fetch');
    fetchSpy.mockImplementation(async (input, init) => {
      const status = answers[Math.min(answered++, answers.length - 1)];
      if (status === 'network') throw new TypeError('network');
      if (status !== 200) {
        return new Response('{}', {
          status,
          headers: status === 503 ? { 'Retry-After': '5' } : {},
        });
      }
      const path =
        typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
      const body =
        typeof init?.body === 'string' ? (JSON.parse(init.body) as { action?: string }) : null;
      if (path === END && body?.action === 'prepare') {
        return new Response(JSON.stringify({ status: 'prepared', receipt: END_RECEIPT }), {
          status: 200,
        });
      }
      if (path === END && body?.action === 'commit') {
        return new Response(JSON.stringify({ status: 'ended' }), { status: 200 });
      }
      if (path === REVOKE) {
        return new Response(JSON.stringify({ success: true, revoked: options.revoked ?? true }), {
          status: 200,
        });
      }
      return new Response('{}', { status: 200 });
    });

    // A static import would load `react-dom/client` before the linkedom globals above exist.
    const { createRoot } = await import('react-dom/client');
    const container = document.getElementById('root');
    if (!container) throw new Error('Missing test root');
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(
          BrowserSessionModeContext.Provider,
          { value: mode },
          options.interstitialUrl
            ? createElement(
                StrictMode,
                null,
                createElement(AdminStepUpInterstitial, {
                  requirement: { code: 'MFA_REQUIRED' },
                  expectedUserId: options.expectedUserId,
                })
              )
            : createElement(StepUpSignInAgainButton, {
                expectedUserId: options.expectedUserId,
                revokeAllBrowsers: options.revokeAllBrowsers,
                callbackPath: options.callbackPath,
              })
        )
      );
    });
    const button = container.querySelector('button');
    if (!button) throw new Error('Missing button');
    return button;
  }

  function posted(): unknown[] {
    return fetchSpy?.mock.calls.map(([path]) => path) ?? [];
  }

  async function press(button: HTMLButtonElement) {
    await act(async () => {
      button.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
  }

  it('recovers from the interstitial without auto-signing out or losing the admin destination', async () => {
    const interstitialUrl = new URL(
      'https://app.kilo.ai/admin/secrets?tab=production&reauth_required=1&filter=recent#approval'
    );
    const button = await mount('uts', [200, 200], {
      interstitialUrl,
      expectedUserId: 'original-operator',
      viewerId: 'new-operator',
    });

    expect(document.body.textContent).not.toContain('Verify with passkey');
    expect(button.textContent).toBe('Sign out and sign in again');
    expect(interstitialUrl.href).toBe(
      'https://app.kilo.ai/admin/secrets?tab=production&filter=recent#approval'
    );
    expect(posted()).toEqual([]);
    expect(assign).not.toHaveBeenCalled();

    await press(button);

    expect(sentBodies()).toEqual([
      { action: 'prepare', expectedUserId: 'original-operator', revokeAllBrowsers: false },
      { action: 'commit', receipt: END_RECEIPT },
    ]);
    expect(assign).toHaveBeenCalledWith(
      '/api/auth/uts/start?callbackPath=%2Fadmin%2Fsecrets%3Ftab%3Dproduction%26filter%3Drecent'
    );
  });

  it('under UTS a revocation UTS did not confirm keeps the page, its session and a working retry', async () => {
    const button = await mount('uts', [503, 200, 200]);

    await press(button);
    expect(posted()).toEqual([END]);
    expect(assign).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(mockNextAuthSignOut).not.toHaveBeenCalled();
    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe('Sign out and sign in again');

    // The same control repeats the scoped end, and this time prepare and commit are confirmed.
    await press(button);
    expect(posted()).toEqual([END, END, END]);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith(CALLBACK);
    expect(mockNextAuthSignOut).not.toHaveBeenCalled();
  });

  it('under UTS an end UTS did not confirm stays on the page and tells no peer tab', async () => {
    const button = await mount('uts', [200, 503]);

    await press(button);
    expect(posted()).toEqual([END, END]);
    expect(assign).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(button.disabled).toBe(false);
  });

  it('under NextAuth an unconfirmed revocation keeps the session, and the control retries', async () => {
    const button = await mount('nextauth', [503, 200], { revokeAllBrowsers: true });

    await press(button);
    expect(posted()).toEqual([REVOKE]);
    expect(mockNextAuthSignOut).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(button.disabled).toBe(false);

    // The same control retries the revocation, and only its confirmation signs out.
    await press(button);
    expect(posted()).toEqual([REVOKE, REVOKE]);
    expect(mockNextAuthSignOut).toHaveBeenCalledWith({ callbackUrl: CALLBACK });
  });

  it('under NextAuth a 500 revocation also stays on the page', async () => {
    const button = await mount('nextauth', [500], { revokeAllBrowsers: true });

    await press(button);
    expect(posted()).toEqual([REVOKE]);
    expect(mockNextAuthSignOut).not.toHaveBeenCalled();
    expect(button.disabled).toBe(false);
  });

  it('under NextAuth a revocation whose request never answers keeps the session and the control', async () => {
    const button = await mount('nextauth', ['network', 200], { revokeAllBrowsers: true });

    await press(button);
    expect(posted()).toEqual([REVOKE]);
    // The server session may still be live: neither this browser nor its cookies are discarded.
    expect(mockNextAuthSignOut).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(button.disabled).toBe(false);

    // Only the retry's settled revocation signs this browser out.
    await press(button);
    expect(posted()).toEqual([REVOKE, REVOKE]);
    expect(mockNextAuthSignOut).toHaveBeenCalledWith({ callbackUrl: CALLBACK });
  });

  it('binds the revocation to the account the page rendered', async () => {
    const button = await mount('nextauth', [200], {
      expectedUserId: 'synthetic-account',
      revokeAllBrowsers: true,
    });

    await press(button);
    expect(posted()).toEqual([REVOKE]);
    const [, init] = fetchSpy?.mock.calls[0] ?? [];
    expect(init?.headers).toEqual({ 'content-type': 'application/json' });
    expect(typeof init?.body).toBe('string');
    expect(JSON.parse(String(init?.body))).toEqual({ expectedUserId: 'synthetic-account' });
    expect(mockNextAuthSignOut).toHaveBeenCalledWith({ callbackUrl: CALLBACK });
  });

  function sentBodies(): unknown[] {
    return (
      fetchSpy?.mock.calls.map(([, init]) =>
        typeof init?.body === 'string' ? JSON.parse(init.body) : null
      ) ?? []
    );
  }

  it('under NextAuth binds the revocation to the canonical Kilo account, not the OAuth subject', async () => {
    const button = await mount('nextauth', [200], {
      viewerSubject: 'oauth-provider-sub',
      viewerId: 'kilo-canonical-id',
      revokeAllBrowsers: true,
    });

    await press(button);
    // In NextAuth `id` is the provider's `sub`, which names no Kilo account: the revocation must
    // carry `kiloUserId`, the canonical account in both session families.
    expect(sentBodies()).toEqual([{ expectedUserId: 'kilo-canonical-id' }]);
    expect(mockNextAuthSignOut).toHaveBeenCalledWith({ callbackUrl: CALLBACK });
  });

  it('stays closed while the viewer identity loads, so no unbound sign-out starts', async () => {
    const button = await mount('nextauth', [200], { viewerStatus: 'loading' });

    expect(button.disabled).toBe(true);
    await press(button);
    expect(posted()).toEqual([]);
    expect(mockNextAuthSignOut).not.toHaveBeenCalled();
  });

  it('pins the rendered account so a newer sign-in is refused while the retry keeps the original', async () => {
    const button = await mount('uts', [503, 409, 409], { viewerId: 'user-a' });

    await press(button);
    // Another tab signed in as user-b before the retry: the control stays bound to user-a.
    mockViewer.kiloUserId = 'user-b';
    await press(button);
    await press(button);

    expect(sentBodies()).toEqual([
      { action: 'prepare', revokeAllBrowsers: false, expectedUserId: 'user-a' },
      { action: 'prepare', revokeAllBrowsers: false, expectedUserId: 'user-a' },
      { action: 'prepare', revokeAllBrowsers: false, expectedUserId: 'user-a' },
    ]);
    // The newer session is never ended, and this page never leaves for it.
    expect(assign).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(mockNextAuthSignOut).not.toHaveBeenCalled();
    expect(button.disabled).toBe(false);
  });

  it('under NextAuth a session_changed refusal leaves the replacement session intact', async () => {
    const button = await mount('nextauth', [409], {
      expectedUserId: 'user-a',
      revokeAllBrowsers: true,
    });

    await press(button);
    expect(sentBodies()).toEqual([{ expectedUserId: 'user-a' }]);
    // The route revoked nothing: neither this browser's NextAuth session nor its location moves.
    expect(mockNextAuthSignOut).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(button.disabled).toBe(false);
  });

  it('under NextAuth a proven local-only revocation marks the callback', async () => {
    const button = await mount('nextauth', [200], { revoked: false, revokeAllBrowsers: true });

    await press(button);
    expect(mockNextAuthSignOut).toHaveBeenCalledWith({
      callbackUrl: `${CALLBACK}&signout_scope=local`,
    });
  });

  it('under NextAuth a bound global revocation with revoked:false stays bound on the local fallback', async () => {
    const button = await mount('nextauth', [200, 409], {
      revoked: false,
      expectedUserId: 'user-a',
      revokeAllBrowsers: true,
    });

    await press(button);
    expect(sentBodies()).toEqual([
      { expectedUserId: 'user-a' },
      { expectedUserId: 'user-a', localOnly: true },
    ]);
    // A newer account signed in before the local fallback: raw NextAuth signOut must never run.
    expect(mockNextAuthSignOut).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(button.disabled).toBe(false);
  });

  it('by default under UTS ends only this browser and returns to the callback path', async () => {
    const button = await mount('uts', [200, 200], {
      viewerId: 'user-a',
      callbackPath: '/admin/secrets?tab=production',
    });

    await press(button);

    const bodies = sentBodies() as Array<Record<string, unknown>>;
    expect(bodies[0]).toEqual({
      action: 'prepare',
      revokeAllBrowsers: false,
      expectedUserId: 'user-a',
    });
    expect(assign).toHaveBeenCalledWith(
      '/users/sign_in?callbackPath=%2Fadmin%2Fsecrets%3Ftab%3Dproduction'
    );
  });

  it('with revokeAllBrowsers under UTS asks the end to revoke every browser', async () => {
    const button = await mount('uts', [200, 200], {
      viewerId: 'user-a',
      revokeAllBrowsers: true,
    });

    await press(button);

    const bodies = sentBodies() as Array<Record<string, unknown>>;
    expect(bodies[0]).toEqual({
      action: 'prepare',
      revokeAllBrowsers: true,
      expectedUserId: 'user-a',
    });
    expect(assign).toHaveBeenCalledWith(CALLBACK);
  });

  it('by default under NextAuth requests local-only revocation before signing out', async () => {
    const button = await mount('nextauth', [200]);

    await press(button);

    expect(posted()).toEqual(['/api/auth/revoke-web-session']);
    expect(sentBodies()).toEqual([{ localOnly: true }]);
    expect(mockNextAuthSignOut).toHaveBeenCalledWith({ callbackUrl: CALLBACK });
  });
});
