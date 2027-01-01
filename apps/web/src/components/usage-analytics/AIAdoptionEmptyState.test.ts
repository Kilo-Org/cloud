import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { AIAdoptionEmptyState as AIAdoptionEmptyStateComponent } from './AIAdoptionEmptyState';

Object.assign(globalThis, { React });

jest.mock('@/components/ui/sheet', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const SheetContext = ReactActual.createContext<{
    open: boolean;
    onOpenChange: (open: boolean) => void;
  }>({ open: false, onOpenChange: () => {} });

  const Sheet = ({
    open,
    onOpenChange,
    children,
  }: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    children?: React.ReactNode;
  }) =>
    ReactActual.createElement(SheetContext.Provider, { value: { open, onOpenChange } }, children);

  const SheetContent = ({
    children,
    onCloseAutoFocus,
  }: {
    children?: React.ReactNode;
    onCloseAutoFocus?: (event: { defaultPrevented: boolean; preventDefault: () => void }) => void;
  }) => {
    const context = ReactActual.useContext(SheetContext);
    const contentRef = ReactActual.useRef<HTMLDivElement>(null);
    const callbackRef = ReactActual.useRef(onCloseAutoFocus);
    callbackRef.current = onCloseAutoFocus;
    const wasOpenRef = ReactActual.useRef(false);
    ReactActual.useEffect(() => {
      const wasOpen = wasOpenRef.current;
      wasOpenRef.current = context.open;
      if (!wasOpen && context.open) {
        contentRef.current?.focus();
      } else if (wasOpen && !context.open) {
        const event = {
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
        };
        callbackRef.current?.(event);
      }
    });
    if (!context.open) return null;
    return ReactActual.createElement(
      'div',
      { role: 'dialog', tabIndex: -1, ref: contentRef },
      children,
      ReactActual.createElement(
        'button',
        { type: 'button', onClick: () => context.onOpenChange(false) },
        'Close sheet'
      )
    );
  };

  const block =
    (tag: string) =>
    ({ children }: { children?: React.ReactNode }) =>
      ReactActual.createElement(tag, null, children);

  return {
    Sheet,
    SheetContent,
    SheetHeader: block('div'),
    SheetTitle: block('h2'),
    SheetDescription: block('p'),
  };
});

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const linkedom = createRequire(__filename)('linkedom') as LinkedomModule;
  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const focused: Element[] = [];
  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get: () => focused.at(-1) ?? document.body,
  });
  Object.defineProperty(window.HTMLElement.prototype, 'focus', {
    configurable: true,
    value(this: Element) {
      focused.push(this);
    },
  });
  const globals = globalThis as Record<string, unknown>;
  const names = [
    'window',
    'document',
    'HTMLElement',
    'HTMLInputElement',
    'Element',
    'Node',
    'Text',
    'Comment',
    'DocumentFragment',
    'Document',
    'SVGElement',
    'Event',
    'CustomEvent',
    'navigator',
    'IS_REACT_ACT_ENVIRONMENT',
  ];
  const previous = new Map(names.map(name => [name, globals[name]]));
  Object.assign(globals, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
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
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Test root missing');
  return {
    container: container as unknown as HTMLElement,
    cleanup: () => {
      for (const name of names) {
        const value = previous.get(name);
        if (value === undefined) Reflect.deleteProperty(globals, name);
        else globals[name] = value;
      }
    },
  };
}

let AIAdoptionEmptyState!: typeof AIAdoptionEmptyStateComponent;
let mounted: { root: Root; cleanup: () => void } | undefined;

beforeAll(async () => {
  ({ AIAdoptionEmptyState } = await import('./AIAdoptionEmptyState'));
});

beforeEach(() => {
  jest.clearAllMocks();
});

afterEach(() => {
  if (mounted) {
    act(() => mounted!.root.unmount());
    mounted!.cleanup();
    mounted = undefined;
  }
});

describe('AIAdoptionEmptyState focus return', () => {
  it('restores focus to the Learn More button when the sheet closes', () => {
    const dom = installDom();
    const root = createRoot(dom.container);
    mounted = { root, cleanup: dom.cleanup };
    act(() => root.render(React.createElement(AIAdoptionEmptyState)));

    const opener = Array.from(dom.container.querySelectorAll('button')).find(
      candidate => candidate.textContent?.trim() === 'Learn More About AI Adoption'
    );
    if (!opener) throw new Error('Learn More button missing');
    act(() => opener.focus());
    act(() => opener.click());

    expect(dom.container.querySelector('[role="dialog"]')).not.toBeNull();

    const close = Array.from(dom.container.querySelectorAll('[role="dialog"] button')).find(
      candidate => candidate.textContent === 'Close sheet'
    );
    if (!close) throw new Error('Close sheet button missing');
    act(() => (close as HTMLElement).click());

    expect(dom.container.querySelector('[role="dialog"]')).toBeNull();
    expect(dom.container.ownerDocument.activeElement).toBe(opener);
  });

  it('restores focus again after reopening and closing the sheet', () => {
    const dom = installDom();
    const root = createRoot(dom.container);
    mounted = { root, cleanup: dom.cleanup };
    act(() => root.render(React.createElement(AIAdoptionEmptyState)));

    const opener = Array.from(dom.container.querySelectorAll('button')).find(
      candidate => candidate.textContent?.trim() === 'Learn More About AI Adoption'
    );
    if (!opener) throw new Error('Learn More button missing');

    for (let cycle = 0; cycle < 2; cycle += 1) {
      act(() => opener.focus());
      act(() => opener.click());
      const close = Array.from(dom.container.querySelectorAll('[role="dialog"] button')).find(
        candidate => candidate.textContent === 'Close sheet'
      );
      if (!close) throw new Error('Close sheet button missing');
      act(() => (close as HTMLElement).click());
      expect(dom.container.ownerDocument.activeElement).toBe(opener);
    }
  });
});
