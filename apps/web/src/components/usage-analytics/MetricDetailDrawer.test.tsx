import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type * as MetricDetailDrawerModule from './MetricDetailDrawer';

let MetricDetailDrawer: typeof MetricDetailDrawerModule.MetricDetailDrawer;

(globalThis as { React?: typeof React }).React = React;

type CloseAutoFocusEvent = { defaultPrevented: boolean; preventDefault: () => void };

const mockSheet: {
  lastOpen: boolean | undefined;
  onOpenChange: ((open: boolean) => void) | undefined;
  handlers: {
    onOpenAutoFocus?: () => void;
    onCloseAutoFocus?: (event: CloseAutoFocusEvent) => void;
  };
  events: CloseAutoFocusEvent[];
} = {
  lastOpen: undefined,
  onOpenChange: undefined,
  handlers: {},
  events: [],
};

jest.mock('@/components/ui/sheet', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const Sheet = ({
    open,
    onOpenChange,
    children,
  }: {
    open: boolean;
    onOpenChange?: (open: boolean) => void;
    children?: React.ReactNode;
  }) => {
    const previous = ReactActual.useRef(open);
    ReactActual.useEffect(() => {
      if (!previous.current && open) mockSheet.handlers.onOpenAutoFocus?.();
      if (previous.current && !open) {
        const event: CloseAutoFocusEvent = {
          defaultPrevented: false,
          preventDefault() {
            event.defaultPrevented = true;
          },
        };
        mockSheet.events.push(event);
        mockSheet.handlers.onCloseAutoFocus?.(event);
      }
      previous.current = open;
    }, [open]);
    mockSheet.lastOpen = open;
    mockSheet.onOpenChange = onOpenChange;
    return ReactActual.createElement(
      'div',
      { 'data-sheet-open': String(open) },
      open ? children : null
    );
  };
  const SheetContent = ({
    children,
    onOpenAutoFocus,
    onCloseAutoFocus,
  }: {
    children?: React.ReactNode;
    onOpenAutoFocus?: () => void;
    onCloseAutoFocus?: (event: CloseAutoFocusEvent) => void;
  }) => {
    mockSheet.handlers = { onOpenAutoFocus, onCloseAutoFocus };
    return ReactActual.createElement('div', { 'data-sheet-content': 'true' }, children);
  };
  const Pass = ({ children }: { children?: React.ReactNode }) =>
    ReactActual.createElement(ReactActual.Fragment, null, children);
  return {
    Sheet,
    SheetContent,
    SheetDescription: Pass,
    SheetHeader: Pass,
    SheetTitle: Pass,
  };
});

jest.mock('recharts', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const Pass = ({ children }: { children?: React.ReactNode }) =>
    ReactActual.createElement('div', null, children);
  return {
    ResponsiveContainer: Pass,
    BarChart: Pass,
    Bar: () => null,
    XAxis: () => null,
    YAxis: () => null,
    CartesianGrid: () => null,
    Tooltip: () => null,
  };
});

jest.mock('next/link', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    __esModule: true,
    default: ({ children, ...props }: React.ComponentProps<'a'>) =>
      ReactActual.createElement('a', props, children),
  };
});

beforeAll(async () => {
  ({ MetricDetailDrawer } = await import('./MetricDetailDrawer'));
});

const CHART_DATA = [
  {
    date: 'Dec 1',
    timestamp: Date.UTC(2026, 11, 1),
    Frequency: 40,
    Depth: 20,
    Coverage: 10,
    total: 70,
  },
];

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

function installDom(): {
  container: HTMLElement;
  root: Root;
  cleanup: () => void;
} {
  const requireFromHere = createRequire(__filename);
  const linkedom = requireFromHere('linkedom') as LinkedomModule;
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
  const root = createRoot(container as HTMLElement);
  return {
    container: container as HTMLElement,
    root,
    cleanup: () => {
      act(() => root.unmount());
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

let cleanup: (() => void) | undefined;

beforeEach(() => {
  mockSheet.lastOpen = undefined;
  mockSheet.onOpenChange = undefined;
  mockSheet.handlers = {};
  mockSheet.events = [];
});

afterEach(() => {
  cleanup?.();
  cleanup = undefined;
});

describe('MetricDetailDrawer focus management', () => {
  it('keeps the sheet mounted across close and gates content on an open metric', () => {
    const dom = installDom();
    cleanup = dom.cleanup;

    const render = (open: boolean, metric: 'frequency' | 'depth' | 'coverage' | null) => {
      act(() => {
        dom.root.render(
          createElement(MetricDetailDrawer, {
            open,
            onOpenChange: () => undefined,
            metric,
            organizationId: 'org-1',
            chartData: CHART_DATA,
          })
        );
      });
    };

    render(false, null);
    expect(mockSheet.lastOpen).toBe(false);
    expect(dom.container.querySelector('[data-sheet-content]')).toBeNull();

    render(true, 'frequency');
    expect(mockSheet.lastOpen).toBe(true);
    expect(dom.container.querySelector('[data-sheet-content]')).not.toBeNull();
    expect(dom.container.textContent).toContain('Frequency Score');

    render(false, null);
    expect(mockSheet.lastOpen).toBe(false);
    expect(mockSheet.events).toHaveLength(1);
    expect(dom.container.querySelector('[data-sheet-content]')).toBeNull();
  });

  it('invokes the caller onCloseAutoFocus first and lets it prevent the opener fallback', () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    const sentinelBox: { current: HTMLButtonElement | undefined } = { current: undefined };
    const onCloseAutoFocus = jest.fn((event: CloseAutoFocusEvent) => {
      expect(event.defaultPrevented).toBe(false);
      event.preventDefault();
      sentinelBox.current?.focus();
    });

    const render = (open: boolean, metric: 'frequency' | 'depth' | 'coverage' | null) => {
      act(() => {
        dom.root.render(
          createElement(
            Fragment,
            null,
            createElement('button', { id: 'opener' }, 'Opener'),
            createElement('button', { id: 'sentinel' }, 'Sentinel'),
            createElement(MetricDetailDrawer, {
              open,
              onOpenChange: () => undefined,
              metric,
              organizationId: 'org-1',
              chartData: CHART_DATA,
              onCloseAutoFocus,
            })
          )
        );
      });
    };

    render(false, null);
    const opener = dom.container.querySelector('#opener') as HTMLButtonElement;
    opener.focus();
    render(true, 'frequency');
    sentinelBox.current = dom.container.querySelector('#sentinel') as HTMLButtonElement;
    const inside = dom.container.querySelector('[data-sheet-content] button');
    if (inside) (inside as HTMLElement).focus();
    render(false, null);

    expect(onCloseAutoFocus).toHaveBeenCalledTimes(1);
    expect(mockSheet.events[0].defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(sentinelBox.current);
    expect(document.activeElement).not.toBe(opener);
  });

  it('falls back to the connected opener when the caller does not restore focus', () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    const onCloseAutoFocus = jest.fn();

    const render = (open: boolean, metric: 'frequency' | 'depth' | 'coverage' | null) => {
      act(() => {
        dom.root.render(
          createElement(
            Fragment,
            null,
            createElement('button', { id: 'opener' }, 'Opener'),
            createElement(MetricDetailDrawer, {
              open,
              onOpenChange: () => undefined,
              metric,
              organizationId: 'org-1',
              chartData: CHART_DATA,
              onCloseAutoFocus,
            })
          )
        );
      });
    };

    render(false, null);
    const opener = dom.container.querySelector('#opener') as HTMLButtonElement;
    opener.focus();
    render(true, 'depth');
    render(false, null);

    expect(onCloseAutoFocus).toHaveBeenCalledTimes(1);
    expect(mockSheet.events[0].defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(opener);
  });

  it('does not prevent default or focus when the opener is disconnected', () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    const opener = document.createElement('button');
    const survivor = document.createElement('button');
    document.body.appendChild(opener);
    document.body.appendChild(survivor);

    const render = (open: boolean, metric: 'frequency' | 'depth' | 'coverage' | null) => {
      act(() => {
        dom.root.render(
          createElement(MetricDetailDrawer, {
            open,
            onOpenChange: () => undefined,
            metric,
            organizationId: 'org-1',
            chartData: CHART_DATA,
          })
        );
      });
    };

    opener.focus();
    render(true, 'coverage');
    opener.remove();
    survivor.focus();
    render(false, null);

    expect(mockSheet.events[0].defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(survivor);
  });
});
