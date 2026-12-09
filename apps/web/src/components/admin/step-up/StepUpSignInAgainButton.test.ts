const mockNextAuthSignOut = jest.fn(async (_options: { callbackUrl: string }) => undefined);

jest.mock('next-auth/react', () => ({
  signOut: (options: { callbackUrl: string }) => mockNextAuthSignOut(options),
}));
jest.mock('next/navigation', () => ({ usePathname: () => '/admin/users' }));
// The rendered account the provider resolved for this page, as a real parent would expose it.
const mockViewer: {
  status: 'authenticated' | 'unauthenticated' | 'loading';
  identityPending: boolean;
  id: string | undefined;
  kiloUserId: string | undefined;
} = { status: 'authenticated', identityPending: false, id: undefined, kiloUserId: undefined };
jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => mockViewer,
}));

import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from '@jest/globals';
import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import {
  BrowserSessionModeContext,
  SignOutUnfinishedError,
  type BrowserSessionMode,
  type BrowserSignOutOptions,
} from '@/lib/auth/browser-sign-out';
import {
  StepUpSignInAgainButton,
  performStepUpReauth,
  reauthRequiredFromSearch,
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

describe('performStepUpReauth', () => {
  it('revokes sessions before signing out to the current path', async () => {
    const calls: string[] = [];
    await performStepUpReauth({
      mode: 'nextauth',
      pathname: '/admin/users',
      revoke: async () => {
        calls.push('revoke');
      },
      signOut: async options => {
        calls.push(`signOut:${options.callbackUrl}`);
      },
    });

    expect(calls).toEqual(['revoke', 'signOut:/users/sign_in?callbackPath=%2Fadmin%2Fusers']);
  });

  it('keeps the page and session when the revocation request never answers', async () => {
    const signOut = jest.fn(async (_options: { callbackUrl: string }) => {});
    const error: unknown = await performStepUpReauth({
      mode: 'nextauth',
      pathname: '/admin',
      revoke: async () => {
        throw new Error('offline');
      },
      signOut,
    }).then(
      () => null,
      (thrown: unknown) => thrown
    );
    expect(error).toBeInstanceOf(SignOutUnfinishedError);
    expect(signOut).not.toHaveBeenCalled();
  });

  it('under UTS asks the sign-out itself to revoke every browser, and revokes nothing first', async () => {
    const revoke = jest.fn(async () => {});
    const signOut = jest.fn(async (_options: BrowserSignOutOptions) => {});
    await performStepUpReauth({ mode: 'uts', pathname: '/admin', revoke, signOut });

    expect(revoke).not.toHaveBeenCalled();
    expect(signOut).toHaveBeenCalledWith({
      callbackUrl: '/users/sign_in?callbackPath=%2Fadmin',
      revokeAllBrowsers: true,
    });
  });

  it('does not sign out after a newly scoped browser refuses legacy revocation', async () => {
    const signOut = jest.fn(async (_options: BrowserSignOutOptions) => {});
    await expect(
      performStepUpReauth({
        mode: 'nextauth',
        pathname: '/admin',
        revoke: () => Promise.resolve(new Response(null, { status: 409 })),
        signOut,
      })
    ).rejects.toThrow('The sign-out did not finish');
    expect(signOut).not.toHaveBeenCalled();
  });

  it('does not sign out after a 500 revocation answer', async () => {
    const signOut = jest.fn(async (_options: BrowserSignOutOptions) => {});
    const error: unknown = await performStepUpReauth({
      mode: 'nextauth',
      pathname: '/admin',
      revoke: () => Promise.resolve(new Response(null, { status: 500 })),
      signOut,
    }).then(
      () => null,
      (thrown: unknown) => thrown
    );
    expect(error).toBeInstanceOf(SignOutUnfinishedError);
    expect(signOut).not.toHaveBeenCalled();
  });

  it('does not sign out after a 503 revocation answer and reports its retry delay', async () => {
    const signOut = jest.fn(async (_options: BrowserSignOutOptions) => {});
    const error: unknown = await performStepUpReauth({
      mode: 'nextauth',
      pathname: '/admin',
      revoke: () =>
        Promise.resolve(new Response(null, { status: 503, headers: { 'retry-after': '7' } })),
      signOut,
    }).then(
      () => null,
      (thrown: unknown) => thrown
    );
    expect(error).toBeInstanceOf(SignOutUnfinishedError);
    expect((error as SignOutUnfinishedError).retryAfterSeconds).toBe(7);
    expect(signOut).not.toHaveBeenCalled();
  });

  it('signs out after a confirmed revocation answer', async () => {
    const signOut = jest.fn(async (_options: BrowserSignOutOptions) => {});
    await performStepUpReauth({
      mode: 'nextauth',
      pathname: '/admin',
      revoke: () => Promise.resolve(Response.json({ success: true, revoked: true })),
      signOut,
    });

    expect(signOut).toHaveBeenCalledWith({
      callbackUrl: '/users/sign_in?callbackPath=%2Fadmin',
    });
  });

  it('finishes locally when the confirmed answer already cleared the cookies', async () => {
    const signOut = jest.fn(async (_options: BrowserSignOutOptions) => {});
    const assign = jest.fn();
    const setItem = jest.fn();
    Object.assign(globalThis, {
      window: { location: { assign }, localStorage: { setItem } },
    });
    try {
      await performStepUpReauth({
        mode: 'nextauth',
        pathname: '/admin',
        revoke: () =>
          Promise.resolve(
            Response.json(
              { success: true, revoked: true },
              { headers: { 'x-kilo-session-cleared': '1' } }
            )
          ),
        signOut,
      });

      // A second NextAuth sign-out would be unbound and could discard the newer session's cookie.
      expect(signOut).not.toHaveBeenCalled();
      expect(setItem).toHaveBeenCalledTimes(1);
      expect(assign).toHaveBeenCalledWith('/users/sign_in?callbackPath=%2Fadmin');
    } finally {
      Reflect.deleteProperty(globalThis, 'window');
    }
  });

  it('marks a 2xx that proved no live session as a local-only sign-out', async () => {
    const signOut = jest.fn(async (_options: BrowserSignOutOptions) => {});
    await performStepUpReauth({
      mode: 'nextauth',
      pathname: '/admin',
      revoke: () => Promise.resolve(Response.json({ success: true, revoked: false })),
      signOut,
    });

    // The page can tell this from a confirmed global sign-out after it navigates.
    expect(signOut).toHaveBeenCalledWith({
      callbackUrl: '/users/sign_in?callbackPath=%2Fadmin&signout_scope=local',
    });
  });

  it('under UTS forwards the rendered account to the sign-out that revokes every browser', async () => {
    const revoke = jest.fn(async () => {});
    const signOut = jest.fn(async (_options: BrowserSignOutOptions) => {});
    await performStepUpReauth({
      mode: 'uts',
      pathname: '/admin',
      expectedUserId: 'user-a',
      revoke,
      signOut,
    });

    expect(signOut).toHaveBeenCalledWith({
      callbackUrl: '/users/sign_in?callbackPath=%2Fadmin',
      revokeAllBrowsers: true,
      expectedUserId: 'user-a',
    });
  });

  it('does not sign out after a 2xx that names no revocation outcome', async () => {
    const signOut = jest.fn(async (_options: BrowserSignOutOptions) => {});
    const error: unknown = await performStepUpReauth({
      mode: 'nextauth',
      pathname: '/admin',
      revoke: () => Promise.resolve(Response.json({ success: true })),
      signOut,
    }).then(
      () => null,
      (thrown: unknown) => thrown
    );
    expect(error).toBeInstanceOf(SignOutUnfinishedError);
    expect(signOut).not.toHaveBeenCalled();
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
    setItem.mockClear();
    mockNextAuthSignOut.mockClear();
    mockViewer.status = 'authenticated';
    mockViewer.identityPending = false;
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
    Object.defineProperty(window, 'location', { value: { assign }, configurable: true });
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
          createElement(StepUpSignInAgainButton, {
            ...(options.expectedUserId === undefined
              ? {}
              : { expectedUserId: options.expectedUserId }),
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
    const button = await mount('nextauth', [503, 200]);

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
    const button = await mount('nextauth', [500]);

    await press(button);
    expect(posted()).toEqual([REVOKE]);
    expect(mockNextAuthSignOut).not.toHaveBeenCalled();
    expect(button.disabled).toBe(false);
  });

  it('under NextAuth a revocation whose request never answers keeps the session and the control', async () => {
    const button = await mount('nextauth', ['network', 200]);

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
    const button = await mount('nextauth', [200], { expectedUserId: 'synthetic-account' });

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
      { action: 'prepare', revokeAllBrowsers: true, expectedUserId: 'user-a' },
      { action: 'prepare', revokeAllBrowsers: true, expectedUserId: 'user-a' },
      { action: 'prepare', revokeAllBrowsers: true, expectedUserId: 'user-a' },
    ]);
    // The newer session is never ended, and this page never leaves for it.
    expect(assign).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(mockNextAuthSignOut).not.toHaveBeenCalled();
    expect(button.disabled).toBe(false);
  });

  it('under NextAuth a session_changed refusal leaves the replacement session intact', async () => {
    const button = await mount('nextauth', [409], { expectedUserId: 'user-a' });

    await press(button);
    expect(sentBodies()).toEqual([{ expectedUserId: 'user-a' }]);
    // The route revoked nothing: neither this browser's NextAuth session nor its location moves.
    expect(mockNextAuthSignOut).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(button.disabled).toBe(false);
  });

  it('under NextAuth a proven local-only revocation marks the callback', async () => {
    const button = await mount('nextauth', [200], { revoked: false });

    await press(button);
    expect(mockNextAuthSignOut).toHaveBeenCalledWith({
      callbackUrl: `${CALLBACK}&signout_scope=local`,
    });
  });
});
