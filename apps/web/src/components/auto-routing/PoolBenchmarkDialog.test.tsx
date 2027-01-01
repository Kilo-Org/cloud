import { createRequire } from 'node:module';
import React, { act, createElement, StrictMode, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { ReactNode } from 'react';
import type { CustomRouterSummary } from '@kilocode/auto-routing-contracts';
import type * as PoolBenchmarkDialogModule from './PoolBenchmarkDialog';
import type * as PoolBenchmarkButtonModule from './PoolBenchmarkButton';

// Classic JSX runtime resolution, mirroring the other component tests.
(globalThis as { React?: typeof React }).React = React;

const mockDialogState: { onOpenChange?: (open: boolean) => void } = {};

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: undefined,
    isLoading: false,
    isError: false,
    isFetching: false,
    isRefetchError: false,
    error: null,
    refetch: () => Promise.resolve(),
  }),
  useMutation: () => ({ mutate: () => undefined, isPending: false }),
  useQueryClient: () => ({
    invalidateQueries: () => Promise.resolve(),
    fetchQuery: () => Promise.resolve({ status: 'empty' }),
  }),
}));

jest.mock('@/lib/trpc/utils', () => {
  const resource = {
    queryOptions: () => ({ queryKey: ['mock'] }),
    queryKey: () => ['mock'],
    mutationOptions: () => ({}),
  };
  return {
    useTRPC: () => ({
      customRouterBenchmarks: {
        progress: resource,
        quote: resource,
        table: resource,
        start: resource,
        pause: resource,
      },
    }),
  };
});

jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: () => ({ data: { data: [] }, isLoading: false, error: null }),
}));

jest.mock('@/components/ui/button', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    Button: ReactActual.forwardRef(function Button(
      {
        children,
        variant: _variant,
        size: _size,
        asChild: _asChild,
        ...props
      }: {
        children?: ReactNode;
        variant?: string;
        size?: string;
        asChild?: boolean;
      } & Record<string, unknown>,
      ref: React.Ref<HTMLButtonElement>
    ) {
      return ReactActual.createElement('button', { ...props, ref }, children);
    }),
  };
});

jest.mock('@/components/ui/dialog', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const container = ({ children }: { children?: ReactNode }) =>
    ReactActual.createElement('div', null, children);
  return {
    Dialog: ({
      open,
      onOpenChange,
      children,
    }: {
      open: boolean;
      onOpenChange: (open: boolean) => void;
      children?: ReactNode;
    }) => {
      mockDialogState.onOpenChange = onOpenChange;
      return ReactActual.createElement('div', { 'data-dialog-open': String(open) }, children);
    },
    DialogContent: ({
      children,
      onOpenAutoFocus,
    }: {
      children?: ReactNode;
      onOpenAutoFocus?: (event: { defaultPrevented: boolean; preventDefault: () => void }) => void;
    }) => {
      const onOpenAutoFocusRef = ReactActual.useRef(onOpenAutoFocus);
      onOpenAutoFocusRef.current = onOpenAutoFocus;
      ReactActual.useEffect(() => {
        onOpenAutoFocusRef.current?.({
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
        });
      }, []);
      return ReactActual.createElement('div', null, children);
    },
    DialogDescription: container,
    DialogFooter: container,
    DialogHeader: container,
    DialogTitle: container,
  };
});

jest.mock('@/components/ui/alert', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const container = ({ children }: { children?: ReactNode }) =>
    ReactActual.createElement('div', null, children);
  return { Alert: container, AlertDescription: container, AlertTitle: container };
});

jest.mock('@/components/ui/skeleton', () => ({ Skeleton: () => null }));

jest.mock('@/components/ui/tabs', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const container = ({ children }: { children?: ReactNode }) =>
    ReactActual.createElement('div', null, children);
  return {
    Tabs: container,
    TabsList: container,
    TabsTrigger: container,
    TabsContent: container,
  };
});

jest.mock('./BenchmarkProgressPanel', () => ({ BenchmarkProgressPanel: () => null }));
jest.mock('./BenchmarkQuotePanel', () => ({ BenchmarkQuotePanel: () => null }));
jest.mock('./BenchmarkRoutingTable', () => ({ BenchmarkRoutingTable: () => null }));
jest.mock('./PoolBenchmarkWarnings', () => ({ PoolBenchmarkWarnings: () => null }));

const { PoolBenchmarkDialog } =
  jest.requireActual<typeof PoolBenchmarkDialogModule>('./PoolBenchmarkDialog');
const { PoolBenchmarkButton } =
  jest.requireActual<typeof PoolBenchmarkButtonModule>('./PoolBenchmarkButton');

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

const router: CustomRouterSummary = {
  id: 'router-1',
  scope: 'user',
  slug: 'my-router',
  name: 'My Router',
  modelId: 'kilo-auto/custom/user/my-router',
  baseRouter: 'efficient',
  mode: 'cost_per_accuracy',
  defaultEntryKey: 'gateway:vendor/a',
  canEdit: true,
  entries: [
    {
      key: 'gateway:vendor/a',
      entry: { kind: 'gateway', model: 'vendor/a', measuredAs: 'vendor/a' },
      needsClientEval: false,
      variants: [],
    },
  ],
};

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

function reactProps(element: Element): Record<string, any> {
  const key = Object.keys(element).find(name => name.startsWith('__reactProps$'));
  if (!key) throw new Error('not a React element');
  return (element as any)[key];
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function buttonByText(container: HTMLElement, text: string): HTMLElement {
  const button = Array.from(container.querySelectorAll('button')).find(
    candidate => candidate.textContent?.trim() === text
  );
  if (!button) throw new Error(`missing button: ${text}`);
  return button as HTMLElement;
}

function focusable(document: Document, id: string): HTMLElement {
  const element = document.createElement('div');
  element.id = id;
  element.tabIndex = 0;
  document.body.appendChild(element);
  return element as HTMLElement;
}

beforeEach(() => {
  mockDialogState.onOpenChange = undefined;
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = undefined;
  }
  cleanupDom?.();
  cleanupDom = undefined;
});

describe('PoolBenchmarkDialog focus restoration', () => {
  it('returns focus to the invoking Benchmark pool button after closing with Escape or close actions', async () => {
    const { container, document } = installDom();
    root = createRoot(container);
    act(() => {
      root!.render(createElement(PoolBenchmarkButton, { router, organizationId: 'org-1' }));
    });

    const trigger = buttonByText(container, 'Benchmark pool');
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    act(() => {
      reactProps(trigger).onClick({});
    });
    expect(mockDialogState.onOpenChange).toBeDefined();

    const closeButton = buttonByText(container, 'Close');
    closeButton.focus();
    expect(document.activeElement).toBe(closeButton);

    // Escape and backdrop clicks both close through Dialog's onOpenChange(false).
    act(() => {
      mockDialogState.onOpenChange?.(false);
    });
    await flushMicrotasks();
    expect(document.activeElement).toBe(trigger);

    act(() => {
      reactProps(trigger).onClick({});
    });
    buttonByText(container, 'Close').focus();
    act(() => {
      reactProps(buttonByText(container, 'Close')).onClick({});
    });
    await flushMicrotasks();
    expect(document.activeElement).toBe(trigger);
  });

  it('falls back to the owner document opener when no returnFocusRef is supplied', async () => {
    const { container, document } = installDom();
    const opener = focusable(document, 'opener');
    root = createRoot(container);

    function Harness() {
      const [open, setOpen] = useState(true);
      return open
        ? createElement(PoolBenchmarkDialog, {
            router,
            organizationId: 'org-1',
            onClose: () => setOpen(false),
          })
        : null;
    }

    opener.focus();
    act(() => {
      root!.render(createElement(Harness));
    });
    const closeButton = buttonByText(container, 'Close');
    closeButton.focus();

    act(() => {
      mockDialogState.onOpenChange?.(false);
    });
    await flushMicrotasks();
    expect(document.activeElement).toBe(opener);
  });

  it('does not steal focus during StrictMode effect replay or an external unmount', async () => {
    const { container, document } = installDom();
    const opener = focusable(document, 'opener');
    const external = focusable(document, 'external');
    root = createRoot(container);

    function Harness() {
      const returnFocusRef = useRef<HTMLElement | null>(opener);
      return createElement(
        StrictMode,
        null,
        createElement(PoolBenchmarkDialog, {
          router,
          organizationId: 'org-1',
          onClose: () => undefined,
          returnFocusRef,
        })
      );
    }

    opener.focus();
    act(() => {
      root!.render(createElement(Harness));
    });
    await flushMicrotasks();

    external.focus();
    expect(document.activeElement).toBe(external);

    act(() => {
      root!.unmount();
    });
    root = undefined;
    await flushMicrotasks();
    expect(document.activeElement).toBe(external);
  });
});
