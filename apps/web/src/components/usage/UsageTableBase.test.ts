import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { createRoot as CreateRoot, Root } from 'react-dom/client';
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

const requireFromTest = createRequire(__filename);
const { parseHTML } = requireFromTest('linkedom') as LinkedomModule;
const reactDomPackagePath = requireFromTest.resolve('react-dom/package.json');
const { createRoot } = requireFromTest(
  reactDomPackagePath.replace(/package\.json$/, 'client.js')
) as { createRoot: typeof CreateRoot };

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

  it('keeps a pending frame cancelable when an immediate measurement runs', async () => {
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
      act(() => MockResizeObserver.instances.at(-1)?.trigger());
      expect(frames.size).toBe(1);

      await act(async () => {
        root?.render(
          createElement(UsageTableBase, {
            title: 'Usage',
            columns: COLUMNS,
            data: [...ROWS, { id: 'row-2', project: 'Second', cost: '$1.00' }],
          })
        );
      });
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

describe('UsageTableBase mount rendering', () => {
  it('renders each cell formatter once per cell on initial mount when the table fits', async () => {
    const { container, cleanup } = installDom();
    const root = createRoot(container);
    const calls = { project: 0, cost: 0 };
    const columns: UsageTableColumn[] = [
      {
        key: 'project',
        label: 'Project',
        render: value => {
          calls.project += 1;
          return String(value);
        },
      },
      {
        key: 'cost',
        label: 'Cost',
        align: 'right',
        render: value => {
          calls.cost += 1;
          return String(value);
        },
      },
    ];
    try {
      await act(async () => {
        root.render(
          createElement(UsageTableBase, {
            title: 'Usage',
            columns,
            data: [
              { id: 'row-1', project: 'Alpha', cost: '$1.00' },
              { id: 'row-2', project: 'Beta', cost: '$2.00' },
            ],
          })
        );
      });

      expect(container.querySelectorAll('tbody td')).toHaveLength(4);
      expect(calls).toEqual({ project: 2, cost: 2 });
    } finally {
      act(() => root.unmount());
      cleanup();
    }
  });
});

describe('UsageTableBase pagination', () => {
  function makeRows(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      id: `row-${index + 1}`,
      project: `Project ${index + 1}`,
      cost: index + 1,
    }));
  }

  async function mountTable(
    props: Partial<React.ComponentProps<typeof UsageTableBase>> & {
      data: UsageTableRow[];
      columns?: UsageTableColumn[];
    }
  ) {
    const dom = installDom();
    const root = createRoot(dom.container);
    const baseProps = {
      title: 'Usage',
      columns: props.columns ?? COLUMNS,
      ...props,
    };
    const render = async (nextProps?: Partial<React.ComponentProps<typeof UsageTableBase>>) => {
      await act(async () => {
        root.render(createElement(UsageTableBase, { ...baseProps, ...nextProps }));
      });
    };
    await render();
    return {
      ...dom,
      root,
      render,
      unmount: () => {
        act(() => root.unmount());
        dom.cleanup();
      },
    };
  }

  it('bounds rendered rows to DEFAULT_PAGE_SIZE and pages through the full dataset', async () => {
    const { container, window, unmount } = await mountTable({ data: makeRows(150) });
    try {
      expect(container.querySelectorAll('tbody tr')).toHaveLength(100);
      expect(container.textContent).toContain('Showing 1-100 of 150');
      expect(container.textContent).toContain('Page 1 of 2');

      const next = Array.from(container.querySelectorAll('button')).find(
        button => button.textContent === 'Next'
      );
      act(() => {
        next?.dispatchEvent(new window.Event('click', { bubbles: true }));
      });

      expect(container.querySelectorAll('tbody tr')).toHaveLength(50);
      expect(container.querySelector('tbody td')?.textContent).toBe('Project 101');
      expect(container.textContent).toContain('Showing 101-150 of 150');
      expect(container.textContent).toContain('Page 2 of 2');
    } finally {
      unmount();
    }
  });

  it.each([0, -10, Number.NaN, Number.POSITIVE_INFINITY, 0.5])(
    'normalizes invalid pageSize %p back to DEFAULT_PAGE_SIZE',
    async pageSize => {
      const { container, unmount } = await mountTable({
        data: makeRows(150),
        pageSize,
      });
      try {
        expect(container.querySelectorAll('tbody tr')).toHaveLength(100);
        expect(container.textContent).toContain('Page 1 of 2');
      } finally {
        unmount();
      }
    }
  );

  it('uses custom pageSize and keeps pagination hidden when it fits or is loading', async () => {
    const { container, render, unmount } = await mountTable({
      data: makeRows(5),
      pageSize: 2,
    });
    try {
      expect(container.querySelectorAll('tbody tr')).toHaveLength(2);
      expect(container.textContent).toContain('Showing 1-2 of 5');
      expect(container.textContent).toContain('Page 1 of 3');

      await render({ loading: true });
      expect(container.textContent).not.toContain('Showing');

      await render({ loading: false, pageSize: 10 });
      expect(container.querySelectorAll('tbody tr')).toHaveLength(5);
      expect(container.textContent).not.toContain('Showing');
    } finally {
      unmount();
    }
  });

  it('formats rows lazily for visible pages only and caches across pagination', async () => {
    const formats = { project: 0 };
    const columns: UsageTableColumn[] = [
      {
        key: 'project',
        label: 'Project',
        render: value => {
          formats.project += 1;
          return String(value);
        },
      },
    ];
    const { container, window, unmount } = await mountTable({ data: makeRows(150), columns });
    try {
      expect(formats.project).toBe(100);

      const next = Array.from(container.querySelectorAll('button')).find(
        button => button.textContent === 'Next'
      );
      act(() => {
        next?.dispatchEvent(new window.Event('click', { bubbles: true }));
      });
      expect(formats.project).toBe(150);

      const previous = Array.from(container.querySelectorAll('button')).find(
        button => button.textContent === 'Previous'
      );
      act(() => {
        previous?.dispatchEvent(new window.Event('click', { bubbles: true }));
      });
      expect(formats.project).toBe(150);
      expect(container.querySelector('tbody td')?.textContent).toBe('Project 1');
    } finally {
      unmount();
    }
  });

  it('resets to page 0 when data switches away and back to the same reference', async () => {
    const rowsA = makeRows(3);
    const rowsB = makeRows(3).map((row, index) => ({ ...row, id: `b-${index}` }));
    const { container, window, render, unmount } = await mountTable({
      data: rowsA,
      pageSize: 2,
    });
    try {
      const next = Array.from(container.querySelectorAll('button')).find(
        button => button.textContent === 'Next'
      );
      act(() => {
        next?.dispatchEvent(new window.Event('click', { bubbles: true }));
      });
      expect(container.textContent).toContain('Page 2 of 2');

      await render({ data: rowsB });
      expect(container.textContent).toContain('Page 1 of 2');

      await render({ data: rowsA });
      expect(container.textContent).toContain('Page 1 of 2');
      expect(container.querySelector('tbody td')?.textContent).toBe('Project 1');
    } finally {
      unmount();
    }
  });

  it('keeps a clamped page persisted when the same data array shrinks and expands again', async () => {
    const rows = makeRows(4);
    const { container, window, render, unmount } = await mountTable({
      data: rows,
      pageSize: 2,
    });
    try {
      const next = Array.from(container.querySelectorAll('button')).find(
        button => button.textContent === 'Next'
      );
      act(() => {
        next?.dispatchEvent(new window.Event('click', { bubbles: true }));
      });
      expect(container.textContent).toContain('Page 2 of 2');

      rows.length = 1;
      await render();
      expect(container.textContent).not.toContain('Page 2 of 2');
      expect(container.querySelector('tbody td')?.textContent).toBe('Project 1');

      rows.push({ id: 'row-2', project: 'Project 2', cost: 2 });
      rows.push({ id: 'row-3', project: 'Project 3', cost: 3 });
      await render();
      expect(container.textContent).toContain('Page 1 of 2');
      expect(container.querySelector('tbody td')?.textContent).toBe('Project 1');
    } finally {
      unmount();
    }
  });

  it('reformats rows after the formatted-row cache TTL expires', async () => {
    const formats = { project: 0 };
    const columns: UsageTableColumn[] = [
      {
        key: 'project',
        label: 'Project',
        render: value => {
          formats.project += 1;
          return String(value);
        },
      },
    ];
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    const { container, window, unmount } = await mountTable({
      data: makeRows(4),
      columns,
      pageSize: 2,
    });
    try {
      expect(formats.project).toBe(2);
      const next = Array.from(container.querySelectorAll('button')).find(
        button => button.textContent === 'Next'
      );
      act(() => {
        next?.dispatchEvent(new window.Event('click', { bubbles: true }));
      });
      expect(formats.project).toBe(4);

      nowSpy.mockReturnValue(1_000 + 5 * 60 * 1000 + 1);
      const previous = Array.from(container.querySelectorAll('button')).find(
        button => button.textContent === 'Previous'
      );
      act(() => {
        previous?.dispatchEvent(new window.Event('click', { bubbles: true }));
      });
      expect(formats.project).toBe(6);
    } finally {
      nowSpy.mockRestore();
      unmount();
    }
  });

  it('trims the formatted-row cache when pageSize shrinks capacity', async () => {
    const formats = { project: 0 };
    const columns: UsageTableColumn[] = [
      {
        key: 'project',
        label: 'Project',
        render: value => {
          formats.project += 1;
          return String(value);
        },
      },
    ];
    const { render, unmount } = await mountTable({
      data: makeRows(1_000),
      columns,
      pageSize: 1_000,
    });
    try {
      expect(formats.project).toBe(1_000);

      await render({ pageSize: 100 });
      expect(formats.project).toBe(1_000);

      await render({ pageSize: 1_000 });
      expect(formats.project).toBe(1_500);
    } finally {
      unmount();
    }
  });

  it('resets to page 0 and invalidates cached cells when data reference changes', async () => {
    const formats = { project: 0 };
    const columns: UsageTableColumn[] = [
      {
        key: 'project',
        label: 'Project',
        render: value => {
          formats.project += 1;
          return String(value);
        },
      },
    ];
    const rows = makeRows(3);
    const { container, window, render, unmount } = await mountTable({
      data: rows,
      columns,
      pageSize: 2,
    });
    try {
      expect(formats.project).toBe(2);
      const next = Array.from(container.querySelectorAll('button')).find(
        button => button.textContent === 'Next'
      );
      act(() => {
        next?.dispatchEvent(new window.Event('click', { bubbles: true }));
      });
      expect(container.textContent).toContain('Page 2 of 2');

      const nextRows = [
        { id: 'new-1', project: 'Fresh 1', cost: 1 },
        { id: 'new-2', project: 'Fresh 2', cost: 2 },
        { id: 'new-3', project: 'Fresh 3', cost: 3 },
      ];
      await render({ data: nextRows });

      expect(container.textContent).toContain('Page 1 of 2');
      expect(container.querySelector('tbody td')?.textContent).toBe('Fresh 1');
      expect(formats.project).toBe(5);
    } finally {
      unmount();
    }
  });
});

describe('UsageTableBase sorting work and cache behavior', () => {
  async function mount(
    props: Partial<React.ComponentProps<typeof UsageTableBase>> & {
      data: UsageTableRow[];
      columns: UsageTableColumn[];
    }
  ) {
    const dom = installDom();
    const root = createRoot(dom.container);
    const baseProps = { title: 'Usage', ...props };
    const render = async (nextProps?: Partial<React.ComponentProps<typeof UsageTableBase>>) => {
      await act(async () => {
        root.render(createElement(UsageTableBase, { ...baseProps, ...nextProps }));
      });
    };
    await render();
    return {
      ...dom,
      root,
      render,
      unmount: () => {
        act(() => root.unmount());
        dom.cleanup();
      },
    };
  }

  it('sorts the full dataset before paginating and resets to page 0 on sort toggle', async () => {
    const data = Array.from({ length: 5 }, (_, index) => ({
      id: `id-${index}`,
      project: `Project ${index}`,
      cost: index,
    }));
    const { container, window, unmount } = await mount({
      data,
      columns: COLUMNS,
      sortable: true,
      pageSize: 2,
    });
    try {
      const next = Array.from(container.querySelectorAll('button')).find(
        button => button.textContent === 'Next'
      );
      act(() => {
        next?.dispatchEvent(new window.Event('click', { bubbles: true }));
      });
      expect(container.textContent).toContain('Page 2 of 3');

      const costHeader = container.querySelectorAll('th')[1];
      act(() => {
        costHeader
          ?.querySelector('button')
          ?.dispatchEvent(new window.Event('click', { bubbles: true }));
      });

      expect(container.textContent).toContain('Page 1 of 3');
      expect(container.querySelectorAll('tbody tr')).toHaveLength(2);
      const firstPage = Array.from(container.querySelectorAll('tbody tr')).map(
        row => row.querySelectorAll('td')[1]?.textContent
      );
      expect(firstPage).toEqual(['4', '3']);

      const nextAgain = Array.from(container.querySelectorAll('button')).find(
        button => button.textContent === 'Next'
      );
      act(() => {
        nextAgain?.dispatchEvent(new window.Event('click', { bubbles: true }));
      });
      const secondPage = Array.from(container.querySelectorAll('tbody tr')).map(
        row => row.querySelectorAll('td')[1]?.textContent
      );
      expect(secondPage).toEqual(['2', '1']);
    } finally {
      unmount();
    }
  });

  it('computes sort keys once per row and does no extra work when toggling direction', async () => {
    const accessorCalls = { count: 0 };
    const columns: UsageTableColumn[] = [
      {
        key: 'cost',
        label: 'Cost',
        sortAccessor: row => {
          accessorCalls.count += 1;
          return row.cost as number;
        },
      },
    ];
    const data = Array.from({ length: 6 }, (_, index) => ({
      id: `id-${index}`,
      cost: index,
    }));
    const { container, window, unmount } = await mount({
      data,
      columns,
      sortable: true,
    });
    try {
      expect(accessorCalls.count).toBe(0);
      const header = container.querySelector('th');
      act(() => {
        header
          ?.querySelector('button')
          ?.dispatchEvent(new window.Event('click', { bubbles: true }));
      });
      expect(accessorCalls.count).toBe(6);
      expect(container.querySelector('tbody td')?.textContent).toBe('5');

      act(() => {
        header
          ?.querySelector('button')
          ?.dispatchEvent(new window.Event('click', { bubbles: true }));
      });
      expect(accessorCalls.count).toBe(6);
      expect(container.querySelector('tbody td')?.textContent).toBe('0');

      act(() => {
        header
          ?.querySelector('button')
          ?.dispatchEvent(new window.Event('click', { bubbles: true }));
      });
      expect(accessorCalls.count).toBe(6);
      expect(container.querySelector('tbody td')?.textContent).toBe('0');
    } finally {
      unmount();
    }
  });

  it('keeps null and undefined values last and ties stable in both directions', async () => {
    const data = [
      { id: 'a', label: 'a', rank: 2 },
      { id: 'b', label: 'b', rank: null },
      { id: 'c', label: 'c', rank: 1 },
      { id: 'd', label: 'd', rank: 2 },
      { id: 'e', label: 'e', rank: undefined },
      { id: 'f', label: 'f', rank: 1 },
    ];
    const columns: UsageTableColumn[] = [
      { key: 'label', label: 'Label' },
      {
        key: 'rank',
        label: 'Rank',
        sortAccessor: row => row.rank as number | null | undefined,
      },
    ];
    const { container, window, unmount } = await mount({
      data,
      columns,
      sortable: true,
    });
    try {
      const header = container.querySelectorAll('th')[1];
      const readLabels = () =>
        Array.from(container.querySelectorAll('tbody tr')).map(
          row => row.querySelectorAll('td')[0]?.textContent
        );

      act(() => {
        header
          ?.querySelector('button')
          ?.dispatchEvent(new window.Event('click', { bubbles: true }));
      });
      expect(readLabels()).toEqual(['a', 'd', 'c', 'f', 'b', 'e']);

      act(() => {
        header
          ?.querySelector('button')
          ?.dispatchEvent(new window.Event('click', { bubbles: true }));
      });
      expect(readLabels()).toEqual(['c', 'f', 'a', 'd', 'b', 'e']);
    } finally {
      unmount();
    }
  });

  it('uses original row indices for formatting cache and keys without relying on ids', async () => {
    const columns: UsageTableColumn[] = [
      {
        key: 'project',
        label: 'Project',
        render: value => `formatted:${String(value)}`,
      },
      { key: 'cost', label: 'Cost' },
    ];
    const data = [
      { project: 'Alpha', cost: 2 },
      { project: 'Beta', cost: 1 },
      { project: 'Gamma', cost: 3 },
    ];
    const { container, window, unmount } = await mount({
      data,
      columns,
      sortable: true,
    });
    try {
      const header = container.querySelectorAll('th')[1];
      act(() => {
        header
          ?.querySelector('button')
          ?.dispatchEvent(new window.Event('click', { bubbles: true }));
      });
      expect(
        Array.from(container.querySelectorAll('tbody tr')).map(
          row => row.querySelector('td')?.textContent
        )
      ).toEqual(['formatted:Gamma', 'formatted:Alpha', 'formatted:Beta']);
    } finally {
      unmount();
    }
  });

  it('does zero formatter work on reorder and unrelated re-renders', async () => {
    const calls = { project: 0, cost: 0 };
    const columns: UsageTableColumn[] = [
      {
        key: 'project',
        label: 'Project',
        render: value => {
          calls.project += 1;
          return String(value);
        },
      },
      {
        key: 'cost',
        label: 'Cost',
        render: value => {
          calls.cost += 1;
          return String(value);
        },
      },
    ];
    const data = [
      { id: 'a', project: 'Alpha', cost: 3 },
      { id: 'b', project: 'Beta', cost: 1 },
      { id: 'c', project: 'Gamma', cost: 2 },
    ];
    const { container, window, render, unmount } = await mount({
      data,
      columns,
      sortable: true,
      description: 'Initial description',
      headerActions: createElement('span', null, 'actions'),
    });
    try {
      expect(calls).toEqual({ project: 3, cost: 3 });

      const header = container.querySelectorAll('th')[1];
      act(() => {
        header
          ?.querySelector('button')
          ?.dispatchEvent(new window.Event('click', { bubbles: true }));
      });
      expect(calls).toEqual({ project: 3, cost: 3 });

      act(() => {
        header
          ?.querySelector('button')
          ?.dispatchEvent(new window.Event('click', { bubbles: true }));
      });
      expect(calls).toEqual({ project: 3, cost: 3 });

      const region = container.querySelector('[role="region"]');
      if (!region) throw new Error('Expected scroll region');
      stubWidths(region, { scrollWidth: 900, clientWidth: 320 });
      act(() => {
        window.dispatchEvent(new window.Event('resize'));
      });
      expect(container.textContent).toContain('Scroll horizontally to see all columns.');
      expect(calls).toEqual({ project: 3, cost: 3 });

      await render({
        title: 'Renamed usage',
        description: 'Updated description',
        headerActions: createElement('span', null, 'new actions'),
        footer: createElement('div', null, 'footer'),
      });
      expect(calls).toEqual({ project: 3, cost: 3 });
    } finally {
      unmount();
    }
  });

  it('does not seed the row cache from an uncommitted StrictMode render', async () => {
    const calls = { project: 0 };
    const columns: UsageTableColumn[] = [
      {
        key: 'project',
        label: 'Project',
        render: value => {
          calls.project += 1;
          return String(value);
        },
      },
    ];
    const firstData = [
      { id: 'a', project: 'Alpha', cost: 1 },
      { id: 'b', project: 'Beta', cost: 2 },
    ];
    const secondData = [
      { id: 'c', project: 'Gamma', cost: 3 },
      { id: 'd', project: 'Delta', cost: 4 },
    ];
    const dom = installDom();
    const root = createRoot(dom.container);
    const render = async (data: UsageTableRow[]) => {
      await act(async () => {
        root.render(
          createElement(
            React.StrictMode,
            null,
            createElement(UsageTableBase, { title: 'Usage', columns, data })
          )
        );
      });
    };
    try {
      await render(firstData);
      expect(calls.project).toBe(4);

      // StrictMode invokes the update render twice before commit. The first
      // invocation is discarded, so it must not populate the row cache and let
      // the second invocation skip the formatter.
      await render(secondData);
      expect(calls.project).toBe(8);
      expect(dom.container.querySelector('tbody td')?.textContent).toBe('Gamma');

      await render(firstData);
      expect(calls.project).toBe(12);
      expect(dom.container.querySelector('tbody td')?.textContent).toBe('Alpha');
    } finally {
      act(() => root.unmount());
      dom.cleanup();
    }
  });
});

describe('UsageTableBase observer lifecycle', () => {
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
    if (previousResizeObserver) {
      Object.defineProperty(globalThis, 'ResizeObserver', previousResizeObserver);
    } else {
      Reflect.deleteProperty(globalThis, 'ResizeObserver');
    }
  });

  it('keeps a single observer connected across sort, page, and data updates', async () => {
    const { window, document, cleanup } = installDom();
    const root = createRoot(document.getElementById('root') as HTMLElement);
    const firstData = [
      { id: 'a', project: 'Alpha', cost: 3 },
      { id: 'b', project: 'Beta', cost: 1 },
      { id: 'c', project: 'Gamma', cost: 2 },
    ];
    try {
      await act(async () => {
        root.render(
          createElement(UsageTableBase, {
            title: 'Usage',
            columns: COLUMNS,
            data: firstData,
            sortable: true,
            pageSize: 2,
          })
        );
      });
      expect(MockResizeObserver.instances).toHaveLength(1);
      const observer = MockResizeObserver.instances[0];

      const header = document.querySelectorAll('th')[1];
      act(() => {
        header
          ?.querySelector('button')
          ?.dispatchEvent(new window.Event('click', { bubbles: true }));
      });
      const next = Array.from(document.querySelectorAll('button')).find(
        button => button.textContent === 'Next'
      );
      act(() => {
        next?.dispatchEvent(new window.Event('click', { bubbles: true }));
      });
      await act(async () => {
        root.render(
          createElement(UsageTableBase, {
            title: 'Usage',
            columns: COLUMNS,
            data: [...firstData],
            sortable: true,
            pageSize: 2,
          })
        );
      });

      expect(MockResizeObserver.instances).toHaveLength(1);
      expect(observer?.disconnected).toBe(false);
    } finally {
      act(() => root.unmount());
      cleanup();
    }
  });
});
