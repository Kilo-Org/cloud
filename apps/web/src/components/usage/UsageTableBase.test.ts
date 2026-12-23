import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { UsageTableBase, type UsageTableColumn, type UsageTableRow } from './UsageTableBase';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type ResizeCallback = (entries: ResizeObserverEntry[], observer: ResizeObserver) => void;

class MockResizeObserver {
  static instances: MockResizeObserver[] = [];
  observed: Element[] = [];
  disconnected = false;

  constructor(private readonly callback: ResizeCallback) {
    MockResizeObserver.instances.push(this);
  }

  observe(target: Element) {
    this.observed.push(target);
  }

  unobserve() {}

  disconnect() {
    this.disconnected = true;
  }

  trigger() {
    this.callback([], this as unknown as ResizeObserver);
  }
}

type LinkedomModule = {
  parseHTML: (html: string) => {
    window: Record<string, unknown> & {
      Event: typeof Event;
      HTMLElement: typeof HTMLElement;
      Element: typeof Element;
      Node: typeof Node;
      dispatchEvent: (event: Event) => boolean;
    };
    document: Document;
  };
};

const { parseHTML } = createRequire(__filename)('linkedom') as LinkedomModule;

function installDom() {
  const { window, document } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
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
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('UsageTableBase test root missing');
  return {
    window,
    document,
    container: container as HTMLElement,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

function stubWidths(region: Element, dimensions: { scrollWidth: number; clientWidth: number }) {
  Object.defineProperty(region, 'scrollWidth', {
    configurable: true,
    get: () => dimensions.scrollWidth,
  });
  Object.defineProperty(region, 'clientWidth', {
    configurable: true,
    get: () => dimensions.clientWidth,
  });
}

const COLUMNS: UsageTableColumn[] = [
  { key: 'project', label: 'Project' },
  { key: 'cost', label: 'Cost', align: 'right' },
];
const ROWS: UsageTableRow[] = [{ id: 'row-1', project: 'A very wide project', cost: '$12.34' }];

describe('UsageTableBase sorting', () => {
  it('sorts from a button in the header and reports the direction', async () => {
    const { container, window, cleanup } = installDom();
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          createElement(UsageTableBase, {
            title: 'Usage',
            columns: COLUMNS,
            data: [
              { id: 'a', project: 'A', cost: 1 },
              { id: 'b', project: 'B', cost: 2 },
            ],
            sortable: true,
          })
        );
      });
      const header = container.querySelectorAll('th')[1];
      expect(header?.getAttribute('aria-sort')).toBeNull();
      act(() => {
        header
          ?.querySelector('button')
          ?.dispatchEvent(new window.Event('click', { bubbles: true }));
      });
      expect(header?.getAttribute('aria-sort')).toBe('descending');
      expect(container.querySelector('tbody td')?.textContent).toBe('B');
    } finally {
      act(() => root.unmount());
      cleanup();
    }
  });
});

describe('UsageTableBase horizontal overflow hint', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let container: HTMLElement;
  let previousResizeObserver: PropertyDescriptor | undefined;

  beforeEach(() => {
    MockResizeObserver.instances = [];
    previousResizeObserver = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');
    Object.defineProperty(globalThis, 'ResizeObserver', {
      configurable: true,
      writable: true,
      value: MockResizeObserver,
    });
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
    if (previousResizeObserver) {
      Object.defineProperty(globalThis, 'ResizeObserver', previousResizeObserver);
    } else {
      Reflect.deleteProperty(globalThis, 'ResizeObserver');
    }
  });

  async function renderTable(props: { loading?: boolean; data?: UsageTableRow[] }) {
    const dom = installDom();
    container = dom.container;
    cleanup = dom.cleanup;
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(UsageTableBase, {
          title: 'Usage',
          columns: COLUMNS,
          data: props.data ?? ROWS,
          loading: props.loading,
        })
      );
    });
    return dom;
  }

  it('observes the scroll region and table and shows the hint when overflow is measured', async () => {
    await renderTable({});
    const region = container.querySelector('[role="region"]');
    const table = region?.querySelector('table');
    expect(region).not.toBeNull();
    expect(table).not.toBeNull();

    const observer = MockResizeObserver.instances.at(-1);
    expect(observer).toBeDefined();
    expect(observer?.observed).toEqual(expect.arrayContaining([region, table]));
    expect(container.textContent).not.toContain('Scroll horizontally to see all columns.');

    stubWidths(region as Element, { scrollWidth: 900, clientWidth: 320 });
    act(() => observer?.trigger());

    expect(container.textContent).toContain('Scroll horizontally to see all columns.');
  });

  it('hides the hint when the table fits the scroll region', async () => {
    await renderTable({});
    const region = container.querySelector('[role="region"]');
    expect(region).not.toBeNull();
    stubWidths(region as Element, { scrollWidth: 320, clientWidth: 320 });

    act(() => MockResizeObserver.instances.at(-1)?.trigger());

    expect(container.textContent).not.toContain('Scroll horizontally to see all columns.');
  });

  it('detects overflow when a loading table transitions to populated data', async () => {
    await renderTable({ loading: true, data: [] });
    const region = container.querySelector('[role="region"]');
    expect(region).not.toBeNull();
    expect(MockResizeObserver.instances).toHaveLength(1);
    expect(container.textContent).not.toContain('Scroll horizontally to see all columns.');

    const dimensions = { scrollWidth: 320, clientWidth: 320 };
    stubWidths(region as Element, dimensions);
    await act(async () => {
      root?.render(
        createElement(UsageTableBase, {
          title: 'Usage',
          columns: COLUMNS,
          data: ROWS,
          loading: false,
        })
      );
    });
    expect(container.textContent).not.toContain('Scroll horizontally to see all columns.');

    dimensions.scrollWidth = 900;
    await act(async () => {
      root?.render(
        createElement(UsageTableBase, {
          title: 'Usage',
          columns: COLUMNS,
          data: [...ROWS, { id: 'row-2', project: 'Another wide project', cost: '$56.78' }],
          loading: false,
        })
      );
    });

    expect(container.textContent).toContain('Scroll horizontally to see all columns.');
    const activeObserver = MockResizeObserver.instances.at(-1);
    expect(activeObserver?.disconnected).toBe(false);
    expect(activeObserver?.observed).toContain(region);
  });

  it('defers ResizeObserver measurements to the next frame and coalesces repeated notifications', async () => {
    const previousRaf = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
    const previousCancel = Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame');
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      configurable: true,
      writable: true,
      value: (callback: FrameRequestCallback) => {
        const id = nextFrameId++;
        frames.set(id, callback);
        return id;
      },
    });
    Object.defineProperty(globalThis, 'cancelAnimationFrame', {
      configurable: true,
      writable: true,
      value: (id: number) => {
        frames.delete(id);
      },
    });

    try {
      await renderTable({});
      const region = container.querySelector('[role="region"]');
      expect(region).not.toBeNull();
      stubWidths(region as Element, { scrollWidth: 900, clientWidth: 320 });

      act(() => {
        MockResizeObserver.instances.at(-1)?.trigger();
        MockResizeObserver.instances.at(-1)?.trigger();
      });
      expect(frames.size).toBe(1);
      expect(container.textContent).not.toContain('Scroll horizontally to see all columns.');

      const entry = Array.from(frames.entries())[0];
      expect(entry).toBeDefined();
      frames.delete(entry[0]);
      act(() => entry[1](0));
      expect(container.textContent).toContain('Scroll horizontally to see all columns.');

      act(() => MockResizeObserver.instances.at(-1)?.trigger());
      expect(frames.size).toBe(1);
      act(() => root?.unmount());
      root = undefined;
      expect(frames.size).toBe(0);
    } finally {
      if (previousRaf) {
        Object.defineProperty(globalThis, 'requestAnimationFrame', previousRaf);
      } else {
        Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
      }
      if (previousCancel) {
        Object.defineProperty(globalThis, 'cancelAnimationFrame', previousCancel);
      } else {
        Reflect.deleteProperty(globalThis, 'cancelAnimationFrame');
      }
    }
  });

  it('renders an expander column and button only when a row is expandable', async () => {
    await renderTable({});
    expect(container.querySelectorAll('thead th')).toHaveLength(COLUMNS.length);
    act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;

    await renderTable({
      data: [
        {
          id: 'parent',
          project: 'Parent',
          cost: '$1.00',
          expandable: true,
          expandedContent: [{ id: 'child', project: 'Child', cost: '$0.50' }],
        },
      ],
    });
    expect(container.querySelectorAll('thead th')).toHaveLength(COLUMNS.length + 1);
    const expanderButton = container.querySelector('tbody button');
    expect(expanderButton).not.toBeNull();
  });

  it('does not rescan every row for expandable flags per rendered row', async () => {
    const rowCount = 30;
    const expandableReads = new Array<number>(rowCount).fill(0);
    const rows = Array.from({ length: rowCount }, (_, index) => {
      return new Proxy(
        { id: `row-${index}`, project: `Project ${index}`, cost: `$${index}.00` } as UsageTableRow,
        {
          get(target, prop, receiver) {
            if (prop === 'expandable') expandableReads[index]++;
            return Reflect.get(target, prop, receiver);
          },
        }
      );
    });

    await renderTable({ data: rows });

    expect(Math.max(...expandableReads)).toBeLessThanOrEqual(10);
  });

  it('falls back to window resize events when ResizeObserver is unavailable', async () => {
    Reflect.deleteProperty(globalThis, 'ResizeObserver');

    const dom = await renderTable({});
    const region = container.querySelector('[role="region"]');
    expect(region).not.toBeNull();
    const dimensions = { scrollWidth: 320, clientWidth: 320 };
    stubWidths(region as Element, dimensions);

    act(() => {
      dom.window.dispatchEvent(new dom.window.Event('resize'));
    });
    expect(container.textContent).not.toContain('Scroll horizontally to see all columns.');

    dimensions.scrollWidth = 900;
    act(() => {
      dom.window.dispatchEvent(new dom.window.Event('resize'));
    });

    expect(container.textContent).toContain('Scroll horizontally to see all columns.');
  });
});
