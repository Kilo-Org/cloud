import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { ReactNode } from 'react';
import type * as MetricDetailDrawerModule from './MetricDetailDrawer';

// Classic JSX runtime resolution, mirroring the other component tests.
(globalThis as { React?: typeof React }).React = React;

const mockSheetState: { mounted: boolean; onOpenChange?: (open: boolean) => void } = {
  mounted: false,
};

jest.mock('next/link', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    __esModule: true,
    default: ({
      children,
      ...props
    }: {
      children?: ReactNode;
      href?: string;
      className?: string;
    }) => ReactActual.createElement('a', props, children),
  };
});

jest.mock('recharts', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const container = ({ children }: { children?: ReactNode }) =>
    ReactActual.createElement('div', null, children);
  return {
    ResponsiveContainer: container,
    BarChart: container,
    Bar: () => null,
    XAxis: () => null,
    YAxis: () => null,
    CartesianGrid: () => null,
    Tooltip: () => null,
  };
});

jest.mock('@/components/ui/sheet', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const SheetContext = ReactActual.createContext<{ open: boolean }>({ open: false });

  const Sheet = ({
    open,
    onOpenChange,
    children,
  }: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    children?: ReactNode;
  }) => {
    mockSheetState.onOpenChange = onOpenChange;
    ReactActual.useEffect(() => {
      mockSheetState.mounted = true;
      return () => {
        mockSheetState.mounted = false;
      };
    }, []);
    return ReactActual.createElement(
      SheetContext.Provider,
      { value: { open } },
      ReactActual.createElement('div', { 'data-sheet-root': 'true' }, children)
    );
  };

  const SheetContent = ({
    children,
    onOpenAutoFocus,
    onCloseAutoFocus,
  }: {
    children?: ReactNode;
    onOpenAutoFocus?: (event: { defaultPrevented: boolean; preventDefault: () => void }) => void;
    onCloseAutoFocus?: (event: { defaultPrevented: boolean; preventDefault: () => void }) => void;
  }) => {
    const { open } = ReactActual.useContext(SheetContext);
    const previousOpen = ReactActual.useRef(false);
    ReactActual.useEffect(() => {
      if (!previousOpen.current && open) {
        onOpenAutoFocus?.({
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
        });
      }
      if (previousOpen.current && !open) {
        const event = {
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
        };
        onCloseAutoFocus?.(event);
      }
      previousOpen.current = open;
    }, [open, onOpenAutoFocus, onCloseAutoFocus]);
    if (!open) return null;
    return ReactActual.createElement('div', { 'data-sheet-content': 'true' }, children);
  };

  const passthrough = ({ children }: { children?: ReactNode }) =>
    ReactActual.createElement(ReactActual.Fragment, null, children);

  return {
    Sheet,
    SheetContent,
    SheetHeader: passthrough,
    SheetTitle: passthrough,
    SheetDescription: passthrough,
  };
});

const { MetricDetailDrawer } =
  jest.requireActual<typeof MetricDetailDrawerModule>('./MetricDetailDrawer');

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

const CHART_DATA = [
  { date: 'Dec 1', timestamp: 1, Frequency: 40, Depth: 20, Coverage: 10, total: 70 },
];

let cleanupDom: (() => void) | undefined;
let root: Root | undefined;

function installDom(): { container: HTMLElement; document: Document } {
  const requireFromHere = createRequire(__filename);
  const linkedom = requireFromHere('linkedom') as LinkedomModule;
  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  let activeElement: Element | null = document.body;
  const setActiveElement = (element: Element) => {
    activeElement = element;
  };
  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get: () => activeElement,
  });
  Object.defineProperty(window.HTMLElement.prototype, 'focus', {
    configurable: true,
    value(this: Element) {
      setActiveElement(this);
    },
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
    MouseEvent: window.MouseEvent,
    navigator: window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  for (const [name, value] of Object.entries(installed)) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  const container = document.getElementById('root') as HTMLElement;
  cleanupDom = () => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  };
  return { container, document };
}

function renderDrawer(props: {
  open: boolean;
  metric: 'frequency' | 'depth' | 'coverage' | null;
  onOpenChange?: (open: boolean) => void;
  onCloseAutoFocus?: (event: { defaultPrevented: boolean; preventDefault: () => void }) => void;
}) {
  const { container, document } = installDom();
  root = createRoot(container);
  const rerender = (next: typeof props) => {
    act(() => {
      root!.render(
        createElement(MetricDetailDrawer, {
          ...next,
          onOpenChange: next.onOpenChange ?? (() => undefined),
          organizationId: 'org-1',
          chartData: CHART_DATA,
        })
      );
    });
  };
  rerender(props);
  return { container, document, rerender };
}

function focusable(document: Document, id: string): HTMLElement {
  const element = document.createElement('div');
  element.id = id;
  element.tabIndex = 0;
  document.body.appendChild(element);
  return element as HTMLElement;
}

beforeEach(() => {
  mockSheetState.mounted = false;
  mockSheetState.onOpenChange = undefined;
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = undefined;
  }
  cleanupDom?.();
  cleanupDom = undefined;
});

describe('MetricDetailDrawer focus restoration', () => {
  it('renders nothing on initial mount when closed with no metric', () => {
    const { container } = renderDrawer({ open: false, metric: null });
    expect(container.querySelector('[data-sheet-content]')).toBeNull();
    expect(mockSheetState.mounted).toBe(false);
  });

  it('keeps the sheet mounted across close and restores focus to the captured opener', () => {
    const { document, rerender } = renderDrawer({ open: false, metric: null });
    const card = focusable(document, 'trend-card');
    const insideSheet = focusable(document, 'inside-sheet');

    card.focus();
    expect(document.activeElement).toBe(card);

    rerender({ open: true, metric: 'frequency' });
    expect(document.querySelector('[data-sheet-content]')).not.toBeNull();
    expect(mockSheetState.mounted).toBe(true);

    insideSheet.focus();
    expect(document.activeElement).toBe(insideSheet);

    rerender({ open: false, metric: null });
    expect(mockSheetState.mounted).toBe(true);
    expect(document.activeElement).toBe(card);
  });

  it('delegates to onCloseAutoFocus when the caller restores focus', () => {
    const { document, rerender } = renderDrawer({ open: false, metric: null });
    const card = focusable(document, 'trend-card');
    const customTarget = focusable(document, 'custom-target');
    const insideSheet = focusable(document, 'inside-sheet');
    const onCloseAutoFocus = jest.fn(
      (event: { defaultPrevented: boolean; preventDefault: () => void }) => {
        event.preventDefault();
        customTarget.focus();
      }
    );

    card.focus();
    rerender({ open: true, metric: 'depth', onCloseAutoFocus });
    insideSheet.focus();

    rerender({ open: false, metric: null, onCloseAutoFocus });
    expect(onCloseAutoFocus).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(customTarget);
  });

  it('captures a fresh opener across consecutive open and close cycles', () => {
    const { document, rerender } = renderDrawer({ open: false, metric: null });
    const firstCard = focusable(document, 'first-trend-card');
    const secondCard = focusable(document, 'second-trend-card');
    const insideSheet = focusable(document, 'inside-sheet');

    firstCard.focus();
    rerender({ open: true, metric: 'frequency' });
    insideSheet.focus();
    rerender({ open: false, metric: null });
    expect(document.activeElement).toBe(firstCard);

    secondCard.focus();
    expect(document.activeElement).toBe(secondCard);
    rerender({ open: true, metric: 'coverage' });
    insideSheet.focus();
    rerender({ open: false, metric: null });
    expect(document.activeElement).toBe(secondCard);
  });

  it('falls back to the captured opener when a custom handler does not prevent default', () => {
    const { document, rerender } = renderDrawer({ open: false, metric: null });
    const card = focusable(document, 'trend-card');
    const insideSheet = focusable(document, 'inside-sheet');
    const onCloseAutoFocus = jest.fn();

    card.focus();
    rerender({ open: true, metric: 'coverage', onCloseAutoFocus });
    insideSheet.focus();

    rerender({ open: false, metric: null, onCloseAutoFocus });
    expect(onCloseAutoFocus).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(card);
  });
});
