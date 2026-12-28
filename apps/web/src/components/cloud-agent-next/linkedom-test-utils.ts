import { act } from 'react';
import type * as React from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import { createRequire } from 'node:module';

type ParseHTMLOptions = {
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
  location: URL;
};

type LinkedomWindow = typeof globalThis & {
  HTMLElement: typeof HTMLElement;
  HTMLInputElement: typeof HTMLInputElement;
  HTMLButtonElement: typeof HTMLButtonElement;
  Element: typeof Element;
  Node: typeof Node;
  Text: typeof Text;
  Comment: typeof Comment;
  DocumentFragment: typeof DocumentFragment;
  Document: typeof Document;
  SVGElement: typeof SVGElement;
  Event: typeof Event;
  CustomEvent: typeof CustomEvent;
  navigator: Navigator;
};

type LinkedomModule = {
  parseHTML: (
    html: string,
    options?: ParseHTMLOptions
  ) => {
    window: LinkedomWindow;
    document: Document;
  };
};

const requireFromHere = createRequire(__filename);

function loadLinkedom(): LinkedomModule {
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  return requireFromNext('linkedom') as LinkedomModule;
}

export type InstalledLinkedomDom = {
  cleanup: () => void;
  container: HTMLElement;
  window: LinkedomWindow;
  document: Document;
};

export function installLinkedomDom(options?: ParseHTMLOptions): InstalledLinkedomDom {
  const { parseHTML } = loadLinkedom();
  const html = '<!doctype html><html><body><div id="root"></div></body></html>';
  const { window, document } = options === undefined ? parseHTML(html) : parseHTML(html, options);

  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLButtonElement: globalThis.HTMLButtonElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    Text: globalThis.Text,
    Comment: globalThis.Comment,
    DocumentFragment: globalThis.DocumentFragment,
    Document: globalThis.Document,
    SVGElement: globalThis.SVGElement,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    navigator: globalThis.navigator,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    getComputedStyle: globalThis.getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT,
  };

  Object.assign(globalThis, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLButtonElement: window.HTMLButtonElement,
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
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    getComputedStyle: (() => ({ animationName: 'none' })) as unknown as typeof getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');

  return {
    container: container as unknown as HTMLElement,
    window,
    document,
    cleanup: () => {
      Object.assign(globalThis, previous);
    },
  };
}

export function mount(
  element: React.ReactElement,
  options?: {
    parseHTML?: ParseHTMLOptions;
    configure?: (dom: InstalledLinkedomDom) => void;
  }
): {
  container: HTMLElement;
  rerender: (element: React.ReactElement) => void;
  cleanup: () => void;
} {
  const dom = installLinkedomDom(options?.parseHTML);
  if (!options?.parseHTML && !dom.window.location) {
    Object.defineProperty(dom.window, 'location', {
      configurable: true,
      value: new URL('https://example.test/'),
    });
  }
  options?.configure?.(dom);
  const { createRoot } = requireFromHere('react-dom/client') as {
    createRoot: typeof createReactRoot;
  };
  let root!: Root;
  act(() => {
    root = createRoot(dom.container);
    root.render(element);
  });

  return {
    container: dom.container,
    rerender: element => act(() => root.render(element)),
    cleanup: () => {
      act(() => {
        root.unmount();
      });
      dom.cleanup();
    },
  };
}

export function findButton(container: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(button =>
    button.textContent?.includes(text)
  ) as HTMLButtonElement | undefined;
}

export function click(element: Element | null | undefined): void {
  if (!element) throw new Error('element not found');
  act(() => {
    (element as HTMLElement).click();
  });
}

export function clickButton(container: ParentNode, text: string): void {
  const button = findButton(container, text);
  if (!button) throw new Error(`button not found: ${text}`);
  click(button);
}
