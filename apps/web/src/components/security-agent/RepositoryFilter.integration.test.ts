import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act } from 'react';
import type * as ReactDOMClient from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type * as RepositoryFilterModule from './RepositoryFilter';

Object.assign(globalThis, { React });

type LinkedomModule = {
  parseHTML: (
    html: string,
    options?: { location?: URL }
  ) => {
    window: Record<string, unknown> & {
      Event: typeof Event;
      HTMLElement: typeof HTMLElement;
      Element: typeof Element;
      Node: typeof Node;
    };
    document: Document;
  };
};

type WindowWithEvent = Window & {
  Event: typeof Event;
  HTMLInputElement?: { prototype: HTMLInputElement };
  KeyboardEvent: typeof KeyboardEvent;
};

type FrameRequestCallback = (time: number) => void;

function makeRepositories(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    fullName: `org-${index}/repo-${index}`,
    name: `repo-${index}`,
    private: index % 2 === 0,
  }));
}

function installDom() {
  const requireFromHere = createRequire(__filename);
  const { window, document } = (requireFromHere('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  if (!window.location) {
    Object.defineProperty(window, 'location', {
      value: { protocol: 'http:' },
      configurable: true,
    });
  }
  Object.defineProperty(document, 'oninput', {
    value: null,
    configurable: true,
    writable: true,
  });

  const ResizeObserverStub = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const MouseEventStub = class extends window.Event {
    clientX = 0;
    clientY = 0;
    button = 0;
    buttons = 0;
    relatedTarget: EventTarget | null = null;
    constructor(type: string, init: Record<string, unknown> = {}) {
      super(type, init);
      Object.assign(this, init);
    }
  };
  const KeyboardEventStub = class extends MouseEventStub {
    key = '';
    code = '';
    keyCode = 0;
    which = 0;
    altKey = false;
    ctrlKey = false;
    metaKey = false;
    shiftKey = false;
    isComposing = false;
    constructor(type: string, init: Record<string, unknown> = {}) {
      super(type, init);
      Object.assign(this, init);
    }
  };
  const PointerEventStub = class extends MouseEventStub {};
  const NodeFilterStub = {
    SHOW_ELEMENT: 1,
    FILTER_ACCEPT: 1,
    FILTER_SKIP: 3,
  };
  if (!window.getComputedStyle) {
    window.getComputedStyle = globalThis.getComputedStyle;
  }
  const scrollIntoView = jest.fn();
  let activeElement: Element = document.body;
  const setActiveElement = (element: Element) => {
    activeElement = element;
  };
  Object.defineProperty(document, 'activeElement', {
    get: () => activeElement,
    configurable: true,
  });
  window.HTMLElement.prototype.focus = function focus(this: HTMLElement) {
    setActiveElement(this);
  };
  window.HTMLElement.prototype.blur = function blur() {
    setActiveElement(document.body);
  };
  Object.defineProperty(window.HTMLElement.prototype, 'tabIndex', {
    configurable: true,
    get(this: HTMLElement) {
      const attribute = this.getAttribute('tabindex');
      if (attribute !== null) return Number(attribute);
      return ['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'].includes(this.tagName) ? 0 : -1;
    },
    set(this: HTMLElement, value: number) {
      this.setAttribute('tabindex', String(value));
    },
  });

  const installed = {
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
    MouseEvent: MouseEventStub,
    KeyboardEvent: KeyboardEventStub,
    PointerEvent: PointerEventStub,
    NodeFilter: NodeFilterStub,
    ResizeObserver: ResizeObserverStub,
    navigator: window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  for (const [name, value] of Object.entries(installed)) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  const originalScrollIntoView = window.HTMLElement.prototype.scrollIntoView;
  window.HTMLElement.prototype.scrollIntoView = scrollIntoView;
  const container = document.getElementById('root');
  if (!container) throw new Error('repository filter test root missing');
  const typedWindow = window as unknown as WindowWithEvent;
  typedWindow.KeyboardEvent = KeyboardEventStub as unknown as typeof KeyboardEvent;
  window.NodeFilter = NodeFilterStub;
  return {
    window: typedWindow,
    container: container as HTMLElement,
    document,
    scrollIntoView,
    cleanup: () => {
      window.HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

function installAnimationFrameQueue() {
  let nextId = 1;
  const callbacks = new Map<number, FrameRequestCallback>();
  const globals = globalThis as typeof globalThis & {
    requestAnimationFrame?: (callback: FrameRequestCallback) => number;
    cancelAnimationFrame?: (handle: number) => void;
  };
  const previousRequest = globals.requestAnimationFrame;
  const previousCancel = globals.cancelAnimationFrame;
  globals.requestAnimationFrame = callback => {
    const id = nextId++;
    callbacks.set(id, callback);
    return id;
  };
  globals.cancelAnimationFrame = id => {
    callbacks.delete(id);
  };
  return {
    flush: () => {
      const current = [...callbacks.entries()];
      callbacks.clear();
      for (const [, callback] of current) callback(0);
    },
    cleanup: () => {
      globals.requestAnimationFrame = previousRequest;
      globals.cancelAnimationFrame = previousCancel;
    },
  };
}

function repositoryItems(root: ParentNode) {
  return [...root.querySelectorAll('[cmdk-item][data-value]')].filter(
    item => item.getAttribute('data-value') !== '__all_repositories__'
  );
}

function dispatchKey(target: Element, key: string, window: WindowWithEvent) {
  target.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true }));
}

describe('RepositoryFilter with real cmdk and Radix primitives', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let container: HTMLElement;
  let document: Document;
  let window: WindowWithEvent;
  let frames: ReturnType<typeof installAnimationFrameQueue>;
  let scrollIntoView: jest.Mock;
  let RepositoryFilter: typeof RepositoryFilterModule.RepositoryFilter;
  let createRoot: typeof ReactDOMClient.createRoot;

  beforeEach(() => {
    const dom = installDom();
    window = dom.window;
    document = dom.document;
    container = dom.container;
    scrollIntoView = dom.scrollIntoView;
    cleanup = dom.cleanup;
    frames = installAnimationFrameQueue();
    ({ createRoot } = jest.requireActual<typeof ReactDOMClient>('react-dom/client'));
    ({ RepositoryFilter } =
      jest.requireActual<typeof RepositoryFilterModule>('./RepositoryFilter'));
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) act(() => root?.unmount());
    root = undefined;
    await new Promise(resolve => setTimeout(resolve, 0));
    frames?.cleanup();
    cleanup?.();
    cleanup = undefined;
  });

  function render(element: React.ReactElement) {
    act(() => {
      root?.render(element);
    });
  }

  function openPopover() {
    const trigger = container.querySelector('[role="combobox"]');
    if (!trigger) throw new Error('trigger missing');
    act(() => {
      (trigger as HTMLElement).click();
    });
  }

  it('mounts rows across a virtualization boundary with real cmdk selection and keyboard navigation', () => {
    const onValueChange = jest.fn<(value: string | undefined) => void>();
    render(
      React.createElement(RepositoryFilter, {
        repositories: makeRepositories(2000),
        value: undefined,
        onValueChange,
      })
    );

    openPopover();
    act(() => {
      frames.flush();
    });

    const list = document.querySelector('[cmdk-list]') as HTMLElement;
    const input = document.querySelector('[cmdk-input]') as HTMLInputElement;
    expect(list).not.toBeNull();
    expect(input).not.toBeNull();
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(repositoryItems(document)).toHaveLength(14);
    expect(repositoryItems(document)[0]?.getAttribute('data-value')).toBe('1:org-0/repo-0');
    expect(repositoryItems(document)[13]?.getAttribute('data-value')).toBe('14:org-13/repo-13');

    Object.defineProperty(list, 'scrollTop', { value: 0, writable: true, configurable: true });
    act(() => {
      list.scrollTop = 3264;
      list.dispatchEvent(new window.Event('scroll', { bubbles: true }));
    });
    act(() => {
      frames.flush();
    });

    const items = repositoryItems(document);
    expect(items).toHaveLength(19);
    expect(items[0]?.getAttribute('data-value')).toBe('97:org-96/repo-96');
    expect(items[18]?.getAttribute('data-value')).toBe('115:org-114/repo-114');
    expect((items[0] as HTMLElement).style.top).toBe('3104px');
    expect((items[18] as HTMLElement).style.top).toBe('3680px');

    act(() => {
      dispatchKey(input, 'ArrowDown', window);
    });
    act(() => {
      frames.flush();
    });
    const firstActiveId = input.getAttribute('aria-activedescendant');
    expect(firstActiveId).toBeTruthy();
    expect(items.some(item => item.getAttribute('id') === firstActiveId)).toBe(true);
    expect(scrollIntoView).toHaveBeenCalled();

    act(() => {
      dispatchKey(input, 'ArrowDown', window);
    });
    act(() => {
      frames.flush();
    });
    const nextActiveId = input.getAttribute('aria-activedescendant');
    expect(nextActiveId).toBeTruthy();
    expect(nextActiveId).not.toBe(firstActiveId);
    const activeItem = items.find(item => item.getAttribute('id') === nextActiveId);
    expect(activeItem).toBeDefined();
    const selectedFullName = activeItem?.getAttribute('data-value')?.split(':').slice(1).join(':');

    act(() => {
      dispatchKey(input, 'Enter', window);
    });
    expect(onValueChange).toHaveBeenCalledTimes(1);
    expect(onValueChange).toHaveBeenCalledWith(selectedFullName);
    expect(document.querySelector('[cmdk-input]')).toBeNull();
  });
});
