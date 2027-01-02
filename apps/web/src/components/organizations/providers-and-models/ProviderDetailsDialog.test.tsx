import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';
import type { ProviderDetailsDialog as ProviderDetailsDialogComponent } from './ProviderDetailsDialog';
import type { ProviderModelRow } from './providersAndModels.types';
import { MODELS_TABLE_ROW_HEIGHT } from './virtualTable';
import type * as PolicyPills from './PolicyPills';

type DialogContentMockProps = {
  children?: ReactNode;
  onOpenAutoFocus?: (event: unknown) => void;
  onCloseAutoFocus?: (event: unknown) => void;
};

let mockDialogContentProps: DialogContentMockProps | null = null;

jest.mock('@/components/ui/dialog', () => {
  const { useLayoutEffect, useState } = jest.requireActual<typeof React>('react');
  // Render the dialog inline so tests can inspect the scroll body without a portal.
  const renderChildren = ({ children }: { children: ReactNode }) => children;
  // Like the Radix portal, mount the content one render after the dialog opens.
  // Server markup has no second render, so include the content immediately there.
  const DialogContent = (props: DialogContentMockProps) => {
    const [mounted, setMounted] = useState(typeof window === 'undefined');
    useLayoutEffect(() => setMounted(true), []);
    mockDialogContentProps = props;
    return mounted ? props.children : null;
  };
  return {
    Dialog: renderChildren,
    DialogContent,
    DialogDescription: 'p',
    DialogHeader: renderChildren,
    DialogTitle: 'h2',
  };
});

jest.mock('./PolicyPills', () => {
  const actual = jest.requireActual<typeof PolicyPills>('./PolicyPills');
  return {
    ...actual,
    OfferingPriceCells: jest.fn((props: Parameters<typeof actual.OfferingPriceCells>[0]) =>
      actual.OfferingPriceCells(props)
    ),
  };
});

let ProviderDetailsDialog: typeof ProviderDetailsDialogComponent;
let offeringPriceCellsSpy: jest.Mock;
const originalReact = Object.getOwnPropertyDescriptor(globalThis, 'React');

beforeAll(async () => {
  // SWC transforms JSX to the classic runtime in tests, so components need a global React.
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React });
  ({ ProviderDetailsDialog } = await import('./ProviderDetailsDialog'));
  ({ OfferingPriceCells: offeringPriceCellsSpy } = (await import('./PolicyPills')) as unknown as {
    OfferingPriceCells: jest.Mock;
  });
});

afterAll(() => {
  if (originalReact) Object.defineProperty(globalThis, 'React', originalReact);
  else Reflect.deleteProperty(globalThis, 'React');
});

const pricing = { promptPrice: '1', completionPrice: '2' };

function makeRows(count: number): ProviderModelRow[] {
  return Array.from({ length: count }, (_, index) => ({
    ...pricing,
    modelId: `vendor/model-${index}`,
    variantId: `vendor/model-${index}`,
    modelName: `Model ${index}`,
    preferredIndex: undefined,
    openRouterRequired: false,
    kiloByokOnly: false,
    inferenceRegions: [],
    noTraining: true,
    zdr: true,
    safetyRetention: false,
  }));
}

function dialogProps(overrides: Partial<React.ComponentProps<typeof ProviderDetailsDialog>> = {}) {
  return {
    open: true,
    showGatewayAvailability: false,
    dataRegion: null,
    canEdit: true,
    infoProvider: {
      providerSlug: 'provider-0',
      providerDisplayName: 'Provider 0',
      modelCount: 0,
      noTraining: true,
      zdr: true,
      byokOnly: false,
    },
    enabledProviderSlugs: new Set<string>(),
    infoProviderModels: makeRows(3),
    allowedModelIds: new Set<string>(),
    onToggleProviderEnabled: jest.fn(),
    onToggleModelAllowed: jest.fn(),
    onSetModelsAllowed: jest.fn(),
    onClose: jest.fn(),
    ...overrides,
  };
}

function renderStatic(node: ReactNode) {
  return parseHTML(`<html><body>${renderToStaticMarkup(node)}</body></html>`).document;
}

type FakeFocusableElement = {
  isConnected: boolean;
  focus: jest.Mock;
};

function createCloseEvent() {
  const event = {
    defaultPrevented: false,
    preventDefault: jest.fn(),
  };
  event.preventDefault.mockImplementation(() => {
    event.defaultPrevented = true;
  });
  return event;
}

function withFocusEnvironment(run: (trigger: FakeFocusableElement) => void) {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const previousHTMLElement = Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement');
  class FakeHTMLElement implements FakeFocusableElement {
    isConnected = true;
    focus = jest.fn();
  }
  const trigger = new FakeHTMLElement();
  const documentStub = { activeElement: null as unknown };
  Object.defineProperty(globalThis, 'HTMLElement', {
    configurable: true,
    writable: true,
    value: FakeHTMLElement,
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: documentStub,
  });
  try {
    documentStub.activeElement = trigger;
    run(trigger);
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
    if (previousHTMLElement) Object.defineProperty(globalThis, 'HTMLElement', previousHTMLElement);
    else Reflect.deleteProperty(globalThis, 'HTMLElement');
  }
}

describe('ProviderDetailsDialog focus restoration', () => {
  it('restores focus to the invoking element when closed', () => {
    withFocusEnvironment(trigger => {
      renderStatic(createElement(ProviderDetailsDialog, dialogProps()));
      mockDialogContentProps?.onOpenAutoFocus?.({});
      const event = createCloseEvent();

      mockDialogContentProps?.onCloseAutoFocus?.(event);

      expect(event.preventDefault).toHaveBeenCalledTimes(1);
      expect(trigger.focus).toHaveBeenCalledTimes(1);
    });
  });

  it('skips focusing when the invoking element is disconnected', () => {
    withFocusEnvironment(trigger => {
      renderStatic(createElement(ProviderDetailsDialog, dialogProps()));
      mockDialogContentProps?.onOpenAutoFocus?.({});
      trigger.isConnected = false;
      const event = createCloseEvent();

      mockDialogContentProps?.onCloseAutoFocus?.(event);

      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(trigger.focus).not.toHaveBeenCalled();
    });
  });

  it('forwards a caller-provided onCloseAutoFocus handler', () => {
    withFocusEnvironment(trigger => {
      const onCloseAutoFocus = jest.fn();
      renderStatic(createElement(ProviderDetailsDialog, dialogProps({ onCloseAutoFocus })));
      mockDialogContentProps?.onOpenAutoFocus?.({});
      const event = createCloseEvent();

      mockDialogContentProps?.onCloseAutoFocus?.(event);

      expect(onCloseAutoFocus).toHaveBeenCalledWith(event);
      expect(trigger.focus).toHaveBeenCalledTimes(1);
    });
  });

  it('does not override focus when the caller prevents default', () => {
    withFocusEnvironment(trigger => {
      const onCloseAutoFocus = (event: { preventDefault: () => void }) => {
        event.preventDefault();
      };
      renderStatic(createElement(ProviderDetailsDialog, dialogProps({ onCloseAutoFocus })));
      mockDialogContentProps?.onOpenAutoFocus?.({});
      const event = createCloseEvent();

      mockDialogContentProps?.onCloseAutoFocus?.(event);

      expect(event.preventDefault).toHaveBeenCalledTimes(1);
      expect(trigger.focus).not.toHaveBeenCalled();
    });
  });
});

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const name of [
    'React',
    'window',
    'document',
    'HTMLElement',
    'HTMLInputElement',
    'Element',
    'Node',
    'Event',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    previous.set(name, Object.getOwnPropertyDescriptor(globals, name));
  }
  Object.assign(globals, {
    React,
    window,
    document,
    HTMLElement: (window as { HTMLElement: typeof HTMLElement }).HTMLElement,
    HTMLInputElement: (window as { HTMLInputElement: typeof HTMLInputElement }).HTMLInputElement,
    Element: (window as { Element: typeof Element }).Element,
    Node: (window as { Node: typeof Node }).Node,
    Event: (window as { Event: typeof Event }).Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('React root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => {
      previous.forEach((descriptor, key) => {
        if (descriptor) Object.defineProperty(globals, key, descriptor);
        else delete globals[key];
      });
    },
  };
}

describe('installDom', () => {
  it('restores pre-existing global descriptors without leaking absent globals', () => {
    const names = [
      'React',
      'window',
      'document',
      'HTMLElement',
      'HTMLInputElement',
      'Element',
      'Node',
      'Event',
      'IS_REACT_ACT_ENVIRONMENT',
    ];
    const before = new Map(
      names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
    );

    const dom = installDom();
    dom.cleanup();

    for (const name of names) {
      const descriptor = before.get(name);
      if (descriptor) {
        expect(Object.getOwnPropertyDescriptor(globalThis, name)).toEqual(descriptor);
      } else {
        expect(Object.hasOwn(globalThis, name)).toBe(false);
      }
    }
  });
});
describe('ProviderDetailsDialog virtualization', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
    jest.clearAllMocks();
  });

  function mount(node: ReactNode) {
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    act(() => root?.render(node));
    return dom.container;
  }

  const dataRows = (container: Element | Document) =>
    Array.from(container.querySelectorAll('tbody tr[data-variant-id]'));

  it('labels each per-model enable checkbox with its model name', () => {
    const document = renderStatic(createElement(ProviderDetailsDialog, dialogProps()));
    const checkboxes = Array.from(
      document.querySelectorAll('tbody tr[data-variant-id] input[type="checkbox"]')
    );

    expect(checkboxes.map(checkbox => checkbox.getAttribute('aria-label'))).toEqual([
      'Enable Model 0',
      'Enable Model 1',
      'Enable Model 2',
    ]);
  });

  it('renders every row in server markup when the list fits the initial viewport', () => {
    const document = renderStatic(createElement(ProviderDetailsDialog, dialogProps()));
    const table = document.querySelector('table[aria-label="Provider models"]');
    if (!table) throw new Error('Provider models table missing');
    expect(dataRows(document)).toHaveLength(3);
    expect(table.getAttribute('aria-rowcount')).toBe('4');
    expect(document.querySelectorAll('tbody tr[aria-hidden="true"]')).toHaveLength(0);
    expect(document.querySelector('tbody tr[data-variant-id]')?.getAttribute('aria-rowindex')).toBe(
      '2'
    );
  });

  it('mounts only a bounded window of rows between measured-height spacer rows', () => {
    const rows = makeRows(604);
    const document = renderStatic(
      createElement(
        ProviderDetailsDialog,
        dialogProps({
          infoProvider: {
            providerSlug: 'provider-0',
            providerDisplayName: 'Provider 0',
            modelCount: rows.length,
            noTraining: true,
            zdr: true,
          },
          infoProviderModels: rows,
        })
      )
    );
    const table = document.querySelector('table[aria-label="Provider models"]');
    if (!table) throw new Error('Provider models table missing');
    const mountedRows = dataRows(document);
    expect(mountedRows.length).toBeGreaterThan(0);
    expect(mountedRows.length).toBeLessThan(40);
    expect(mountedRows).toHaveLength(20);
    expect(table.getAttribute('aria-rowcount')).toBe('605');

    const spacers = Array.from(table.querySelectorAll('tbody tr[aria-hidden="true"]'));
    expect(spacers).toHaveLength(1);
    const spacerCells = Array.from(spacers[0].querySelectorAll('td'));
    expect(spacerCells).toHaveLength(1);
    expect(spacerCells[0].hasAttribute('colspan')).toBe(false);
    expect((spacerCells[0] as HTMLElement).style.height).toBe(
      `${(604 - 20) * MODELS_TABLE_ROW_HEIGHT}px`
    );
  });

  it('exposes the final model when the dialog scroll body reaches the bottom', () => {
    const rows = makeRows(604);
    const container = mount(
      createElement(
        ProviderDetailsDialog,
        dialogProps({
          infoProvider: {
            providerSlug: 'provider-0',
            providerDisplayName: 'Provider 0',
            modelCount: rows.length,
            noTraining: true,
            zdr: true,
          },
          infoProviderModels: rows,
        })
      )
    );
    const scrollable = container.querySelector<HTMLElement>('.overflow-y-auto');
    if (!scrollable) throw new Error('Dialog scroll body missing');
    expect(dataRows(container)).toHaveLength(20);

    let scrollTop = 0;
    Object.defineProperty(scrollable, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    act(() => {
      scrollable.scrollTop = 604 * MODELS_TABLE_ROW_HEIGHT;
      scrollable.dispatchEvent(new Event('scroll'));
    });
    const visibleRows = dataRows(container);
    expect(visibleRows.length).toBeGreaterThan(0);
    expect(visibleRows.length).toBeLessThan(40);
    expect(visibleRows.at(-1)?.textContent).toContain('Model 603');
    expect(visibleRows[0].getAttribute('aria-rowindex')).toBe(`${604 - visibleRows.length + 2}`);
  });

  it('uses measured taller rows for spacer offsets', () => {
    const rows = makeRows(30);
    const props = dialogProps({ infoProviderModels: rows });
    const container = mount(createElement(ProviderDetailsDialog, props));
    const spacerHeights = () =>
      Array.from(container.querySelectorAll('tbody tr[aria-hidden="true"] td')).map(
        cell => (cell as HTMLElement).style.height
      );
    expect(spacerHeights()).toEqual([`${(30 - 20) * MODELS_TABLE_ROW_HEIGHT}px`]);

    const tallRow = container.querySelector('tbody tr[data-variant-id="vendor/model-0"]');
    if (!tallRow) throw new Error('First model row missing');
    Object.defineProperty(tallRow, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ height: 96, width: 0 }),
    });
    act(() =>
      root?.render(
        createElement(ProviderDetailsDialog, {
          ...props,
          infoProviderModels: rows.map(row => ({ ...row })),
        })
      )
    );
    expect(spacerHeights()).toEqual(['1536px']);
  });

  it('translates scroll offsets by the table offset inside the dialog scroll body', () => {
    const rows = makeRows(604);
    const container = mount(
      createElement(ProviderDetailsDialog, dialogProps({ infoProviderModels: rows }))
    );
    const scrollable = container.querySelector<HTMLElement>('.overflow-y-auto');
    const tableBody = container.querySelector('tbody');
    if (!scrollable) throw new Error('Dialog scroll body missing');
    if (!tableBody) throw new Error('Models table body missing');

    const preambleHeight = 440;
    let scrollTop = 0;
    Object.defineProperty(scrollable, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    Object.defineProperty(scrollable, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ top: 0 }),
    });
    Object.defineProperty(tableBody, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ top: preambleHeight - scrollTop }),
    });

    act(() => {
      scrollable.scrollTop = preambleHeight;
      scrollable.dispatchEvent(new Event('scroll'));
    });
    expect(dataRows(container)[0]?.getAttribute('aria-rowindex')).toBe('2');

    act(() => {
      scrollable.scrollTop = preambleHeight + 50 * MODELS_TABLE_ROW_HEIGHT;
      scrollable.dispatchEvent(new Event('scroll'));
    });
    expect(dataRows(container).length).toBeLessThan(40);
    expect(dataRows(container)[0]?.getAttribute('aria-rowindex')).toBe('44');
  });

  it('re-renders only the row whose allowed state changed', () => {
    const rows = makeRows(4);
    const props = dialogProps({ infoProviderModels: rows });
    const container = mount(createElement(ProviderDetailsDialog, props));
    expect(dataRows(container)).toHaveLength(4);
    offeringPriceCellsSpy.mockClear();

    act(() =>
      root?.render(
        createElement(ProviderDetailsDialog, {
          ...props,
          allowedModelIds: new Set(['vendor/model-0']),
        })
      )
    );
    expect(offeringPriceCellsSpy).toHaveBeenCalledTimes(1);
  });
});
