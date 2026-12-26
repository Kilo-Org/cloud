import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AuthMarketingAside as AuthMarketingAsideComponent } from './AuthMarketingAside';
import { installLinkedom } from '@/tests/setup/installLinkedom';

Object.assign(globalThis, { React });

const mockDynamicOptions: Array<{ ssr?: boolean }> = [];

type DitheringProps = { speed?: number };

jest.mock('next/dynamic', () => ({
  __esModule: true,
  default: (_loader: unknown, options: { ssr?: boolean }) => {
    mockDynamicOptions.push(options);
    return function MockDithering({ speed }: DitheringProps) {
      return createElement('div', {
        'data-testid': 'dithering',
        'data-speed': String(speed),
      });
    };
  },
}));

jest.mock('motion/react', () => {
  throw new Error('AuthMarketingAside must not statically import motion/react');
});

jest.mock('@/components/LogosSection', () => ({
  __esModule: true,
  default: () => createElement('div', { 'data-testid': 'logos' }),
}));

function mediaQueryList(
  query: string,
  getMatches: () => boolean,
  onAdd: (listener: () => void) => void,
  onRemove: (listener: () => void) => void
): MediaQueryList {
  return {
    get matches() {
      return getMatches();
    },
    media: query,
    onchange: null,
    addEventListener: (_type: string, listener: () => void) => onAdd(listener),
    removeEventListener: (_type: string, listener: () => void) => onRemove(listener),
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  } as unknown as MediaQueryList;
}

let AuthMarketingAside: typeof AuthMarketingAsideComponent;
let root: Root | undefined;
let container!: HTMLElement;
let restore: (() => void) | undefined;
let mediaListeners: Array<() => void>;
let reducedMotionListeners: Array<() => void>;
let desktopMatches: boolean;
let reducedMotionMatches: boolean;
let documentHidden: boolean;

function installDom() {
  const {
    window,
    document,
    container: element,
    cleanup,
  } = installLinkedom({
    html: '<html><body><div id="root"></div></body></html>',
  });

  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => documentHidden,
  });

  window.matchMedia = jest.fn((query: string) =>
    mediaQueryList(
      query,
      () => {
        if (query === '(min-width: 1280px)') return desktopMatches;
        if (query === '(prefers-reduced-motion: reduce)') return reducedMotionMatches;
        return false;
      },
      listener => {
        if (query === '(min-width: 1280px)') mediaListeners.push(listener);
        if (query === '(prefers-reduced-motion: reduce)') reducedMotionListeners.push(listener);
      },
      listener => {
        if (query === '(min-width: 1280px)') {
          mediaListeners = mediaListeners.filter(entry => entry !== listener);
        }
        if (query === '(prefers-reduced-motion: reduce)') {
          reducedMotionListeners = reducedMotionListeners.filter(entry => entry !== listener);
        }
      }
    )
  ) as unknown as typeof window.matchMedia;

  container = element;
  restore = cleanup;
}

beforeEach(() => {
  mediaListeners = [];
  reducedMotionListeners = [];
  desktopMatches = false;
  reducedMotionMatches = false;
  documentHidden = false;
  root = undefined;
  installDom();
  root = createRoot(container);
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = undefined;
  }
  restore?.();
  restore = undefined;
});

function render() {
  act(() => {
    root?.render(createElement(AuthMarketingAside));
  });
}

function dithering() {
  return container.querySelector('[data-testid="dithering"]');
}

function setViewport(isDesktop: boolean) {
  desktopMatches = isDesktop;
  act(() => {
    mediaListeners.slice().forEach(listener => listener());
  });
}

function setReducedMotion(reduced: boolean) {
  reducedMotionMatches = reduced;
  act(() => {
    reducedMotionListeners.slice().forEach(listener => listener());
  });
}

function setDocumentHidden(hidden: boolean) {
  documentHidden = hidden;
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

async function loadComponent() {
  ({ AuthMarketingAside } = await import('./AuthMarketingAside'));
}

describe('AuthMarketingAside', () => {
  test('loads the shader lazily and omits it on narrow viewports while preserving the fallback background', async () => {
    await loadComponent();
    render();

    expect(mockDynamicOptions).toEqual([{ ssr: false }]);
    expect(dithering()).toBeNull();
    const background = container.querySelector('aside > div[aria-hidden]');
    expect(background?.getAttribute('style')).toContain('#0a0a0a');
    expect(mediaListeners).toHaveLength(1);
    expect(reducedMotionListeners).toHaveLength(1);
  });

  test('mounts and unmounts the shader as the desktop viewport changes and cleans up its listener', async () => {
    await loadComponent();
    render();
    expect(dithering()).toBeNull();

    setViewport(true);
    expect(dithering()).not.toBeNull();

    setViewport(false);
    expect(dithering()).toBeNull();

    await act(async () => {
      root?.unmount();
    });
    root = undefined;
    expect(mediaListeners).toHaveLength(0);
    expect(reducedMotionListeners).toHaveLength(0);
  });

  test('waits for visibility before mounting and pauses animation while the document is hidden', async () => {
    desktopMatches = true;
    documentHidden = true;
    await loadComponent();
    render();

    expect(dithering()).toBeNull();

    setDocumentHidden(false);
    expect(dithering()?.getAttribute('data-speed')).toBe('0.12');

    setDocumentHidden(true);
    expect(dithering()?.getAttribute('data-speed')).toBe('0');
    expect(dithering()).not.toBeNull();
  });

  test('pauses animation when reduced motion is preferred and updates when the preference changes', async () => {
    desktopMatches = true;
    reducedMotionMatches = true;
    await loadComponent();
    render();

    expect(dithering()?.getAttribute('data-speed')).toBe('0');

    setReducedMotion(false);
    expect(dithering()?.getAttribute('data-speed')).toBe('0.12');

    setReducedMotion(true);
    expect(dithering()?.getAttribute('data-speed')).toBe('0');
  });
});
