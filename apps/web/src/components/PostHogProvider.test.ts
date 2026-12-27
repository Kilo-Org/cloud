import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import React, { act, createElement, StrictMode, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import posthog from 'posthog-js';
import { usePostHog } from 'posthog-js/react';
import { PostHogProvider } from './PostHogProvider';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('posthog-js', () => {
  const client = {
    __loaded: false,
    init: jest.fn(),
    capture: jest.fn(),
    identify: jest.fn(),
    reset: jest.fn(),
    opt_out_capturing: jest.fn(),
    set_config: jest.fn(),
    setPersonProperties: jest.fn(),
    startSessionRecording: jest.fn(),
    stopSessionRecording: jest.fn(),
    debug: jest.fn(),
    get_property: jest.fn(),
  };
  return { __esModule: true, default: client };
});

jest.mock('posthog-js/react', () => {
  const ReactModule = jest.requireActual<typeof React>('react');
  const PostHogContext = ReactModule.createContext<unknown>(undefined);
  return {
    PostHogProvider: ({ children, client }: { children: React.ReactNode; client: unknown }) =>
      ReactModule.createElement(PostHogContext.Provider, { value: client }, children),
    usePostHog: () => {
      const client = ReactModule.useContext(PostHogContext);
      if (client === undefined) {
        throw new Error('usePostHog was used before the PostHogProvider was initialized');
      }
      return client;
    },
  };
});

let mockPathname = '/pricing';
let mockSearchParams = '';
let mockSearchParamsSnapshot = '';
let mockSearchParamsObject = new URLSearchParams();
let mockBrowserViewer: {
  status: string;
  kiloUserId?: string;
  email: string | null;
  name: string | null;
} = { status: 'unauthenticated', kiloUserId: undefined, email: null, name: null };

jest.mock('next/navigation', () => ({
  usePathname: () => mockPathname,
  useSearchParams: () => {
    if (mockSearchParamsSnapshot !== mockSearchParams) {
      mockSearchParamsSnapshot = mockSearchParams;
      mockSearchParamsObject = new URLSearchParams(mockSearchParams);
    }
    return mockSearchParamsObject;
  },
}));

jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => mockBrowserViewer,
}));

const mockPostHog = posthog as unknown as {
  __loaded: boolean;
  init: jest.Mock;
  capture: jest.Mock;
  identify: jest.Mock;
  reset: jest.Mock;
  opt_out_capturing: jest.Mock;
  set_config: jest.Mock;
  setPersonProperties: jest.Mock;
  stopSessionRecording: jest.Mock;
  get_property: jest.Mock;
};

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

type Mounted = { root: Root; container: HTMLElement; cleanup: () => void };

let mounted: Mounted | undefined;
const originalNodeEnv = process.env.NODE_ENV;
const originalPostHogKey = process.env.NEXT_PUBLIC_POSTHOG_KEY;

function setNodeEnv(value: string | undefined): void {
  const env = process.env as Record<string, string | undefined>;
  if (value === undefined) delete env.NODE_ENV;
  else env.NODE_ENV = value;
}

function installDom(
  pathname: string,
  cookie?: string,
  locationPathname = pathname
): { container: HTMLElement; cleanup: () => void } {
  const requireFromHere = createRequire(__filename);
  const linkedom = requireFromHere('linkedom') as LinkedomModule;
  const { window, document } = linkedom.parseHTML(
    `<!doctype html><html><body><div id="root"></div></body></html>`
  );
  Object.defineProperty(window, 'location', {
    value: { origin: 'https://app.kilo.ai', pathname: locationPathname },
    configurable: true,
    writable: true,
  });
  if (cookie) {
    Object.defineProperty(document, 'cookie', {
      value: cookie,
      configurable: true,
      writable: true,
    });
  }
  Object.defineProperty(window, 'localStorage', {
    value: {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    },
    configurable: true,
  });
  const installed = {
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
    localStorage: window.localStorage,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  for (const [name, value] of Object.entries(installed)) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }

  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => {
      Reflect.deleteProperty(globalThis, 'posthog');
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

function renderProvider(
  pathname: string,
  cookie?: string,
  locationPathname = pathname,
  child: React.ReactNode = createElement('div', null, 'child'),
  strictMode = false
) {
  mockPathname = pathname;
  const dom = installDom(pathname, cookie, locationPathname);
  const entry: Mounted = {
    root: undefined as unknown as Root,
    container: dom.container,
    cleanup: () => {
      act(() => entry.root.unmount());
      dom.cleanup();
    },
  };
  mounted = entry;
  act(() => {
    entry.root = createRoot(dom.container);
    const tree = createElement(PostHogProvider, null, child);
    entry.root.render(strictMode ? createElement(StrictMode, null, tree) : tree);
  });
  return entry;
}

async function flushAsyncWork() {
  await act(async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  });
}

async function mountProvider(
  pathname: string,
  cookie?: string,
  locationPathname = pathname,
  child: React.ReactNode = createElement('div', null, 'child'),
  strictMode = false
) {
  const entry = renderProvider(pathname, cookie, locationPathname, child, strictMode);
  await flushAsyncWork();
  return entry;
}

function PostHogConsumer() {
  const client = usePostHog();
  return createElement('div', null, client ? 'has-client' : 'missing-client');
}

type StaticImport = { specifier: string; typeOnly: boolean };

function getStaticImports(source: string): StaticImport[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
  const imports: StaticImport[] = [];
  const importPattern =
    /(?:^|[;\n])\s*import\s+(type\s+)?(?:[\w*{}\s,$]+?\s+from\s+)?['"]([^'"]+)['"]/g;
  for (const match of code.matchAll(importPattern)) {
    imports.push({ typeOnly: Boolean(match[1]), specifier: match[2]! });
  }
  const reExportPattern =
    /(?:^|[;\n])\s*export\s+(type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s*from\s*['"]([^'"]+)['"]/g;
  for (const match of code.matchAll(reExportPattern)) {
    imports.push({ typeOnly: Boolean(match[1]), specifier: match[2]! });
  }
  return imports;
}

const webRoot = resolve(__dirname, '../..');
const webSrcRoot = resolve(webRoot, 'src');
const repoRoot = resolve(webRoot, '../..');
const posthogReactShimPath = resolve(webSrcRoot, 'lib/posthog-react.tsx');

function resolveLocalModule(specifier: string, fromFile: string): string | undefined {
  let base: string | undefined;
  if (specifier === 'posthog-js/react') {
    base = posthogReactShimPath;
  } else if (specifier.startsWith('@/')) {
    base = resolve(webSrcRoot, specifier.slice(2));
  } else if (specifier.startsWith('.')) {
    base = resolve(dirname(fromFile), specifier);
  } else if (specifier.startsWith('@kilocode/web-shared/')) {
    base = resolve(
      repoRoot,
      'packages/web-shared/src',
      specifier.slice('@kilocode/web-shared/'.length)
    );
  } else if (specifier.startsWith('@kilocode/app-shared/')) {
    base = resolve(
      repoRoot,
      'packages/app-shared/src',
      specifier.slice('@kilocode/app-shared/'.length)
    );
  } else {
    return undefined;
  }

  const withoutJsExtension = base.replace(/\.(?:js|jsx)$/, '');
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${withoutJsExtension}.ts`,
    `${withoutJsExtension}.tsx`,
    resolve(base, 'index.ts'),
    resolve(base, 'index.tsx'),
  ];
  return candidates.find(candidate => existsSync(candidate) && statSync(candidate).isFile());
}

function initOptions(): Record<string, any> {
  expect(mockPostHog.init).toHaveBeenCalled();
  return mockPostHog.init.mock.calls[0]![1] as Record<string, any>;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPostHog.__loaded = false;
  mockPostHog.get_property.mockReturnValue(undefined);
  mockPathname = '/pricing';
  mockSearchParams = '';
  mockBrowserViewer = {
    status: 'unauthenticated',
    kiloUserId: undefined,
    email: null,
    name: null,
  };
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test_key';
  setNodeEnv('production');
});

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
  jest.restoreAllMocks();
  delete (globalThis as typeof globalThis & { __KILO_EAGER_POSTHOG__?: unknown })
    .__KILO_EAGER_POSTHOG__;
  setNodeEnv(originalNodeEnv);
  if (originalPostHogKey === undefined) delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
  else process.env.NEXT_PUBLIC_POSTHOG_KEY = originalPostHogKey;
});

describe('PostHogProvider', () => {
  it.each([
    '/admin',
    '/admin/users',
    '/app-shell/browser',
    '/auth/verify-magic-link',
    '/s/token',
    '/share/id',
    '/users/accept-invite/token',
    '/device-auth/codes',
    '/passkey-approval',
    '/kfactory-workflow-approval/run',
  ])('does not initialize PostHog on restricted route %s', async pathname => {
    const entry = await mountProvider(pathname);

    expect(entry.container.textContent).toBe('child');
    expect(mockPostHog.init).not.toHaveBeenCalled();
    expect((globalThis.window as typeof window & { posthog?: unknown }).posthog).toBeUndefined();
    expect(mockPostHog.capture).not.toHaveBeenCalled();
  });

  it('keeps PostHog context on restricted routes without identify or pageviews', async () => {
    const entry = await mountProvider(
      '/app-shell/organizations/acme/sso',
      undefined,
      '/app-shell/organizations/acme/sso',
      createElement(PostHogConsumer)
    );

    expect(entry.container.textContent).toBe('has-client');
    expect(mockPostHog.init).not.toHaveBeenCalled();
    expect(mockPostHog.capture).not.toHaveBeenCalled();
    expect(mockPostHog.identify).not.toHaveBeenCalled();
    expect((globalThis.window as typeof window & { posthog?: unknown }).posthog).toBeUndefined();
  });

  it('does not initialize or emit events when window.location.pathname is restricted', async () => {
    mockBrowserViewer = {
      status: 'authenticated',
      kiloUserId: 'test-account-opaque-window-route',
      email: null,
      name: null,
    };
    const entry = await mountProvider('/pricing', undefined, '/admin/users');

    expect(entry.container.textContent).toBe('child');
    expect(mockPostHog.init).not.toHaveBeenCalled();
    expect(mockPostHog.capture).not.toHaveBeenCalled();
    expect(mockPostHog.identify).not.toHaveBeenCalled();
    expect((globalThis.window as typeof window & { posthog?: unknown }).posthog).toBeUndefined();
  });

  it.each(['/admin%2Fusers', '/foo/../admin/users', '/%61dmin/users'])(
    'does not initialize PostHog on normalized restricted route %s',
    async pathname => {
      const entry = await mountProvider(pathname);

      expect(entry.container.textContent).toBe('child');
      expect(mockPostHog.init).not.toHaveBeenCalled();
      expect((globalThis.window as typeof window & { posthog?: unknown }).posthog).toBeUndefined();
    }
  );

  it('disables PostHog Web Experiments whenever PostHog initializes', async () => {
    await mountProvider('/pricing');

    expect(initOptions().disable_web_experiments).toBe(true);
    expect((globalThis.window as typeof window & { posthog?: unknown }).posthog).toBe(mockPostHog);
  });

  it('stops capture and recording on restricted routes and reuses initialization', async () => {
    const entry = await mountProvider('/pricing');
    const options = initOptions();
    expect(options.disable_web_experiments).toBe(true);
    expect(options.before_send({ event: 'allowed' })).not.toBeNull();

    mockPostHog.capture.mockClear();
    mockPathname = '/admin/users';
    act(() => {
      entry.root.render(createElement(PostHogProvider, null, createElement('div', null, 'child')));
    });

    expect(mockPostHog.stopSessionRecording).toHaveBeenCalled();
    expect(mockPostHog.set_config).toHaveBeenCalledWith({ disable_session_recording: true });
    expect(mockPostHog.opt_out_capturing).not.toHaveBeenCalled();
    expect(mockPostHog.capture).not.toHaveBeenCalled();
    expect(options.before_send({ event: 'restricted' })).toBeNull();

    mockPathname = '/pricing';
    act(() => {
      entry.root.render(createElement(PostHogProvider, null, createElement('div', null, 'child')));
    });

    expect(mockPostHog.init).toHaveBeenCalledTimes(1);
    expect(mockPostHog.capture).toHaveBeenCalledWith('$pageview', expect.any(Object));
    expect(options.before_send({ event: 'allowed-again' })).not.toBeNull();
  });

  it('initializes once when navigating from a restricted route to an allowed route', async () => {
    const entry = await mountProvider('/admin');

    expect(mockPostHog.init).not.toHaveBeenCalled();

    mockPathname = '/pricing';
    act(() => {
      entry.root.render(createElement(PostHogProvider, null, createElement('div', null, 'child')));
    });
    await flushAsyncWork();

    expect(mockPostHog.init).toHaveBeenCalledTimes(1);
    expect(initOptions().disable_web_experiments).toBe(true);
    expect(mockPostHog.capture).toHaveBeenCalledWith('$pageview', expect.any(Object));
  });

  it('never exports a third-party advertising cookie canary to PostHog', async () => {
    const canary = 'CANARY_FBP_DO_NOT_EXPORT';
    await mountProvider('/pricing', `_fbp=fb.1.1700000000000.${canary}`);
    expect(globalThis.document.cookie).toContain(canary);

    const options = initOptions();
    act(() => {
      options.loaded(mockPostHog);
    });

    expect(JSON.stringify(mockPostHog.init.mock.calls)).not.toContain(canary);
    expect(JSON.stringify(mockPostHog.capture.mock.calls)).not.toContain(canary);
    expect(JSON.stringify(mockPostHog.identify.mock.calls)).not.toContain(canary);
    expect(JSON.stringify(mockPostHog.setPersonProperties.mock.calls)).not.toContain(canary);
    expect(mockPostHog.setPersonProperties).not.toHaveBeenCalled();
    expect(JSON.stringify(options.session_recording)).not.toContain(canary);
  });

  it('masks replay text and disables recording on protected routes before pageviews', async () => {
    const entry = await mountProvider('/pricing');

    const options = initOptions();
    expect(options.session_recording).toEqual({ maskAllInputs: true, maskTextSelector: '*' });
    expect(options.disable_session_recording).toBe(false);

    mockPathname = '/cloud/chat';
    act(() => {
      entry.root.render(createElement(PostHogProvider, null, createElement('div', null, 'child')));
    });

    expect(options.session_recording).toEqual({ maskAllInputs: true, maskTextSelector: '*' });
    expect(mockPostHog.stopSessionRecording).toHaveBeenCalled();
    const stopOrder = mockPostHog.stopSessionRecording.mock.invocationCallOrder[0]!;
    const pageviewOrder = mockPostHog.capture.mock.invocationCallOrder[1]!;
    expect(stopOrder).toBeLessThan(pageviewOrder);
  });

  it('starts with session recording disabled on Cloud Agent routes', async () => {
    await mountProvider('/cloud/sessions/session-1');

    const options = initOptions();
    expect(options.disable_session_recording).toBe(true);
    expect(options.session_recording).toEqual({ maskAllInputs: true, maskTextSelector: '*' });
  });

  it('redacts repository filter canaries from captured pageview URLs', async () => {
    const repoCanary = 'canary-private-repo-marker-5d3f1b';
    mockSearchParams = new URLSearchParams({
      repoFullName: repoCanary,
      tab: 'findings',
    }).toString();
    await mountProvider('/organizations/acme/security/audit-report');

    expect(JSON.stringify(mockPostHog.capture.mock.calls)).not.toContain(repoCanary);
    expect(mockPostHog.capture).toHaveBeenCalledWith('$pageview', {
      $current_url: expect.stringMatching(
        /\/organizations\/acme\/security\/audit-report\?tab=findings$/
      ),
    });
  });

  it('identifies authenticated viewers by opaque id without email or name canaries', async () => {
    const opaqueAccountId = 'test-account-opaque-7f3a9c';
    const emailCanary = 'canary.pii.email.marker@example.invalid';
    const nameCanary = 'Canary PII Display Name Marker';
    mockPostHog.__loaded = true;
    mockBrowserViewer = {
      status: 'authenticated',
      kiloUserId: opaqueAccountId,
      email: emailCanary,
      name: nameCanary,
    };

    await mountProvider('/pricing');
    const options = initOptions();

    expect(mockPostHog.identify).toHaveBeenCalledTimes(1);
    expect(mockPostHog.identify).toHaveBeenCalledWith(opaqueAccountId);
    expect(mockPostHog.setPersonProperties).not.toHaveBeenCalled();

    const sanitized = options.before_send({
      uuid: 'test-event',
      event: '$identify',
      properties: {
        email: emailCanary,
        $email: emailCanary,
        name: nameCanary,
        $name: nameCanary,
        plan: 'pro',
      },
      $set: { email: emailCanary, name: nameCanary, plan: 'pro' },
      $set_once: { email: emailCanary, name: nameCanary },
    });
    const egressCalls = JSON.stringify([
      mockPostHog.init.mock.calls,
      mockPostHog.identify.mock.calls,
      mockPostHog.capture.mock.calls,
      mockPostHog.setPersonProperties.mock.calls,
      sanitized,
    ]);
    expect(egressCalls).not.toContain(emailCanary);
    expect(egressCalls).not.toContain(nameCanary);
  });

  it('defers identification until an opaque id resolves without email fallback', async () => {
    const opaqueAccountId = 'test-account-opaque-2b8e4d';
    const emailCanary = 'canary.unresolved.id@example.invalid';
    const nameCanary = 'Canary Unresolved Display Name';
    mockPostHog.__loaded = true;
    mockBrowserViewer = {
      status: 'authenticated',
      kiloUserId: undefined,
      email: emailCanary,
      name: nameCanary,
    };

    const entry = await mountProvider('/pricing');
    expect(mockPostHog.identify).not.toHaveBeenCalled();
    expect(JSON.stringify(mockPostHog.identify.mock.calls)).not.toContain(emailCanary);

    mockBrowserViewer = { ...mockBrowserViewer, kiloUserId: opaqueAccountId };
    act(() => {
      entry.root.render(createElement(PostHogProvider, null, createElement('div', null, 'child')));
    });

    expect(mockPostHog.identify).toHaveBeenCalledTimes(1);
    expect(mockPostHog.identify).toHaveBeenCalledWith(opaqueAccountId);
    expect(JSON.stringify(mockPostHog.identify.mock.calls)).not.toContain(emailCanary);
    expect(JSON.stringify(mockPostHog.identify.mock.calls)).not.toContain(nameCanary);
  });

  it('resets analytics identity on authenticated-to-unauthenticated transitions', async () => {
    mockPostHog.__loaded = true;
    mockBrowserViewer = {
      status: 'authenticated',
      kiloUserId: 'test-account-opaque-5c1f2a',
      email: 'canary.logout@example.invalid',
      name: 'Canary Logout Name',
    };
    const entry = await mountProvider('/pricing');
    expect(mockPostHog.reset).not.toHaveBeenCalled();

    mockBrowserViewer = { ...mockBrowserViewer, kiloUserId: undefined };
    act(() => {
      entry.root.render(createElement(PostHogProvider, null, createElement('div', null, 'child')));
    });
    expect(mockPostHog.reset).not.toHaveBeenCalled();

    mockBrowserViewer = {
      status: 'unauthenticated',
      kiloUserId: undefined,
      email: null,
      name: null,
    };
    act(() => {
      entry.root.render(createElement(PostHogProvider, null, createElement('div', null, 'child')));
    });
    expect(mockPostHog.reset).toHaveBeenCalledTimes(1);
  });

  it('resets persisted identified state when an unauthenticated page mounts', async () => {
    mockPostHog.__loaded = true;
    mockPostHog.get_property.mockReturnValue('identified');

    await mountProvider('/pricing');

    expect(mockPostHog.get_property).toHaveBeenCalledWith('$user_state');
    expect(mockPostHog.reset).toHaveBeenCalledTimes(1);
    expect(mockPostHog.identify).not.toHaveBeenCalled();
  });

  it('leaves anonymous visitors untouched when an unauthenticated page mounts', async () => {
    mockPostHog.__loaded = true;
    mockPostHog.get_property.mockReturnValue('anonymous');

    await mountProvider('/pricing');

    expect(mockPostHog.reset).not.toHaveBeenCalled();
    expect(mockPostHog.identify).not.toHaveBeenCalled();
  });

  it('re-runs identification once posthog finishes loading', async () => {
    const opaqueAccountId = 'test-account-opaque-9d4e7b';
    mockPostHog.__loaded = false;
    mockBrowserViewer = {
      status: 'authenticated',
      kiloUserId: opaqueAccountId,
      email: 'canary.loading@example.invalid',
      name: 'Canary Loading Name',
    };

    await mountProvider('/pricing');
    expect(mockPostHog.identify).not.toHaveBeenCalled();

    mockPostHog.__loaded = true;
    const options = initOptions();
    act(() => {
      options.loaded(mockPostHog);
    });

    expect(mockPostHog.identify).toHaveBeenCalledTimes(1);
    expect(mockPostHog.identify).toHaveBeenCalledWith(opaqueAccountId);
  });

  it('re-runs a persisted identity reset once posthog finishes loading', async () => {
    mockPostHog.__loaded = false;
    mockPostHog.get_property.mockReturnValue('identified');

    await mountProvider('/pricing');
    expect(mockPostHog.reset).not.toHaveBeenCalled();

    mockPostHog.__loaded = true;
    const options = initOptions();
    act(() => {
      options.loaded(mockPostHog);
    });

    expect(mockPostHog.reset).toHaveBeenCalledTimes(1);
  });

  it('loads and initializes PostHog only after mount', async () => {
    const entry = renderProvider('/pricing');

    expect(entry.container.textContent).toBe('child');
    expect(mockPostHog.init).not.toHaveBeenCalled();
    expect(mockPostHog.capture).not.toHaveBeenCalled();
    expect((globalThis.window as typeof window & { posthog?: unknown }).posthog).toBeUndefined();

    await flushAsyncWork();

    expect(mockPostHog.init).toHaveBeenCalledTimes(1);
    expect(mockPostHog.capture).toHaveBeenCalledWith('$pageview', expect.any(Object));
  });

  it('does not initialize if the route becomes restricted while loading is pending', async () => {
    const entry = renderProvider('/pricing');
    expect(mockPostHog.init).not.toHaveBeenCalled();

    mockPathname = '/admin/users';
    act(() => {
      entry.root.render(createElement(PostHogProvider, null, createElement('div', null, 'child')));
    });
    await flushAsyncWork();

    expect(mockPostHog.init).not.toHaveBeenCalled();
    expect(mockPostHog.capture).not.toHaveBeenCalled();
    expect((globalThis.window as typeof window & { posthog?: unknown }).posthog).toBeUndefined();
  });

  it('bounds deferred calls queued before the SDK attaches', () => {
    (
      globalThis as typeof globalThis & { __KILO_EAGER_POSTHOG__?: typeof posthog }
    ).__KILO_EAGER_POSTHOG__ = mockPostHog as unknown as typeof posthog;

    const totalCalls = 1000;
    function BurstCaller() {
      const client = usePostHog();
      useEffect(() => {
        for (let index = 0; index < totalCalls; index += 1) {
          client.capture(`burst_${index}`);
        }
      }, [client]);
      return createElement('div', null, 'child');
    }

    renderProvider('/pricing', undefined, '/pricing', createElement(BurstCaller));

    const replayed = mockPostHog.capture.mock.calls
      .map(call => call[0])
      .filter((event): event is string => typeof event === 'string' && event.startsWith('burst_'));
    expect(replayed.length).toBeGreaterThan(0);
    expect(replayed.length).toBeLessThan(totalCalls);
    expect(replayed[0]).toBe('burst_0');
  });

  it('clears and disables deferred calls when the PostHog key is missing', async () => {
    delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    let callerClient: ReturnType<typeof usePostHog> | undefined;
    function EarlyCaller() {
      const client = usePostHog();
      callerClient = client;
      useEffect(() => {
        client.capture('early_before_missing_key');
      }, [client]);
      return createElement('div', null, 'child');
    }

    const entry = await mountProvider(
      '/pricing',
      undefined,
      '/pricing',
      createElement(EarlyCaller)
    );

    expect(errorSpy).toHaveBeenCalledWith('PostHog Disabled! - PostHog key is not defined');
    expect(mockPostHog.init).not.toHaveBeenCalled();

    callerClient?.capture('captured_while_disabled');

    process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test_key';
    mockPathname = '/admin/users';
    act(() => {
      entry.root.render(createElement(PostHogProvider, null, createElement(EarlyCaller)));
    });
    mockPathname = '/pricing';
    act(() => {
      entry.root.render(createElement(PostHogProvider, null, createElement(EarlyCaller)));
    });
    await flushAsyncWork();

    expect(mockPostHog.init).toHaveBeenCalledTimes(1);
    const replayed = mockPostHog.capture.mock.calls.map(call => call[0]);
    expect(replayed).not.toContain('early_before_missing_key');
    expect(replayed).not.toContain('captured_while_disabled');
    expect(replayed).toContain('$pageview');

    callerClient?.capture('captured_after_retry');
    expect(mockPostHog.capture).toHaveBeenCalledWith('captured_after_retry');
  });

  it('clears and disables deferred calls when PostHog initialization throws', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockPostHog.init.mockImplementationOnce(() => {
      throw new Error('init failed');
    });
    let callerClient: ReturnType<typeof usePostHog> | undefined;
    function EarlyCaller() {
      const client = usePostHog();
      callerClient = client;
      useEffect(() => {
        client.capture('early_before_init_failure');
      }, [client]);
      return createElement('div', null, 'child');
    }

    const entry = await mountProvider(
      '/pricing',
      undefined,
      '/pricing',
      createElement(EarlyCaller)
    );

    expect(errorSpy).toHaveBeenCalledWith(
      'PostHog Disabled! - failed to load PostHog',
      expect.any(Error)
    );
    expect(mockPostHog.init).toHaveBeenCalledTimes(1);

    callerClient?.capture('captured_after_init_failure');

    mockPathname = '/admin/users';
    act(() => {
      entry.root.render(createElement(PostHogProvider, null, createElement(EarlyCaller)));
    });
    mockPathname = '/pricing';
    act(() => {
      entry.root.render(createElement(PostHogProvider, null, createElement(EarlyCaller)));
    });
    await flushAsyncWork();

    expect(mockPostHog.init).toHaveBeenCalledTimes(2);
    const replayed = mockPostHog.capture.mock.calls.map(call => call[0]);
    expect(replayed).not.toContain('early_before_init_failure');
    expect(replayed).not.toContain('captured_after_init_failure');
    expect(replayed).toContain('$pageview');

    callerClient?.capture('captured_after_retry');
    expect(mockPostHog.capture).toHaveBeenCalledWith('captured_after_retry');
  });

  it('keeps children mounted and replays early consumer events after loading', async () => {
    let mounts = 0;
    let unmounts = 0;
    let updateChild: ((value: string) => void) | undefined;

    function StatefulChild() {
      const [value, setValue] = useState('initial');
      const client = usePostHog();
      updateChild = setValue;

      useEffect(() => {
        mounts += 1;
        client.capture('early_consumer_event', { stage: 'before-load' });
        return () => {
          unmounts += 1;
        };
      }, [client]);

      return createElement('div', null, value);
    }

    const entry = renderProvider('/pricing', undefined, '/pricing', createElement(StatefulChild));
    expect(entry.container.textContent).toBe('initial');
    expect(mockPostHog.capture).not.toHaveBeenCalled();

    act(() => {
      updateChild?.('changed');
    });
    expect(entry.container.textContent).toBe('changed');

    await flushAsyncWork();

    expect(entry.container.textContent).toBe('changed');
    expect(mounts).toBe(1);
    expect(unmounts).toBe(0);
    expect(mockPostHog.capture).toHaveBeenCalledWith('early_consumer_event', {
      stage: 'before-load',
    });
  });

  it('initializes once under StrictMode while preserving mounted children', async () => {
    let updateChild: ((value: string) => void) | undefined;

    function StatefulChild() {
      const [value, setValue] = useState('initial');
      updateChild = setValue;
      return createElement('div', null, value);
    }

    const entry = renderProvider(
      '/pricing',
      undefined,
      '/pricing',
      createElement(StatefulChild),
      true
    );
    act(() => {
      updateChild?.('changed');
    });
    await flushAsyncWork();

    expect(mockPostHog.init).toHaveBeenCalledTimes(1);
    expect(mockPostHog.capture).toHaveBeenCalledWith('$pageview', expect.any(Object));
    expect(entry.container.textContent).toBe('changed');
  });

  it('initializes synchronously when a route eagerly provides the SDK', () => {
    (
      globalThis as typeof globalThis & { __KILO_EAGER_POSTHOG__?: typeof posthog }
    ).__KILO_EAGER_POSTHOG__ = mockPostHog as unknown as typeof posthog;

    renderProvider('/vscode-marketplace');

    expect(mockPostHog.init).toHaveBeenCalledTimes(1);
    expect((globalThis.window as typeof window & { posthog?: unknown }).posthog).toBe(mockPostHog);
  });

  it('does not statically import the PostHog SDK into the shared initial client graph', () => {
    const providerPath = resolve(__dirname, 'PostHogProvider.tsx');
    const layoutPath = resolve(__dirname, '../app/layout.tsx');
    const providerSource = readFileSync(providerPath, 'utf8');
    const pendingFiles = [layoutPath, providerPath];
    const visited = new Set<string>();
    const violations: Array<{ file: string; specifier: string }> = [];

    while (pendingFiles.length > 0) {
      const file = pendingFiles.pop()!;
      if (visited.has(file)) continue;
      visited.add(file);

      for (const { specifier, typeOnly } of getStaticImports(readFileSync(file, 'utf8'))) {
        if (typeOnly) continue;
        if (specifier === 'posthog-js' || specifier.startsWith('posthog-js/')) {
          if (specifier !== 'posthog-js/react') {
            violations.push({ file: file.slice(webRoot.length + 1), specifier });
            continue;
          }
        }
        const localDependency = resolveLocalModule(specifier, file);
        if (localDependency) pendingFiles.push(localDependency);
      }
    }

    expect(violations).toEqual([]);
    expect(visited.has(layoutPath)).toBe(true);
    expect(visited.has(posthogReactShimPath)).toBe(true);
    expect(providerSource).toMatch(/\bimport\s*\(\s*['"]posthog-js['"]\s*\)/);

    const tsconfigSource = readFileSync(join(__dirname, '../../tsconfig.json'), 'utf8');
    expect(tsconfigSource).toMatch(
      /"posthog-js\/react":\s*\[\s*"\.\/src\/lib\/posthog-react\.tsx"\s*\]/
    );
  });
});
