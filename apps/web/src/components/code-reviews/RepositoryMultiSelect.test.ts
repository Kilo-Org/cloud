import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, useState } from 'react';
import type * as ReactDOMClient from 'react-dom/client';
import type { Root } from 'react-dom/client';
import {
  computeRepositoryRowWindow,
  REPOSITORY_OVERSCAN_ROWS,
  REPOSITORY_ROW_STRIDE,
  RepositoryMultiSelect,
  type Repository,
} from './RepositoryMultiSelect';

Object.assign(globalThis, { React });

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

type Mounted = { root: Root; container: HTMLElement; cleanup: () => void };
let mounted: Mounted | undefined;

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const requireFromHere = createRequire(__filename);
  const linkedom = requireFromHere('linkedom') as LinkedomModule;
  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  if (!window.location) {
    Object.defineProperty(window, 'location', {
      value: { protocol: 'http:' },
      configurable: true,
    });
  }
  // linkedom does not expose oninput by default, which makes React treat input events as unsupported.
  Object.defineProperty(document, 'oninput', { value: null, configurable: true, writable: true });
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
  return {
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

function mount(element: React.ReactNode): Mounted {
  const dom = installDom();
  // Load react-dom only after the DOM globals exist so React detects input-event support.
  const { createRoot } = jest.requireActual<typeof ReactDOMClient>('react-dom/client');
  const entry: Mounted = {
    root: undefined as unknown as Root,
    container: dom.container,
    cleanup: () => {
      act(() => entry.root.unmount());
      dom.cleanup();
    },
  };
  mounted = entry;
  act(() => {
    entry.root = createRoot(dom.container);
    entry.root.render(element);
  });
  return entry;
}

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
});

const repositories: Repository<number>[] = Array.from({ length: 500 }, (_, index) => ({
  id: index,
  name: `repo-${index}`,
  full_name: `acme/repo-${index}`,
  private: index % 2 === 0,
}));

function renderMultiSelect(
  onSelectionChange: (selectedIds: number[]) => void,
  renderRepositoryAccessory?: (repository: Repository<number>) => React.ReactNode
) {
  return createElement(RepositoryMultiSelect<number>, {
    repositories,
    selectedIds: [],
    onSelectionChange,
    renderRepositoryAccessory,
  });
}

function StatefulMultiSelect({
  accessory,
}: {
  accessory: (repository: Repository<number>) => React.ReactNode;
}) {
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  return createElement(RepositoryMultiSelect<number>, {
    repositories,
    selectedIds,
    onSelectionChange: setSelectedIds,
    renderRepositoryAccessory: accessory,
  });
}

function rows(container: HTMLElement): HTMLInputElement[] {
  return Array.from(container.querySelectorAll('input[type="checkbox"]'));
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  if (!setter) throw new Error('HTMLInputElement value setter is unavailable');
  setter.call(input, value);
}

describe('computeRepositoryRowWindow', () => {
  it('bounds the mounted range at the top, middle, and bottom of a large list', () => {
    const maxWindowSize = 2 * REPOSITORY_OVERSCAN_ROWS + 8;

    const top = computeRepositoryRowWindow(1000, 0, 256);
    expect(top.start).toBe(0);
    expect(top.end - top.start).toBeLessThanOrEqual(maxWindowSize);

    const middle = computeRepositoryRowWindow(1000, 500 * REPOSITORY_ROW_STRIDE, 256);
    expect(middle.start).toBeGreaterThan(0);
    expect(middle.end).toBeLessThan(1000);
    expect(middle.end - middle.start).toBeLessThanOrEqual(maxWindowSize);

    const bottom = computeRepositoryRowWindow(1000, 1_000_000, 256);
    expect(bottom.end).toBe(1000);
    expect(bottom.start).toBeGreaterThan(980);
    expect(bottom.end - bottom.start).toBeLessThanOrEqual(maxWindowSize);

    expect(computeRepositoryRowWindow(0, 0, 256)).toEqual({ start: 0, end: 0 });
  });
});

describe('RepositoryMultiSelect', () => {
  it('mounts only a bounded window of repository rows', () => {
    const { container } = mount(renderMultiSelect(jest.fn()));
    const checkboxes = rows(container);

    expect(checkboxes.length).toBeGreaterThan(0);
    expect(checkboxes.length).toBeLessThanOrEqual(2 * REPOSITORY_OVERSCAN_ROWS + 8);
    expect(checkboxes.length).toBeLessThan(repositories.length / 10);
    expect(container.querySelector('#repo-0')).not.toBeNull();
    expect(container.querySelector('#repo-499')).toBeNull();
  });

  it('reaches the last repository when scrolled and resets to the top on search', () => {
    const { container } = mount(renderMultiSelect(jest.fn()));
    const scrollContainer = container.querySelector('.h-64') as HTMLElement | null;
    expect(scrollContainer).not.toBeNull();

    act(() => {
      scrollContainer!.scrollTop = 1_000_000;
      scrollContainer!.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(rows(container).length).toBeLessThanOrEqual(2 * REPOSITORY_OVERSCAN_ROWS + 8);
    expect(container.querySelector('#repo-499')).not.toBeNull();

    const searchInput = container.querySelector(
      'input[aria-label="Search repositories"]'
    ) as HTMLInputElement;
    act(() => {
      setInputValue(searchInput, 'repo-4');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(scrollContainer!.scrollTop).toBe(0);
    expect(container.querySelector('#repo-4')).not.toBeNull();
  });

  it('re-renders only the toggled row', () => {
    const accessory = jest.fn((repository: Repository<number>) =>
      createElement('span', null, repository.full_name)
    );
    const { container } = mount(createElement(StatefulMultiSelect, { accessory }));

    const initialCalls = accessory.mock.calls.length;
    expect(initialCalls).toBeGreaterThan(0);
    expect(initialCalls).toBeLessThan(repositories.length / 10);

    const checkbox = container.querySelector('#repo-1') as HTMLInputElement;
    act(() => {
      checkbox.checked = true;
      checkbox.dispatchEvent(new Event('click', { bubbles: true }));
    });

    expect(checkbox.checked).toBe(true);
    expect(accessory.mock.calls.length).toBe(initialCalls + 1);
  });
});
