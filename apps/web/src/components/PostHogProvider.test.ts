import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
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

jest.mock('next/navigation', () => ({
  usePathname: () => mockPathname,
  useSearchParams: () => new URLSearchParams(mockSearchParams),
}));

jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => ({ status: 'unauthenticated', email: null, name: null }),
}));

const mockPostHog = posthog as unknown as {
  init: jest.Mock;
  capture: jest.Mock;
  identify: jest.Mock;
  opt_out_capturing: jest.Mock;
  set_config: jest.Mock;
  setPersonProperties: jest.Mock;
  stopSessionRecording: jest.Mock;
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
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

function mountProvider(
  pathname: string,
  cookie?: string,
  locationPathname = pathname,
  child: React.ReactNode = createElement('div', null, 'child')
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
    entry.root.render(createElement(PostHogProvider, null, child));
  });
  return entry;
}

function PostHogConsumer() {
  const client = usePostHog();
  return createElement(
    'div',
    null,
    (client as unknown) === mockPostHog ? 'has-client' : 'unexpected-client'
  );
}

function initOptions(): Record<string, any> {
  expect(mockPostHog.init).toHaveBeenCalled();
  return mockPostHog.init.mock.calls[0]![1] as Record<string, any>;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPathname = '/pricing';
  mockSearchParams = '';
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test_key';
  setNodeEnv('production');
});

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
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
  ])('does not initialize PostHog on restricted route %s', pathname => {
    const entry = mountProvider(pathname);

    expect(entry.container.textContent).toBe('child');
    expect(mockPostHog.init).not.toHaveBeenCalled();
    expect((globalThis.window as typeof window & { posthog?: unknown }).posthog).toBeUndefined();
    expect(mockPostHog.capture).not.toHaveBeenCalled();
  });

  it('keeps PostHog context on restricted routes while omitting identify and pageviews', () => {
    const entry = mountProvider(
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

  it('does not initialize when window.location.pathname is restricted', () => {
    mountProvider('/pricing', undefined, '/admin/users');

    expect(mockPostHog.init).not.toHaveBeenCalled();
    expect((globalThis.window as typeof window & { posthog?: unknown }).posthog).toBeUndefined();
  });

  it.each(['/admin%2Fusers', '/foo/../admin/users', '/%61dmin/users'])(
    'does not initialize PostHog on normalized restricted route %s',
    pathname => {
      const entry = mountProvider(pathname);

      expect(entry.container.textContent).toBe('child');
      expect(mockPostHog.init).not.toHaveBeenCalled();
      expect((globalThis.window as typeof window & { posthog?: unknown }).posthog).toBeUndefined();
    }
  );

  it('disables PostHog Web Experiments whenever PostHog initializes', () => {
    mountProvider('/pricing');

    expect(initOptions().disable_web_experiments).toBe(true);
    expect((globalThis.window as typeof window & { posthog?: unknown }).posthog).toBe(mockPostHog);
  });

  it('stops capture and recording when navigating to a restricted route then reuses initialization', () => {
    const entry = mountProvider('/pricing');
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

  it('initializes once when navigating from a restricted route to an allowed route', () => {
    const entry = mountProvider('/admin');

    expect(mockPostHog.init).not.toHaveBeenCalled();

    mockPathname = '/pricing';
    act(() => {
      entry.root.render(createElement(PostHogProvider, null, createElement('div', null, 'child')));
    });

    expect(mockPostHog.init).toHaveBeenCalledTimes(1);
    expect(initOptions().disable_web_experiments).toBe(true);
    expect(mockPostHog.capture).toHaveBeenCalledWith('$pageview', expect.any(Object));
  });

  it('never exports a third-party advertising cookie canary to PostHog', () => {
    const canary = 'CANARY_FBP_DO_NOT_EXPORT';
    mountProvider('/pricing', `_fbp=fb.1.1700000000000.${canary}`);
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

  it('masks replay text and disables recording on protected routes before pageview capture', () => {
    const entry = mountProvider('/pricing');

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

  it('starts with session recording disabled on Cloud Agent routes', () => {
    mountProvider('/cloud/sessions/session-1');

    const options = initOptions();
    expect(options.disable_session_recording).toBe(true);
    expect(options.session_recording).toEqual({ maskAllInputs: true, maskTextSelector: '*' });
  });

  it('redacts repository filter canaries from captured pageview URLs', () => {
    const repoCanary = 'canary-private-repo-marker-5d3f1b';
    mockSearchParams = new URLSearchParams({
      repoFullName: repoCanary,
      tab: 'findings',
    }).toString();
    mountProvider('/organizations/acme/security/audit-report');

    expect(JSON.stringify(mockPostHog.capture.mock.calls)).not.toContain(repoCanary);
    expect(mockPostHog.capture).toHaveBeenCalledWith('$pageview', {
      $current_url: expect.stringMatching(
        /\/organizations\/acme\/security\/audit-report\?tab=findings$/
      ),
    });
  });
});
