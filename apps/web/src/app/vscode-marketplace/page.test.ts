import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { parseHTML } from 'linkedom';
import React, { act, createElement, useEffect, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type VSCodeMarketplaceRedirectPageComponent from './page';

Object.assign(globalThis, { React });

const REDIRECT_URL = 'https://marketplace.visualstudio.com/items?itemName=kilocode.kilo-code';

type PostHogMock = {
  capture: (event: string, properties?: unknown, options?: unknown) => void;
};

const mockCapture = jest.fn<PostHogMock['capture']>();
let mockPosthog: PostHogMock | null | undefined = { capture: mockCapture };

jest.mock('posthog-js/react', () => ({
  usePostHog: () => mockPosthog,
}));

jest.mock('posthog-js', () => ({
  __esModule: true,
  default: { init: jest.fn(), capture: jest.fn() },
}));

let VSCodeMarketplaceRedirectPage: typeof VSCodeMarketplaceRedirectPageComponent;

beforeAll(async () => {
  ({ default: VSCodeMarketplaceRedirectPage } = await import('./page'));
});

function ParentEffect({ init, children }: { init: () => void; children: React.ReactNode }) {
  useEffect(() => {
    init();
  }, [init]);
  return createElement(React.Fragment, null, children);
}

type Mounted = {
  container: HTMLElement;
  replace: jest.Mock;
  root: Root;
  unmount: () => void;
};

function mount(
  options: { strictMode?: boolean; parentInit?: () => void; onRedirect?: () => void } = {}
): Mounted {
  const { window, document } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const replace = jest.fn(() => options.onRedirect?.());
  Object.defineProperty(window, 'location', {
    value: { replace, href: 'https://example.test/vscode-marketplace' },
    configurable: true,
    writable: true,
  });

  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const values = {
    window,
    self: window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);

  const container = document.getElementById('root') as HTMLElement;
  const root = createRoot(container);
  let child: React.ReactNode = createElement(VSCodeMarketplaceRedirectPage);
  if (options.parentInit) {
    child = createElement(ParentEffect, { init: options.parentInit, children: child });
  }
  if (options.strictMode) {
    child = createElement(StrictMode, null, child);
  }

  act(() => {
    root.render(child);
  });

  let unmounted = false;
  return {
    container,
    replace,
    root,
    unmount: () => {
      if (unmounted) return;
      unmounted = true;
      act(() => root.unmount());
      previous.forEach((value, name) => {
        globals[name] = value;
      });
    },
  };
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  mockCapture.mockReset();
  mockPosthog = { capture: mockCapture };
});

afterEach(() => {
  jest.useRealTimers();
});

describe('VSCodeMarketplaceRedirectPage', () => {
  it('eagerly registers the SDK for immediate cold-load redirect capture', () => {
    expect(
      (globalThis as typeof globalThis & { __KILO_EAGER_POSTHOG__?: unknown })
        .__KILO_EAGER_POSTHOG__
    ).toBeDefined();
  });

  it('captures with sendBeacon and redirects immediately without timers', async () => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
    const mounted = mount();
    try {
      await flushMicrotasks();

      expect(mounted.container.textContent).toContain('Redirecting...');
      expect(jest.getTimerCount()).toBe(0);
      expect(mockCapture).toHaveBeenCalledTimes(1);
      expect(mockCapture).toHaveBeenCalledWith(
        'vscode_marketplace_redirect',
        { source: 'vscode-marketplace-page' },
        { transport: 'sendBeacon', send_instantly: true }
      );
      expect(mounted.replace).toHaveBeenCalledTimes(1);
      expect(mounted.replace).toHaveBeenCalledWith(REDIRECT_URL);
    } finally {
      mounted.unmount();
    }
  });

  it('captures after the parent provider initialization effect completes', async () => {
    const order: string[] = [];
    mockPosthog = {
      capture: () => {
        order.push('capture');
      },
    };
    const mounted = mount({
      parentInit: () => order.push('init'),
      onRedirect: () => order.push('redirect'),
    });
    try {
      await flushMicrotasks();

      expect(order).toEqual(['init', 'capture', 'redirect']);
    } finally {
      mounted.unmount();
    }
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
  ])('redirects when PostHog is %s', async (_label, posthog) => {
    mockPosthog = posthog;
    const mounted = mount();
    try {
      await flushMicrotasks();

      expect(mounted.replace).toHaveBeenCalledTimes(1);
      expect(mounted.replace).toHaveBeenCalledWith(REDIRECT_URL);
    } finally {
      mounted.unmount();
    }
  });

  it('captures and redirects once under StrictMode', async () => {
    const mounted = mount({ strictMode: true });
    try {
      await flushMicrotasks();

      expect(mockCapture).toHaveBeenCalledTimes(1);
      expect(mounted.replace).toHaveBeenCalledTimes(1);
    } finally {
      mounted.unmount();
    }
  });

  it('cancels pending work when unmounted before the microtask runs', async () => {
    const mounted = mount();
    mounted.unmount();
    await flushMicrotasks();

    expect(mockCapture).not.toHaveBeenCalled();
    expect(mounted.replace).not.toHaveBeenCalled();
  });
});
