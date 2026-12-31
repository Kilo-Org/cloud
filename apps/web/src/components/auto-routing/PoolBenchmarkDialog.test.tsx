import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CustomRouterSummary } from '@kilocode/auto-routing-contracts';
import type * as PoolBenchmarkButtonModule from './PoolBenchmarkButton';
import type * as PoolBenchmarkDialogModule from './PoolBenchmarkDialog';

let PoolBenchmarkButton: typeof PoolBenchmarkButtonModule.PoolBenchmarkButton;
let PoolBenchmarkDialog: typeof PoolBenchmarkDialogModule.PoolBenchmarkDialog;

(globalThis as { React?: typeof React }).React = React;

type CloseAutoFocusEvent = { defaultPrevented: boolean; preventDefault: () => void };

const mockDialog: {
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

const mockQueryState = { calls: 0 };
const mockModelListCalls = { count: 0 };

jest.mock('@/components/ui/dialog', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const Dialog = ({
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
      if (!previous.current && open) mockDialog.handlers.onOpenAutoFocus?.();
      if (previous.current && !open) {
        const event: CloseAutoFocusEvent = {
          defaultPrevented: false,
          preventDefault() {
            event.defaultPrevented = true;
          },
        };
        mockDialog.events.push(event);
        mockDialog.handlers.onCloseAutoFocus?.(event);
      }
      previous.current = open;
    }, [open]);
    mockDialog.lastOpen = open;
    mockDialog.onOpenChange = onOpenChange;
    return ReactActual.createElement(
      'div',
      { 'data-dialog-open': String(open) },
      open ? children : null
    );
  };
  const DialogContent = ({
    children,
    onOpenAutoFocus,
    onCloseAutoFocus,
  }: {
    children?: React.ReactNode;
    onOpenAutoFocus?: () => void;
    onCloseAutoFocus?: (event: CloseAutoFocusEvent) => void;
  }) => {
    mockDialog.handlers = { onOpenAutoFocus, onCloseAutoFocus };
    return ReactActual.createElement('div', { 'data-dialog-content': 'true' }, children);
  };
  const Pass = ({ children }: { children?: React.ReactNode }) =>
    ReactActual.createElement(ReactActual.Fragment, null, children);
  return {
    Dialog,
    DialogContent,
    DialogDescription: Pass,
    DialogFooter: Pass,
    DialogHeader: Pass,
    DialogTitle: Pass,
  };
});

jest.mock('@/components/ui/button', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const Button = ReactActual.forwardRef(
    ({ children, ...props }: React.ComponentProps<'button'>, ref: React.Ref<HTMLButtonElement>) =>
      ReactActual.createElement('button', { ...props, ref }, children)
  );
  Button.displayName = 'Button';
  return { Button };
});

jest.mock('@/components/ui/alert', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => children ?? null;
  return { Alert: Pass, AlertDescription: Pass, AlertTitle: Pass };
});
jest.mock('@/components/ui/skeleton', () => ({
  Skeleton: () => null,
}));
jest.mock('@/components/ui/tabs', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const Pass = ({ children }: { children?: React.ReactNode }) =>
    ReactActual.createElement(ReactActual.Fragment, null, children);
  return { Tabs: Pass, TabsContent: Pass, TabsList: Pass, TabsTrigger: Pass };
});
jest.mock('./PoolBenchmarkWarnings', () => ({ PoolBenchmarkWarnings: () => null }));
jest.mock('./BenchmarkProgressPanel', () => ({ BenchmarkProgressPanel: () => null }));
jest.mock('./BenchmarkQuotePanel', () => ({ BenchmarkQuotePanel: () => null }));
jest.mock('./BenchmarkRoutingTable', () => ({ BenchmarkRoutingTable: () => null }));

jest.mock('./benchmark-display', () => ({
  applyCasePage: () => null,
  beginCasePage: () => null,
  benchmarkProgressRefetchInterval: () => false,
  benchmarkRequestErrorCopy: () => ({ title: '', description: '', retryable: false }),
  benchmarkRetryDelay: () => 0,
  casePageState: () => ({ kind: 'first' }),
  keepStartNotice: () => true,
  failCasePage: () => null,
  mergeCases: (cases: unknown[]) => cases,
  startFailureCopy: () => null,
}));

jest.mock('./custom-router-display', () => ({
  EMPTY_ALIAS_TARGETS: new Map(),
  aliasTargetsFromModels: () => new Map(),
  customRoutersQueryKey: () => ['custom-routers'],
  entryLabel: () => 'entry',
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => {
    mockQueryState.calls += 1;
    return {
      data: undefined,
      isLoading: true,
      isError: false,
      isRefetchError: false,
      isFetching: false,
      error: null,
      refetch: async () => undefined,
    };
  },
  useMutation: () => ({ mutate: () => undefined, isPending: false }),
  useQueryClient: () => ({
    fetchQuery: async () => ({}),
    invalidateQueries: async () => undefined,
  }),
}));

jest.mock('@/lib/trpc/utils', () => {
  const makeProcedure = (name: string) => ({
    queryOptions: (input?: unknown) => ({ queryKey: ['mock', name, input] }),
    queryKey: (input?: unknown) => ['mock', name, input],
    mutationOptions: () => ({}),
  });
  return {
    useTRPC: () => ({
      customRouterBenchmarks: {
        progress: makeProcedure('progress'),
        quote: makeProcedure('quote'),
        table: makeProcedure('table'),
        start: makeProcedure('start'),
        pause: makeProcedure('pause'),
      },
    }),
  };
});

jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: () => {
    mockModelListCalls.count += 1;
    return { data: undefined, isLoading: false, error: null };
  },
}));

beforeAll(async () => {
  ({ PoolBenchmarkButton } = await import('./PoolBenchmarkButton'));
  ({ PoolBenchmarkDialog } = await import('./PoolBenchmarkDialog'));
});

const ROUTER = {
  slug: 'pool-1',
  name: 'Pool One',
  mode: 'cheapest',
  defaultEntryKey: 'entry-1',
  entries: [],
} as unknown as CustomRouterSummary;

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

function buttonWithText(container: HTMLElement, text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find(
    element => element.textContent?.trim() === text
  );
  if (!button) throw new Error(`missing button ${text}`);
  return button as HTMLButtonElement;
}

function reactProps(element: Element): Record<string, any> {
  const key = Object.keys(element).find(name => name.startsWith('__reactProps$'));
  if (!key) throw new Error('not a React element');
  return (element as any)[key];
}

let cleanup: (() => void) | undefined;

beforeEach(() => {
  mockDialog.lastOpen = undefined;
  mockDialog.onOpenChange = undefined;
  mockDialog.handlers = {};
  mockDialog.events = [];
  mockQueryState.calls = 0;
  mockModelListCalls.count = 0;
});

afterEach(() => {
  cleanup?.();
  cleanup = undefined;
});

describe('PoolBenchmarkDialog focus management', () => {
  it('keeps the dialog controlled and restores focus to the invoking button on every close path', () => {
    for (const path of ['footer', 'escape'] as const) {
      if (cleanup) {
        cleanup();
        cleanup = undefined;
      }
      mockDialog.lastOpen = undefined;
      mockDialog.handlers = {};
      mockDialog.events = [];
      const dom = installDom();
      cleanup = dom.cleanup;
      act(() => {
        dom.root.render(
          createElement(PoolBenchmarkButton, { router: ROUTER, organizationId: 'org-1' })
        );
      });

      const trigger = buttonWithText(dom.container, 'Benchmark pool');
      trigger.focus();
      act(() => {
        reactProps(trigger).onClick({});
      });
      expect(mockDialog.lastOpen).toBe(true);
      expect(mockQueryState.calls).toBeGreaterThan(0);

      const closeButton = buttonWithText(dom.container, 'Close');
      closeButton.focus();
      act(() => {
        if (path === 'footer') reactProps(closeButton).onClick({});
        else mockDialog.onOpenChange?.(false);
      });

      expect(mockDialog.lastOpen).toBe(false);
      expect(mockDialog.events).toHaveLength(1);
      expect(mockDialog.events[0].defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(trigger);
    }
  });

  it('does not mount the body or run queries while closed', () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    act(() => {
      dom.root.render(
        createElement(PoolBenchmarkDialog, {
          open: false,
          router: ROUTER,
          organizationId: 'org-1',
          onClose: () => undefined,
        })
      );
    });

    expect(mockDialog.lastOpen).toBe(false);
    expect(dom.container.querySelector('[data-dialog-content]')).toBeNull();
    expect(mockQueryState.calls).toBe(0);
    expect(mockModelListCalls.count).toBe(0);
  });

  it('invokes the caller onCloseAutoFocus first and lets it prevent the fallback', () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    const sentinelBox: { current: HTMLButtonElement | undefined } = { current: undefined };
    const onCloseAutoFocus = jest.fn((event: CloseAutoFocusEvent) => {
      expect(event.defaultPrevented).toBe(false);
      event.preventDefault();
      sentinelBox.current?.focus();
    });

    const render = (open: boolean) => {
      act(() => {
        dom.root.render(
          createElement(
            Fragment,
            null,
            createElement('button', { id: 'opener' }, 'Opener'),
            createElement('button', { id: 'sentinel' }, 'Sentinel'),
            createElement(PoolBenchmarkDialog, {
              open,
              router: ROUTER,
              organizationId: 'org-1',
              onClose: () => undefined,
              onCloseAutoFocus,
            })
          )
        );
      });
    };

    render(false);
    const openerButton = dom.container.querySelector('#opener') as HTMLButtonElement;
    openerButton.focus();
    render(true);
    sentinelBox.current = dom.container.querySelector('#sentinel') as HTMLButtonElement;
    const closeButton = buttonWithText(dom.container, 'Close');
    closeButton.focus();
    render(false);

    expect(onCloseAutoFocus).toHaveBeenCalledTimes(1);
    expect(mockDialog.events[0].defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(sentinelBox.current);
    expect(document.activeElement).not.toBe(openerButton);
  });

  it('falls back to the connected opener when the caller does not restore focus', () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    const onCloseAutoFocus = jest.fn();

    const render = (open: boolean) => {
      act(() => {
        dom.root.render(
          createElement(
            Fragment,
            null,
            createElement('button', { id: 'opener' }, 'Opener'),
            createElement(PoolBenchmarkDialog, {
              open,
              router: ROUTER,
              organizationId: 'org-1',
              onClose: () => undefined,
              onCloseAutoFocus,
            })
          )
        );
      });
    };

    render(false);
    const openerButton = dom.container.querySelector('#opener') as HTMLButtonElement;
    openerButton.focus();
    render(true);
    const closeButton = buttonWithText(dom.container, 'Close');
    closeButton.focus();
    render(false);

    expect(onCloseAutoFocus).toHaveBeenCalledTimes(1);
    expect(mockDialog.events[0].defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(openerButton);
  });

  it('does not prevent default or focus when the opener is disconnected', () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    const openerButton = document.createElement('button');
    const survivor = document.createElement('button');
    document.body.appendChild(openerButton);
    document.body.appendChild(survivor);
    const render = (open: boolean) => {
      act(() => {
        dom.root.render(
          createElement(PoolBenchmarkDialog, {
            open,
            router: ROUTER,
            organizationId: 'org-1',
            onClose: () => undefined,
          })
        );
      });
    };

    openerButton.focus();
    render(true);
    const closeButton = buttonWithText(dom.container, 'Close');
    closeButton.focus();
    openerButton.remove();
    survivor.focus();
    render(false);

    expect(mockDialog.events[0].defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(survivor);
  });
});
