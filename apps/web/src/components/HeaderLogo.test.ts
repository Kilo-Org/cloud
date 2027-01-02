/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist `jest.mock` above imports, so the mocked modules and the component are required after the mocks register. */
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as HeaderLogoModule from './HeaderLogo';

Object.assign(globalThis, { React });

type MockProps = Record<string, unknown> & { children?: React.ReactNode };

jest.mock('next/navigation', () => ({
  usePathname: () => '/',
}));

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href, ...props }: MockProps) =>
    createElement(
      'a',
      { href, ...props } as React.AnchorHTMLAttributes<HTMLAnchorElement>,
      children
    ),
}));

jest.mock('motion/react', () => {
  const div = (props: MockProps) => {
    const { children, onHoverStart, onHoverEnd, ...rest } = props;
    for (const key of ['initial', 'animate', 'exit', 'transition', 'whileHover', 'whileTap']) {
      delete rest[key];
    }
    const motionState: Record<string, string> = {};
    for (const key of ['initial', 'animate', 'exit'] as const) {
      if (props[key] !== undefined) motionState[`data-${key}`] = JSON.stringify(props[key]);
    }
    return createElement(
      'div',
      {
        ...rest,
        ...motionState,
        onMouseEnter:
          typeof onHoverStart === 'function' ? () => (onHoverStart as () => void)() : undefined,
        onMouseLeave:
          typeof onHoverEnd === 'function' ? () => (onHoverEnd as () => void)() : undefined,
      },
      children
    );
  };

  return {
    AnimatePresence: ({ children }: MockProps) => createElement(React.Fragment, null, children),
    motion: { div },
    useReducedMotion: () => false,
  };
});

jest.mock('@/components/AnimatedKiloLogo', () => {
  let activeInstances = 0;
  let totalMounts = 0;
  const AnimatedKiloLogo = () => {
    React.useEffect(() => {
      activeInstances += 1;
      totalMounts += 1;
      return () => {
        activeInstances -= 1;
      };
    }, []);
    return createElement('span', { 'data-testid': 'animated-kilo-logo' });
  };
  return {
    __esModule: true,
    default: AnimatedKiloLogo,
    __getWorkCounts: () => ({ activeInstances, totalMounts }),
    __resetWorkCounts: () => {
      activeInstances = 0;
      totalMounts = 0;
    },
  };
});

jest.mock('@/components/KiloLogo', () => ({
  __esModule: true,
  default: () => createElement('span', { 'data-testid': 'static-kilo-logo' }),
}));

const HeaderLogo = require('./HeaderLogo').default as typeof HeaderLogoModule.default;
const getAnimatedLogoWorkCounts = () =>
  (
    require('@/components/AnimatedKiloLogo') as {
      __getWorkCounts: () => { activeInstances: number; totalMounts: number };
    }
  ).__getWorkCounts();
const resetAnimatedLogoWorkCounts = () =>
  (
    require('@/components/AnimatedKiloLogo') as {
      __resetWorkCounts: () => void;
    }
  ).__resetWorkCounts();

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

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { location: new URL('https://example.test/') }
  );
  const requestAnimationFrameMock = (callback: FrameRequestCallback) =>
    setTimeout(() => callback(0), 0) as unknown as number;
  const cancelAnimationFrameMock = (handle: number) => clearTimeout(handle);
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
  if (!container) throw new Error('HeaderLogo test root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

describe('HeaderLogo', () => {
  it.each([{ href: undefined }, { href: '/' }])(
    'does not mount the animated logo before hover (href: $href)',
    ({ href }) => {
      const markup = renderToStaticMarkup(createElement(HeaderLogo, { href }));

      expect(markup).toContain('static-kilo-logo');
      expect(markup).not.toContain('animated-kilo-logo');
    }
  );

  describe('hover behavior', () => {
    let root: Root | undefined;
    let cleanup: (() => void) | undefined;
    let container: HTMLElement;

    afterEach(() => {
      if (root) act(() => root?.unmount());
      root = undefined;
      cleanup?.();
      cleanup = undefined;
    });

    it('mounts the animated logo while hovered, unmounts it after hover ends, and remounts it on re-hover', async () => {
      const dom = installDom();
      container = dom.container;
      cleanup = dom.cleanup;
      root = createRoot(container);
      resetAnimatedLogoWorkCounts();

      await act(async () => {
        root?.render(createElement(HeaderLogo, { href: '/' }));
      });

      expect(container.querySelector('[data-testid="animated-kilo-logo"]')).toBeNull();
      expect(getAnimatedLogoWorkCounts()).toEqual({ activeInstances: 0, totalMounts: 0 });

      const hoverTarget = container.firstElementChild;
      if (!hoverTarget) throw new Error('Header logo container missing');

      await act(async () => {
        hoverTarget.dispatchEvent(new Event('mouseover', { bubbles: true }));
      });

      const animatedLogo = container.querySelector('[data-testid="animated-kilo-logo"]');
      expect(animatedLogo).not.toBeNull();
      const animatedLayer = animatedLogo?.parentElement;
      const initial = JSON.parse(animatedLayer?.getAttribute('data-initial') ?? '{}');
      const animate = JSON.parse(animatedLayer?.getAttribute('data-animate') ?? '{}');
      const exit = JSON.parse(animatedLayer?.getAttribute('data-exit') ?? '{}');
      expect(initial).toEqual({ opacity: 0 });
      expect(animate).toMatchObject({ opacity: 1 });
      expect(exit).toEqual({ opacity: 0 });
      expect(getAnimatedLogoWorkCounts()).toEqual({ activeInstances: 1, totalMounts: 1 });

      await act(async () => {
        hoverTarget.dispatchEvent(new Event('mouseout', { bubbles: true }));
      });

      expect(container.querySelector('[data-testid="animated-kilo-logo"]')).toBeNull();
      expect(getAnimatedLogoWorkCounts()).toEqual({ activeInstances: 0, totalMounts: 1 });

      await act(async () => {
        hoverTarget.dispatchEvent(new Event('mouseover', { bubbles: true }));
      });

      const remountedLogo = container.querySelector('[data-testid="animated-kilo-logo"]');
      expect(remountedLogo).not.toBeNull();
      const remountedAnimate = JSON.parse(
        remountedLogo?.parentElement?.getAttribute('data-animate') ?? '{}'
      );
      expect(remountedAnimate).toMatchObject({ opacity: 1 });
    });

    it('does not keep an animated logo instance alive across repeated hover cycles', async () => {
      const dom = installDom();
      container = dom.container;
      cleanup = dom.cleanup;
      root = createRoot(container);
      resetAnimatedLogoWorkCounts();

      await act(async () => {
        root?.render(createElement(HeaderLogo, { href: '/' }));
      });

      const hoverTarget = container.firstElementChild;
      if (!hoverTarget) throw new Error('Header logo container missing');

      const cycles = 5;
      for (let cycle = 0; cycle < cycles; cycle += 1) {
        await act(async () => {
          hoverTarget.dispatchEvent(new Event('mouseover', { bubbles: true }));
        });
        expect(getAnimatedLogoWorkCounts()).toEqual({ activeInstances: 1, totalMounts: cycle + 1 });

        await act(async () => {
          hoverTarget.dispatchEvent(new Event('mouseout', { bubbles: true }));
        });
        expect(container.querySelector('[data-testid="animated-kilo-logo"]')).toBeNull();
        expect(getAnimatedLogoWorkCounts()).toEqual({ activeInstances: 0, totalMounts: cycle + 1 });
      }
    });
  });
});
