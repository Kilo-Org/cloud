import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, Profiler } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CardLinkFooter as CardLinkFooterComponent } from './card.client';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type MockElementProps = Record<string, unknown> & { children?: React.ReactNode };

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href, ...props }: MockElementProps) =>
    createElement('a', { href, ...props } as React.HTMLAttributes<HTMLElement>, children),
}));

type LinkedomModule = {
  parseHTML: (
    html: string,
    options?: { location?: URL }
  ) => {
    window: Record<string, unknown> & {
      Event: typeof Event;
      HTMLElement: typeof HTMLElement;
      Element: typeof Element;
      Node: typeof Node;
    };
    document: Document;
  };
};

let rafCallbacks: Map<number, FrameRequestCallback>;
let nextRafId: number;
let cancelAnimationFrameMock: jest.Mock<(handle: number) => void>;

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { location: new URL('https://example.test/') }
  );
  const requestAnimationFrameMock = (callback: FrameRequestCallback) => {
    const id = nextRafId++;
    rafCallbacks.set(id, callback);
    return id;
  };
  cancelAnimationFrameMock = jest.fn((handle: number) => {
    rafCallbacks.delete(handle);
  });
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const values = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    requestAnimationFrame: requestAnimationFrameMock,
    cancelAnimationFrame: cancelAnimationFrameMock,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('CardLinkFooter test root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

let CardLinkFooter: typeof CardLinkFooterComponent;

beforeAll(async () => {
  const dom = installDom();
  try {
    ({ CardLinkFooter } = await import('./card.client'));
  } finally {
    dom.cleanup();
  }
});

function createRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function flushAnimationFrame() {
  const callbacks = [...rafCallbacks.values()];
  rafCallbacks.clear();
  for (const callback of callbacks) callback(16);
}

describe('CardLinkFooter', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let container: HTMLElement;
  let rectReads: number;
  let rect: DOMRect;

  beforeEach(() => {
    rafCallbacks = new Map();
    nextRafId = 1;
    rectReads = 0;
    rect = createRect(100, 200, 200, 100);
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  async function renderCard() {
    const dom = installDom();
    container = dom.container;
    cleanup = dom.cleanup;
    root = createRoot(container);
    await act(async () => {
      root?.render(createElement(CardLinkFooter, { href: '/test', children: 'Footer' }));
    });
    const link = container.querySelector<HTMLAnchorElement>('a');
    if (!link) throw new Error('Card footer link missing');
    link.getBoundingClientRect = () => {
      rectReads++;
      return rect;
    };
    return link;
  }

  function getRipple() {
    const ripple = container.querySelector<HTMLDivElement>('.card-link-footer-ripple');
    if (!ripple) throw new Error('Ripple element missing');
    return ripple;
  }

  function dispatchMouse(
    target: EventTarget,
    type: 'mouseover' | 'mousemove' | 'mouseout',
    clientX: number,
    clientY: number,
    relatedTarget?: EventTarget
  ) {
    const event = new Event(type, { bubbles: true });
    Object.defineProperty(event, 'clientX', { value: clientX });
    Object.defineProperty(event, 'clientY', { value: clientY });
    if (relatedTarget) {
      Object.defineProperty(event, 'relatedTarget', { value: relatedTarget });
    }
    target.dispatchEvent(event);
  }

  it('caches the rect per hover and coalesces pointer moves into one animation frame', async () => {
    let renders = 0;
    const onMouseEnter = jest.fn();
    const onMouseMove = jest.fn();
    const onMouseLeave = jest.fn();
    const dom = installDom();
    container = dom.container;
    cleanup = dom.cleanup;
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(
          Profiler,
          { id: 'card', onRender: () => renders++ },
          createElement(CardLinkFooter, {
            href: '/test',
            onMouseEnter,
            onMouseMove,
            onMouseLeave,
            children: 'Footer',
          })
        )
      );
    });
    const link = container.querySelector<HTMLAnchorElement>('a');
    if (!link) throw new Error('Card footer link missing');
    link.getBoundingClientRect = () => {
      rectReads++;
      return rect;
    };
    const ripple = getRipple();

    await act(async () => {
      dispatchMouse(link, 'mouseover', 150, 225);
    });

    expect(onMouseEnter).toHaveBeenCalledTimes(1);
    expect(rectReads).toBe(1);
    expect(ripple.style.getPropertyValue('--ripple-x')).toBe('25%');
    expect(ripple.style.getPropertyValue('--ripple-y')).toBe('25%');
    expect(ripple.className).toContain('card-link-footer-ripple-active');
    expect(ripple.style.visibility).toBe('visible');
    expect(ripple.style.background).toContain('var(--ripple-x, 50%)');
    expect(ripple.style.background).toContain('var(--ripple-y, 50%)');

    const rendersBeforeMoves = renders;
    await act(async () => {
      dispatchMouse(link, 'mousemove', 120, 210);
      dispatchMouse(link, 'mousemove', 290, 290);
    });

    expect(onMouseMove).toHaveBeenCalledTimes(2);
    expect(rectReads).toBe(1);
    expect(renders).toBe(rendersBeforeMoves);
    expect(rafCallbacks.size).toBe(1);
    expect(ripple.style.getPropertyValue('--ripple-x')).toBe('25%');

    await act(async () => {
      flushAnimationFrame();
    });

    expect(ripple.style.getPropertyValue('--ripple-x')).toBe('95%');
    expect(ripple.style.getPropertyValue('--ripple-y')).toBe('90%');
    expect(rectReads).toBe(1);
    expect(renders).toBe(rendersBeforeMoves);

    await act(async () => {
      dispatchMouse(link, 'mousemove', 500, 500);
    });
    await act(async () => {
      flushAnimationFrame();
    });
    expect(ripple.style.getPropertyValue('--ripple-x')).toBe('100%');
    expect(ripple.style.getPropertyValue('--ripple-y')).toBe('100%');

    await act(async () => {
      dispatchMouse(link, 'mousemove', -50, -50);
    });
    await act(async () => {
      flushAnimationFrame();
    });
    expect(ripple.style.getPropertyValue('--ripple-x')).toBe('0%');
    expect(ripple.style.getPropertyValue('--ripple-y')).toBe('0%');

    await act(async () => {
      dispatchMouse(link, 'mouseout', 0, 0, document.body);
    });
    expect(onMouseLeave).toHaveBeenCalledTimes(1);
    expect(ripple.className).not.toContain('card-link-footer-ripple-active');
    expect(ripple.style.visibility).toBe('hidden');
  });

  it('leaves the default origin untouched for zero-sized rects', async () => {
    rect = createRect(0, 0, 0, 0);
    const link = await renderCard();
    const ripple = getRipple();

    await act(async () => {
      dispatchMouse(link, 'mouseover', 10, 10);
      dispatchMouse(link, 'mousemove', 20, 20);
    });

    expect(rectReads).toBe(1);
    expect(rafCallbacks.size).toBe(0);
    expect(ripple.style.getPropertyValue('--ripple-x') ?? '').toBe('');
    expect(ripple.style.getPropertyValue('--ripple-y') ?? '').toBe('');
    expect(ripple.className).toContain('card-link-footer-ripple-active');
  });

  it('cancels pending frames on leave and re-reads the rect on the next enter', async () => {
    const link = await renderCard();

    await act(async () => {
      dispatchMouse(link, 'mouseover', 150, 225);
    });
    await act(async () => {
      dispatchMouse(link, 'mousemove', 200, 250);
    });
    expect(rafCallbacks.size).toBe(1);

    await act(async () => {
      dispatchMouse(link, 'mouseout', 200, 250, document.body);
    });

    expect(cancelAnimationFrameMock).toHaveBeenCalledTimes(1);
    expect(rafCallbacks.size).toBe(0);

    rect = createRect(0, 0, 100, 100);
    await act(async () => {
      dispatchMouse(link, 'mouseover', 50, 50);
    });

    expect(rectReads).toBe(2);
    const ripple = getRipple();
    expect(ripple.style.getPropertyValue('--ripple-x')).toBe('50%');
    expect(ripple.style.getPropertyValue('--ripple-y')).toBe('50%');
  });

  it('re-reads the cached rect on scroll and resize while keeping per-move caching', async () => {
    const link = await renderCard();
    const ripple = getRipple();

    await act(async () => {
      dispatchMouse(link, 'mouseover', 150, 225);
    });
    expect(rectReads).toBe(1);
    expect(ripple.style.getPropertyValue('--ripple-x')).toBe('25%');
    expect(ripple.style.getPropertyValue('--ripple-y')).toBe('25%');

    rect = createRect(0, 0, 100, 100);
    await act(async () => {
      window.dispatchEvent(new Event('scroll'));
    });
    expect(rectReads).toBe(2);
    expect(ripple.style.getPropertyValue('--ripple-x')).toBe('100%');
    expect(ripple.style.getPropertyValue('--ripple-y')).toBe('100%');
    expect(rafCallbacks.size).toBe(0);

    rect = createRect(200, 200, 200, 100);
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(rectReads).toBe(3);
    expect(ripple.style.getPropertyValue('--ripple-x')).toBe('0%');
    expect(ripple.style.getPropertyValue('--ripple-y')).toBe('25%');

    await act(async () => {
      dispatchMouse(link, 'mousemove', 250, 225);
      flushAnimationFrame();
    });
    expect(rectReads).toBe(3);
    expect(ripple.style.getPropertyValue('--ripple-x')).toBe('25%');
    expect(ripple.style.getPropertyValue('--ripple-y')).toBe('25%');

    await act(async () => {
      dispatchMouse(link, 'mouseout', 250, 225, document.body);
      window.dispatchEvent(new Event('scroll'));
    });
    expect(rectReads).toBe(3);
  });

  it('forwards a callback ref cleanup function on unmount', async () => {
    let receivedNode: HTMLAnchorElement | null | undefined;
    const refCleanup = jest.fn<() => void>();
    const ref = (node: HTMLAnchorElement | null) => {
      receivedNode = node;
      return node ? refCleanup : undefined;
    };
    const dom = installDom();
    container = dom.container;
    cleanup = dom.cleanup;
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(CardLinkFooter, { href: '/test', ref, children: 'Footer' }));
    });
    const link = container.querySelector<HTMLAnchorElement>('a');
    expect(receivedNode).toBe(link);

    await act(async () => {
      root?.unmount();
    });
    root = undefined;

    expect(receivedNode).toBe(link);
    expect(refCleanup).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending frame on unmount', async () => {
    const link = await renderCard();

    await act(async () => {
      dispatchMouse(link, 'mouseover', 150, 225);
    });
    await act(async () => {
      dispatchMouse(link, 'mousemove', 200, 250);
    });
    expect(rafCallbacks.size).toBe(1);

    await act(async () => {
      root?.unmount();
    });
    root = undefined;

    expect(cancelAnimationFrameMock).toHaveBeenCalledTimes(1);
    expect(rafCallbacks.size).toBe(0);
  });
});
