// The page's UTS viewer, read live through the provider hook so a test can change it between presses.
const mockViewer: {
  status: 'authenticated' | 'unauthenticated' | 'loading';
  kiloUserId: string | undefined;
} = { status: 'authenticated', kiloUserId: undefined };

jest.mock('@/components/auth/UtsSessionProvider', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@/components/auth/UtsSessionProvider'
  );
  const { useRef } = jest.requireActual<typeof ReactModule>('react');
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
    expect(resolveStepUpCallbackPath('/admin/secrets\t', '/admin/secrets')).toBe('/admin/secrets');
    expect(resolveStepUpCallbackPath('/admin/\u00e9', '/admin/secrets')).toBe('/admin/secrets');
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
    mockViewer.status = 'authenticated';
    mockViewer.kiloUserId = undefined;
  });

  async function mount(
    mode: BrowserSessionMode,
    answers: (number | 'network')[],
    options: {
      expectedUserId?: string;
      viewerId?: string;
      viewerStatus?: 'authenticated' | 'unauthenticated' | 'loading';
      revokeAllBrowsers?: boolean;
      callbackPath?: string;
      interstitialUrl?: URL;
    } = {}
  ) {
    mockViewer.status = options.viewerStatus ?? 'authenticated';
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
    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe('Sign out and sign in again');

    // The same control repeats the scoped end, and this time prepare and commit are confirmed.
    await press(button);
    expect(posted()).toEqual([END, END, END]);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith(CALLBACK);
  });

  it('under UTS an end UTS did not confirm stays on the page and tells no peer tab', async () => {
    const button = await mount('uts', [200, 503]);

    await press(button);
    expect(posted()).toEqual([END, END]);
    expect(assign).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(button.disabled).toBe(false);
  });

  function sentBodies(): unknown[] {
    return (
      fetchSpy?.mock.calls.map(([, init]) =>
        typeof init?.body === 'string' ? JSON.parse(init.body) : null
      ) ?? []
    );
  }

  it('stays closed while the viewer identity loads, so no unbound sign-out starts', async () => {
    const button = await mount('uts', [200, 200], { viewerStatus: 'loading' });

    expect(button.disabled).toBe(true);
    await press(button);
    expect(posted()).toEqual([]);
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
});
