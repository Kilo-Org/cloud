import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type SidebarPromoBannerComponent from './SidebarPromoBanner';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type MockElementProps = Record<string, unknown> & { children?: React.ReactNode };

const mockCapture = jest.fn();

jest.mock('posthog-js/react', () => ({
  usePostHog: () => ({ capture: mockCapture }),
}));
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
      MouseEvent: typeof MouseEvent;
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
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const values = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('SidebarPromoBanner test root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

let SidebarPromoBanner: typeof SidebarPromoBannerComponent;

beforeAll(async () => {
  const dom = installDom();
  try {
    ({ default: SidebarPromoBanner } = await import('./SidebarPromoBanner'));
  } finally {
    dom.cleanup();
  }
});

describe('SidebarPromoBanner', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let container: HTMLElement;

  beforeEach(() => {
    mockCapture.mockReset();
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  async function renderBanner() {
    const dom = installDom();
    container = dom.container;
    cleanup = dom.cleanup;
    root = createRoot(container);
    await act(async () => {
      root?.render(createElement(SidebarPromoBanner));
    });
  }

  it('renders a secondary promo CTA with a 44px mobile target and tracks clicks', async () => {
    await renderBanner();

    const link = container.querySelector<HTMLAnchorElement>('a');
    expect(link).not.toBeNull();
    expect(link?.getAttribute('href')).toBe('/subscriptions');
    expect(link?.textContent).toContain('Get Kilo Pass');
    expect(link?.className).toContain('bg-secondary');
    expect(link?.className).toContain('border-border');
    expect(link?.className).toContain('text-secondary-foreground');
    expect(link?.className).not.toContain('bg-primary');
    expect(link?.className).toContain('min-h-11');
    expect(link?.className).toContain('sm:min-h-8');
    expect(link?.className).toContain('focus-visible:ring');

    link?.addEventListener('click', event => event.preventDefault());
    await act(async () => {
      link?.click();
    });

    expect(mockCapture).toHaveBeenCalledWith('kilo_pass_banner_clicked');
  });
});
