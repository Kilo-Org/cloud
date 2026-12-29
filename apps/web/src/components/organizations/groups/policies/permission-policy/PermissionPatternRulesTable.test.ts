import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  PermissionPatternRulesTable as PermissionPatternRulesTableComponent,
  PermissionRuleSecondaryField,
} from './PermissionPatternRulesTable';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@/components/ui/select', () => {
  const SelectContext = React.createContext<{
    value: string;
    disabled?: boolean;
    onValueChange: (value: string) => void;
  } | null>(null);

  function Select({
    value,
    disabled,
    onValueChange,
    children,
  }: {
    value: string;
    disabled?: boolean;
    onValueChange: (value: string) => void;
    children?: React.ReactNode;
  }) {
    return createElement(
      SelectContext.Provider,
      { value: { value, disabled, onValueChange } },
      children
    );
  }

  const SelectTrigger = React.forwardRef<HTMLSelectElement, { id?: string; className?: string }>(
    function SelectTrigger({ id, className }, ref) {
      const select = React.useContext(SelectContext);
      if (!select) return null;
      return createElement('select', { ref, id, className, value: select.value });
    }
  );

  const Empty = () => null;
  return {
    Select,
    SelectContent: Empty,
    SelectItem: Empty,
    SelectTrigger,
    SelectValue: Empty,
  };
});

jest.mock('@/components/ui/dropdown-menu', () => {
  const PassThrough = ({ children }: { children?: React.ReactNode }) => children;
  return {
    DropdownMenu: PassThrough,
    DropdownMenuTrigger: PassThrough,
    DropdownMenuContent: PassThrough,
    DropdownMenuRadioGroup: PassThrough,
    DropdownMenuRadioItem: PassThrough,
  };
});

jest.mock('@/components/ui/popover', () => {
  const PassThrough = ({ children }: { children?: React.ReactNode }) => children;
  return {
    Popover: PassThrough,
    PopoverTrigger: PassThrough,
    PopoverContent: ({ children, className }: { children?: React.ReactNode; className?: string }) =>
      createElement('div', { className }, children),
  };
});

jest.mock('@/components/ui/tooltip', () => {
  const PassThrough = ({ children }: { children?: React.ReactNode }) => children;
  return { Tooltip: PassThrough, TooltipTrigger: PassThrough, TooltipContent: PassThrough };
});

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const requireHere = createRequire(__filename);
const linkedom = (() => {
  try {
    return requireHere('linkedom') as LinkedomModule;
  } catch {
    return requireHere(
      '../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
    ) as LinkedomModule;
  }
})();

type TestRule = { pattern: string; action: 'ask' | 'allow' | 'deny' };

const initialRules: TestRule[] = [
  { pattern: 'first', action: 'ask' },
  { pattern: 'second', action: 'ask' },
  { pattern: 'third', action: 'ask' },
];

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function installDom() {
  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const frames: FrameRequestCallback[] = [];
  let nextFrameId = 1;
  const frameIds = new Map<number, FrameRequestCallback>();
  let layoutReads = 0;
  let elementFromPointCalls = 0;
  let layoutOffsetY = 0;
  let layoutWidth = 400;
  let layoutHeight = 40;
  const originalGetBoundingClientRect = window.HTMLElement.prototype.getBoundingClientRect;
  window.HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect(
    this: HTMLElement
  ) {
    layoutReads += 1;
    const tag = this.tagName;
    if (tag === 'TABLE') {
      return makeRect(100, 50 + layoutOffsetY, layoutWidth, layoutHeight * 3 + 30);
    }
    const position = this.getAttribute?.('data-rule-position');
    if (tag === 'TR' && position !== null) {
      return makeRect(
        100,
        50 + layoutOffsetY + Number(position) * layoutHeight,
        layoutWidth,
        layoutHeight
      );
    }
    if (this.hasAttribute?.('data-reorder-handle')) {
      const row = this.closest?.('tr');
      const rowPosition = Number(row?.getAttribute('data-rule-position') ?? 0);
      return makeRect(80, 50 + layoutOffsetY + rowPosition * layoutHeight + 10, 20, 20);
    }
    if (tag === 'TD') return makeRect(100, 0, layoutWidth / 4, layoutHeight);
    return makeRect(0, 0, 0, 0);
  };
  const elementFromPoint = () => {
    elementFromPointCalls += 1;
    return null;
  };
  Object.defineProperty(document, 'elementFromPoint', {
    configurable: true,
    writable: true,
    value: elementFromPoint,
  });
  const requestAnimationFrame = (callback: FrameRequestCallback) => {
    const id = nextFrameId++;
    frameIds.set(id, callback);
    frames.push(callback);
    return id;
  };
  const cancelAnimationFrame = (id: number) => {
    const callback = frameIds.get(id);
    frameIds.delete(id);
    if (callback) {
      const index = frames.indexOf(callback);
      if (index >= 0) frames.splice(index, 1);
    }
  };
  const installed = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLSelectElement: window.HTMLSelectElement,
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
    requestAnimationFrame,
    cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  for (const [name, value] of Object.entries(installed)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  document.oninput = null;
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    document,
    container: container as HTMLElement,
    frames,
    layoutReads: () => layoutReads,
    resetLayoutReads: () => {
      layoutReads = 0;
    },
    setLayoutOffsetY: (offsetY: number) => {
      layoutOffsetY = offsetY;
    },
    setLayoutSize: (width: number, height: number) => {
      layoutWidth = width;
      layoutHeight = height;
    },
    elementFromPointCalls: () => elementFromPointCalls,
    flushFrames: () => {
      const pending = frames.splice(0);
      frameIds.clear();
      act(() => {
        for (const callback of pending) callback(Date.now());
      });
    },
    cleanup: () => {
      window.HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

type Mounted = { root?: Root; cleanup: () => void };

let PermissionPatternRulesTable!: typeof PermissionPatternRulesTableComponent;
let mounted: Mounted | undefined;

beforeAll(async () => {
  ({ PermissionPatternRulesTable } = await import('./PermissionPatternRulesTable'));
});

function mountTable(
  secondaryField?: PermissionRuleSecondaryField<TestRule>,
  onOrderSpy?: (order: TestRule[]) => void
) {
  const dom = installDom();
  const entry: Mounted = {
    cleanup: () => {
      if (entry.root) act(() => entry.root?.unmount());
      dom.cleanup();
    },
  };
  mounted = entry;

  function Harness() {
    const [rules, setRules] = useState<TestRule[]>(initialRules);
    const [order, setOrder] = useState<TestRule[]>(initialRules);
    const rows = rules.map((rule, index) => ({ rule, os: 'all' as const, index }));
    return createElement(PermissionPatternRulesTable<TestRule>, {
      name: 'Test',
      noun: 'rule',
      createRule: () => ({ pattern: '', action: 'ask' as const }),
      secondaryField,
      rules: rows,
      order,
      filter: 'all',
      disabled: false,
      children: null,
      onChange: (_os, nextRules) => setRules(nextRules),
      onOrderChange: next => {
        onOrderSpy?.(next);
        setOrder(next);
      },
      onMoveScope: () => undefined,
    });
  }

  act(() => {
    entry.root = createRoot(dom.container);
    entry.root.render(createElement(Harness));
  });
  const rerender = () => {
    act(() => entry.root?.render(createElement(Harness)));
  };
  return { ...dom, rerender };
}

function reactProps<Props>(element: Element): Props {
  const key = Object.keys(element).find(name => name.startsWith('__reactProps$'));
  if (!key) throw new Error('React element props missing');
  return (element as unknown as Record<string, unknown>)[key] as Props;
}

function byLabel<T extends Element>(container: HTMLElement, label: string): T {
  const element = container.querySelector<T>(`[aria-label="${label}"]`);
  if (!element) throw new Error(`Element missing: ${label}`);
  return element;
}

function prepareHandle(handle: HTMLButtonElement) {
  const focus = jest.fn();
  const setPointerCapture = jest.fn();
  const releasePointerCapture = jest.fn();
  const target = handle as unknown as Record<string, unknown>;
  target.focus = focus;
  target.setPointerCapture = setPointerCapture;
  target.releasePointerCapture = releasePointerCapture;
  return { focus, setPointerCapture, releasePointerCapture };
}

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
  jest.clearAllMocks();
});

describe('PermissionPatternRulesTable', () => {
  it('caches layout bounds at drag start and updates the overlay through a coalesced frame', () => {
    const renderSecondary = jest.fn(({ rule }: { rule: TestRule }) =>
      createElement('span', null, rule.pattern)
    );
    const secondaryField: PermissionRuleSecondaryField<TestRule> = {
      label: 'Note',
      placeholder: '',
      value: () => '',
      update: rule => rule,
      render: renderSecondary,
    };
    const orderChanges: TestRule[][] = [];
    const dom = mountTable(secondaryField, order => orderChanges.push(order));
    renderSecondary.mockClear();

    const handle = byLabel<HTMLButtonElement>(dom.container, 'Reorder pattern 1 for Test');
    const handleStubs = prepareHandle(handle);
    const handleProps = reactProps<{
      onPointerDown: (event: unknown) => void;
      onPointerMove: (event: unknown) => void;
      onPointerUp: (event: unknown) => void;
    }>(handle);

    act(() => {
      handleProps.onPointerDown({
        isPrimary: true,
        button: 0,
        pointerId: 1,
        clientX: 300,
        clientY: 70,
        currentTarget: handle,
      });
    });
    expect(handleStubs.setPointerCapture).toHaveBeenCalledWith(1);

    dom.resetLayoutReads();
    act(() => {
      handleProps.onPointerMove({ pointerId: 1, clientX: 300, clientY: 78 });
      handleProps.onPointerMove({ pointerId: 1, clientX: 300, clientY: 110 });
    });
    expect(dom.frames).toHaveLength(1);
    expect(dom.layoutReads()).toBe(0);
    expect(dom.elementFromPointCalls()).toBe(0);

    dom.flushFrames();
    const overlay = dom.document.body.querySelector<HTMLElement>('[data-rule-drag-overlay]');
    if (!overlay) throw new Error('Drag overlay missing');
    expect(overlay.style.transform).toBe('translate3d(100px, 90px, 0)');
    expect(renderSecondary.mock.calls.map(([options]) => options.rule.pattern)).toEqual([
      'second',
      'first',
    ]);
    expect(dom.layoutReads()).toBe(0);
    expect(dom.elementFromPointCalls()).toBe(0);

    renderSecondary.mockClear();
    act(() => {
      handleProps.onPointerMove({ pointerId: 1, clientX: 300, clientY: 118 });
    });
    expect(dom.frames).toHaveLength(1);
    dom.flushFrames();
    expect(overlay.style.transform).toBe('translate3d(100px, 98px, 0)');
    expect(renderSecondary).not.toHaveBeenCalled();
    expect(orderChanges).toHaveLength(0);

    act(() => {
      handleProps.onPointerUp({ pointerId: 1, clientX: 300, clientY: 118, currentTarget: handle });
    });
    expect(orderChanges.at(-1)?.map(rule => rule.pattern)).toEqual(['second', 'first', 'third']);
    expect(dom.document.body.querySelector('[data-rule-drag-overlay]')).toBeNull();
  });

  it('cancels a pending drag frame and clears drag state on unmount', () => {
    const dom = mountTable();
    const handle = byLabel<HTMLButtonElement>(dom.container, 'Reorder pattern 1 for Test');
    prepareHandle(handle);
    const handleProps = reactProps<{
      onPointerDown: (event: unknown) => void;
      onPointerMove: (event: unknown) => void;
    }>(handle);

    act(() => {
      handleProps.onPointerDown({
        isPrimary: true,
        button: 0,
        pointerId: 1,
        clientX: 300,
        clientY: 70,
        currentTarget: handle,
      });
      handleProps.onPointerMove({ pointerId: 1, clientX: 300, clientY: 110 });
    });
    expect(dom.frames).toHaveLength(1);

    act(() => {
      mounted?.root?.unmount();
      if (mounted) mounted.root = undefined;
    });
    expect(dom.frames).toHaveLength(0);
    expect(() => dom.flushFrames()).not.toThrow();
    expect(dom.document.body.querySelector('[data-rule-drag-overlay]')).toBeNull();
  });

  it('refreshes cached row bounds when the viewport scrolls during a drag', () => {
    const orderChanges: TestRule[][] = [];
    const dom = mountTable(undefined, order => orderChanges.push(order));
    const handle = byLabel<HTMLButtonElement>(dom.container, 'Reorder pattern 1 for Test');
    prepareHandle(handle);
    const handleProps = reactProps<{
      onPointerDown: (event: unknown) => void;
      onPointerMove: (event: unknown) => void;
      onPointerUp: (event: unknown) => void;
    }>(handle);

    act(() => {
      handleProps.onPointerDown({
        isPrimary: true,
        button: 0,
        pointerId: 1,
        clientX: 300,
        clientY: 70,
        currentTarget: handle,
      });
    });
    dom.setLayoutOffsetY(-40);
    const view = dom.container.ownerDocument.defaultView ?? window;
    act(() => {
      view.dispatchEvent(new Event('scroll'));
    });
    act(() => {
      handleProps.onPointerMove({ pointerId: 1, clientX: 300, clientY: 110 });
      handleProps.onPointerUp({ pointerId: 1, clientX: 300, clientY: 110, currentTarget: handle });
    });
    dom.flushFrames();
    expect(orderChanges.at(-1)?.map(rule => rule.pattern)).toEqual(['second', 'third', 'first']);
  });

  it('keeps the drag overlay anchored to the pointer across scroll and re-render', () => {
    const dom = mountTable();
    const handle = byLabel<HTMLButtonElement>(dom.container, 'Reorder pattern 1 for Test');
    prepareHandle(handle);
    const handleProps = reactProps<{
      onPointerDown: (event: unknown) => void;
      onPointerMove: (event: unknown) => void;
    }>(handle);

    act(() => {
      handleProps.onPointerDown({
        isPrimary: true,
        button: 0,
        pointerId: 1,
        clientX: 300,
        clientY: 70,
        currentTarget: handle,
      });
      handleProps.onPointerMove({ pointerId: 1, clientX: 300, clientY: 110 });
    });
    dom.flushFrames();
    const overlay = dom.document.body.querySelector<HTMLElement>('[data-rule-drag-overlay]');
    if (!overlay) throw new Error('Drag overlay missing');
    expect(overlay.style.transform).toBe('translate3d(100px, 90px, 0)');

    dom.setLayoutOffsetY(-10);
    const view = dom.container.ownerDocument.defaultView ?? window;
    act(() => {
      view.dispatchEvent(new Event('scroll'));
    });
    dom.flushFrames();
    expect(overlay.style.transform).toBe('translate3d(100px, 90px, 0)');

    dom.rerender();
    const rerendered = dom.document.body.querySelector<HTMLElement>('[data-rule-drag-overlay]');
    if (!rerendered) throw new Error('Drag overlay missing');
    expect(rerendered.style.transform).toBe('translate3d(100px, 90px, 0)');
  });

  it('updates the drag overlay size when the viewport resizes mid-drag', () => {
    const dom = mountTable();
    const handle = byLabel<HTMLButtonElement>(dom.container, 'Reorder pattern 1 for Test');
    prepareHandle(handle);
    const handleProps = reactProps<{
      onPointerDown: (event: unknown) => void;
      onPointerMove: (event: unknown) => void;
    }>(handle);

    act(() => {
      handleProps.onPointerDown({
        isPrimary: true,
        button: 0,
        pointerId: 1,
        clientX: 300,
        clientY: 70,
        currentTarget: handle,
      });
      handleProps.onPointerMove({ pointerId: 1, clientX: 300, clientY: 110 });
    });
    dom.flushFrames();
    const overlay = dom.document.body.querySelector<HTMLElement>('[data-rule-drag-overlay]');
    if (!overlay) throw new Error('Drag overlay missing');
    expect(overlay.style.width).toBe('400px');
    expect(overlay.style.height).toBe('40px');
    const initialColumns = overlay.style.gridTemplateColumns;
    expect(initialColumns).toContain('100px');

    dom.setLayoutSize(500, 50);
    const view = dom.container.ownerDocument.defaultView ?? window;
    act(() => {
      view.dispatchEvent(new Event('resize'));
    });
    dom.flushFrames();
    expect(overlay.style.width).toBe('500px');
    expect(overlay.style.height).toBe('50px');
    expect(overlay.style.gridTemplateColumns).not.toBe(initialColumns);
    expect(overlay.style.gridTemplateColumns).toContain('125px');

    dom.rerender();
    const rerendered = dom.document.body.querySelector<HTMLElement>('[data-rule-drag-overlay]');
    if (!rerendered) throw new Error('Drag overlay missing');
    expect(rerendered.style.width).toBe('500px');
    expect(rerendered.style.height).toBe('50px');
    expect(rerendered.style.gridTemplateColumns).toContain('125px');
  });

  it('coalesces a scroll and resize burst into one layout scan and frame', () => {
    const renderSecondary = jest.fn(({ rule }: { rule: TestRule }) =>
      createElement('span', null, rule.pattern)
    );
    const secondaryField: PermissionRuleSecondaryField<TestRule> = {
      label: 'Note',
      placeholder: '',
      value: () => '',
      update: rule => rule,
      render: renderSecondary,
    };
    const dom = mountTable(secondaryField);
    const handle = byLabel<HTMLButtonElement>(dom.container, 'Reorder pattern 1 for Test');
    prepareHandle(handle);
    const handleProps = reactProps<{
      onPointerDown: (event: unknown) => void;
      onPointerMove: (event: unknown) => void;
    }>(handle);
    renderSecondary.mockClear();

    act(() => {
      handleProps.onPointerDown({
        isPrimary: true,
        button: 0,
        pointerId: 1,
        clientX: 300,
        clientY: 70,
        currentTarget: handle,
      });
    });
    dom.resetLayoutReads();
    const view = dom.container.ownerDocument.defaultView ?? window;
    act(() => {
      view.dispatchEvent(new Event('scroll'));
      view.dispatchEvent(new Event('resize'));
      handleProps.onPointerMove({ pointerId: 1, clientX: 300, clientY: 110 });
      view.dispatchEvent(new Event('scroll'));
      view.dispatchEvent(new Event('resize'));
    });
    expect(dom.frames).toHaveLength(1);
    expect(dom.layoutReads()).toBe(0);
    expect(dom.elementFromPointCalls()).toBe(0);

    const rows = dom.container.querySelectorAll('tr[data-rule-position]');
    const cells = rows[0]?.children.length ?? 0;
    dom.flushFrames();
    expect(dom.layoutReads()).toBe(2 + cells + rows.length);
    expect(renderSecondary.mock.calls.map(([options]) => options.rule.pattern)).toEqual([
      'second',
      'first',
    ]);
  });

  it('reuses the row rect measured during the row-bounds scan', () => {
    const dom = mountTable();
    const handle = byLabel<HTMLButtonElement>(dom.container, 'Reorder pattern 1 for Test');
    prepareHandle(handle);
    const handleProps = reactProps<{
      onPointerDown: (event: unknown) => void;
    }>(handle);
    const rows = dom.container.querySelectorAll('tr[data-rule-position]');
    const cells = rows[0]?.children.length ?? 0;

    dom.resetLayoutReads();
    act(() => {
      handleProps.onPointerDown({
        isPrimary: true,
        button: 0,
        pointerId: 1,
        clientX: 300,
        clientY: 70,
        currentTarget: handle,
      });
    });
    expect(dom.layoutReads()).toBe(2 + cells + rows.length);
  });

  it('refreshes dirty bounds once when dropping before the scheduled frame flushes', () => {
    const orderChanges: TestRule[][] = [];
    const dom = mountTable(undefined, order => orderChanges.push(order));
    const handle = byLabel<HTMLButtonElement>(dom.container, 'Reorder pattern 1 for Test');
    prepareHandle(handle);
    const handleProps = reactProps<{
      onPointerDown: (event: unknown) => void;
      onPointerMove: (event: unknown) => void;
      onPointerUp: (event: unknown) => void;
    }>(handle);

    act(() => {
      handleProps.onPointerDown({
        isPrimary: true,
        button: 0,
        pointerId: 1,
        clientX: 300,
        clientY: 70,
        currentTarget: handle,
      });
    });
    dom.setLayoutOffsetY(-40);
    const view = dom.container.ownerDocument.defaultView ?? window;
    act(() => {
      view.dispatchEvent(new Event('scroll'));
      handleProps.onPointerMove({ pointerId: 1, clientX: 300, clientY: 110 });
    });
    expect(dom.frames).toHaveLength(1);

    const rows = dom.container.querySelectorAll('tr[data-rule-position]');
    const cells = rows[0]?.children.length ?? 0;
    dom.resetLayoutReads();
    act(() => {
      handleProps.onPointerUp({ pointerId: 1, clientX: 300, clientY: 110, currentTarget: handle });
    });
    expect(dom.layoutReads()).toBe(2 + cells + rows.length);
    expect(dom.frames).toHaveLength(1);
    expect(() => dom.flushFrames()).not.toThrow();
    expect(orderChanges.at(-1)?.map(rule => rule.pattern)).toEqual(['second', 'third', 'first']);
  });

  it('refreshes a queued drag frame destination when the viewport scrolls before it flushes', () => {
    const renderSecondary = jest.fn(({ rule }: { rule: TestRule }) =>
      createElement('span', null, rule.pattern)
    );
    const secondaryField: PermissionRuleSecondaryField<TestRule> = {
      label: 'Note',
      placeholder: '',
      value: () => '',
      update: rule => rule,
      render: renderSecondary,
    };
    const dom = mountTable(secondaryField);
    const handle = byLabel<HTMLButtonElement>(dom.container, 'Reorder pattern 1 for Test');
    prepareHandle(handle);
    const handleProps = reactProps<{
      onPointerDown: (event: unknown) => void;
      onPointerMove: (event: unknown) => void;
    }>(handle);
    renderSecondary.mockClear();

    act(() => {
      handleProps.onPointerDown({
        isPrimary: true,
        button: 0,
        pointerId: 1,
        clientX: 300,
        clientY: 70,
        currentTarget: handle,
      });
      handleProps.onPointerMove({ pointerId: 1, clientX: 300, clientY: 110 });
    });
    expect(dom.frames).toHaveLength(1);

    dom.setLayoutOffsetY(-40);
    const view = dom.container.ownerDocument.defaultView ?? window;
    act(() => {
      view.dispatchEvent(new Event('scroll'));
    });
    dom.flushFrames();

    const overlay = dom.document.body.querySelector<HTMLElement>('[data-rule-drag-overlay]');
    if (!overlay) throw new Error('Drag overlay missing');
    expect(overlay.style.transform).toBe('translate3d(100px, 90px, 0)');
    expect(renderSecondary.mock.calls.map(([options]) => options.rule.pattern)).toEqual([
      'second',
      'third',
      'first',
    ]);
  });

  it('preserves keyboard reordering and Escape drag cancellation', () => {
    const orderChanges: TestRule[][] = [];
    const dom = mountTable(undefined, order => orderChanges.push(order));
    const handle = byLabel<HTMLButtonElement>(dom.container, 'Reorder pattern 1 for Test');
    const handleStubs = prepareHandle(handle);
    const handleProps = reactProps<{
      onPointerDown: (event: unknown) => void;
      onPointerMove: (event: unknown) => void;
      onKeyDown: (event: unknown) => void;
    }>(handle);

    act(() => {
      handleProps.onKeyDown({
        key: 'ArrowDown',
        preventDefault: jest.fn(),
        currentTarget: handle,
      });
    });
    expect(orderChanges.at(-1)?.map(rule => rule.pattern)).toEqual(['second', 'first', 'third']);

    const movedHandle = byLabel<HTMLButtonElement>(dom.container, 'Reorder pattern 1 for Test');
    const movedProps = reactProps<{
      onPointerDown: (event: unknown) => void;
      onPointerMove: (event: unknown) => void;
      onKeyDown: (event: unknown) => void;
    }>(movedHandle);
    const movedStubs = prepareHandle(movedHandle);
    act(() => {
      movedProps.onPointerDown({
        isPrimary: true,
        button: 0,
        pointerId: 2,
        clientX: 300,
        clientY: 70,
        currentTarget: movedHandle,
      });
      movedProps.onPointerMove({ pointerId: 2, clientX: 300, clientY: 110 });
    });
    dom.flushFrames();
    expect(dom.document.body.querySelector('[data-rule-drag-overlay]')).not.toBeNull();
    act(() => {
      movedProps.onKeyDown({
        key: 'Escape',
        preventDefault: jest.fn(),
        currentTarget: movedHandle,
      });
    });
    expect(dom.document.body.querySelector('[data-rule-drag-overlay]')).toBeNull();
    expect(movedStubs.releasePointerCapture).toHaveBeenCalledWith(2);
    expect(handleStubs.focus).toBeDefined();
  });

  it('does not re-render untouched rows when one rule pattern changes', () => {
    const renderSecondary = jest.fn(({ rule }: { rule: TestRule }) =>
      createElement('span', null, rule.pattern)
    );
    const secondaryField: PermissionRuleSecondaryField<TestRule> = {
      label: 'Note',
      placeholder: '',
      value: () => '',
      update: rule => rule,
      render: renderSecondary,
    };
    const dom = mountTable(secondaryField);
    renderSecondary.mockClear();

    const input = byLabel<HTMLInputElement>(dom.container, 'Pattern 1 for Test');
    const props = reactProps<{
      onChange: (event: { target: { value: string } }) => void;
    }>(input);
    act(() => {
      props.onChange({ target: { value: 'first-edited' } });
    });

    expect(renderSecondary.mock.calls.map(([options]) => options.rule.pattern)).toEqual([
      'first-edited',
    ]);
    expect(
      Array.from(
        dom.container.querySelectorAll<HTMLInputElement>('input[aria-label^="Pattern"]')
      ).map(element => element.value)
    ).toEqual(['first-edited', 'second', 'third']);
  });

  it('keeps untouched rows operable after editing another row', () => {
    const orderChanges: TestRule[][] = [];
    const dom = mountTable(undefined, order => orderChanges.push(order));
    const handle = byLabel<HTMLButtonElement>(dom.container, 'Reorder pattern 2 for Test');
    prepareHandle(handle);
    const handleProps = reactProps<{
      onKeyDown: (event: unknown) => void;
    }>(handle);

    const input = byLabel<HTMLInputElement>(dom.container, 'Pattern 1 for Test');
    const inputProps = reactProps<{
      onChange: (event: { target: { value: string } }) => void;
    }>(input);
    act(() => {
      inputProps.onChange({ target: { value: 'first-edited' } });
    });

    act(() => {
      handleProps.onKeyDown({
        key: 'ArrowUp',
        preventDefault: jest.fn(),
        currentTarget: handle,
      });
    });
    expect(orderChanges.at(-1)?.map(rule => rule.pattern)).toEqual([
      'second',
      'first-edited',
      'third',
    ]);

    mounted?.cleanup();
    mounted = undefined;
    orderChanges.length = 0;
    const deleteDom = mountTable(undefined, order => orderChanges.push(order));
    const editInput = byLabel<HTMLInputElement>(deleteDom.container, 'Pattern 1 for Test');
    const editProps = reactProps<{
      onChange: (event: { target: { value: string } }) => void;
    }>(editInput);
    act(() => {
      editProps.onChange({ target: { value: 'first-edited' } });
    });
    const deleteButton = byLabel<HTMLButtonElement>(
      deleteDom.container,
      'Delete pattern 2 for Test'
    );
    const deleteProps = reactProps<{ onClick: () => void }>(deleteButton);
    act(() => {
      deleteProps.onClick();
    });
    expect(orderChanges.at(-1)?.map(rule => rule.pattern)).toEqual(['first-edited', 'third']);
  });
});
