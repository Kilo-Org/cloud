import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ImportedByokPrivateModel } from '@/lib/byok/types';
import type { ByokPrivateProviderModelSelection as ByokPrivateProviderModelSelectionType } from './ByokPrivateProviderModelSelection';

let ByokPrivateProviderModelSelection: typeof ByokPrivateProviderModelSelectionType;

jest.mock('@/components/ui/checkbox', () => ({
  Checkbox: ({
    checked,
    onCheckedChange,
    disabled,
  }: {
    checked?: boolean | 'indeterminate';
    onCheckedChange?: (checked: boolean) => void;
    disabled?: boolean;
  }) =>
    React.createElement('button', {
      type: 'button',
      role: 'checkbox',
      'aria-checked': checked === true ? 'true' : checked === 'indeterminate' ? 'mixed' : 'false',
      disabled,
      onClick: () => onCheckedChange?.(checked !== true),
    }),
}));

// Linkedom dispatches input events but does not emulate the browser change-event plugin.
jest.mock('@/components/ui/input', () => ({
  Input: ({ onChange, ...props }: React.ComponentProps<'input'>) =>
    React.createElement('input', { ...props, onInput: onChange }),
}));

const domRestores: (() => void)[] = [];

afterAll(() => {
  for (const restore of domRestores.splice(0).reverse()) restore();
});

type LinkedomModule = {
  parseHTML: (
    html: string,
    globals: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'> & {
      location: { protocol: string };
    }
  ) => { window: typeof globalThis; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const { window, document } = (requireFromHere('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { setTimeout, clearTimeout, location: { protocol: 'https:' } }
  );
  const globals: Record<string, unknown> = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLButtonElement: window.HTMLButtonElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map<string, unknown>();
  for (const [name, value] of Object.entries(globals)) {
    previous.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] = value;
  }
  domRestores.push(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete (globalThis as Record<string, unknown>)[name];
      else (globalThis as Record<string, unknown>)[name] = value;
    }
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('React root missing');
  return { container, window };
}

function importedModel(index: number): ImportedByokPrivateModel {
  const suffix = String(index).padStart(4, '0');
  return {
    id: `vendor/model-${suffix}`,
    internal_id: `upstream-${suffix}`,
    name: `Model ${index}`,
    context_length: 128_000,
    max_completion_tokens: 8_000,
    flags: [],
  };
}

function models(count: number) {
  return Array.from({ length: count }, (_, index) => importedModel(index));
}

let currentSelected: ReadonlySet<string> = new Set();

function Harness(props: {
  models: ImportedByokPrivateModel[];
  listedInternalIds?: ReadonlySet<string>;
  capacity: number;
}) {
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  currentSelected = selected;
  return createElement(ByokPrivateProviderModelSelection, {
    models: props.models,
    listedInternalIds: props.listedInternalIds ?? new Set(),
    capacity: props.capacity,
    selected,
    onSelectedChange: next => {
      currentSelected = next;
      setSelected(next);
    },
  });
}

describe('ByokPrivateProviderModelSelection', () => {
  beforeAll(async () => {
    ({ ByokPrivateProviderModelSelection } = await import('./ByokPrivateProviderModelSelection'));
  });

  let root: Root | undefined;
  let container: HTMLElement;
  let window: typeof globalThis;

  beforeEach(() => {
    const dom = installDom();
    container = dom.container;
    window = dom.window;
    currentSelected = new Set();
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = undefined;
    container.textContent = '';
  });

  async function render(props: {
    models: ImportedByokPrivateModel[];
    listedInternalIds?: ReadonlySet<string>;
    capacity: number;
  }) {
    await act(async () => {
      root?.render(createElement(Harness, props));
    });
  }

  function rowCheckboxes() {
    return [...container.querySelectorAll<HTMLButtonElement>('ul button[role="checkbox"]')];
  }

  function selectAllCheckbox() {
    const checkbox = container.querySelector<HTMLButtonElement>('button[role="checkbox"]');
    if (!checkbox) throw new Error('Select-all checkbox missing');
    return checkbox;
  }

  async function click(element: HTMLElement) {
    await act(async () => element.click());
  }

  async function search(value: string) {
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Search models"]');
    if (!input) throw new Error('Search input missing');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(input, value);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
  }

  it('renders a bounded page of a large list while searching and selecting across pages', async () => {
    const allModels = models(5000);
    await render({ models: allModels, capacity: 5000 });

    expect(rowCheckboxes()).toHaveLength(50);
    expect(container.textContent).toContain('Showing 1–50 of 5000');
    expect(container.textContent).toContain('Page 1 of 100');

    const next = container.querySelector<HTMLButtonElement>('button[aria-label="Next page"]');
    if (!next) throw new Error('Next page control missing');
    await click(next);
    expect(rowCheckboxes()).toHaveLength(50);
    expect(container.textContent).toContain('Showing 51–100 of 5000');
    expect(container.textContent).toContain('Page 2 of 100');

    await search('Model 49');
    expect(rowCheckboxes()).toHaveLength(50);
    expect(container.textContent).toContain('Showing 1–50 of 111');
    expect(container.textContent).toContain('Page 1 of 3');

    await click(selectAllCheckbox());
    expect(currentSelected.size).toBe(111);
    expect([...currentSelected]).toEqual(
      expect.arrayContaining(['upstream-0049', 'upstream-0490', 'upstream-4999'])
    );
    expect(currentSelected.has('upstream-0000')).toBe(false);

    const previous = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Previous page"]'
    );
    if (!previous) throw new Error('Previous page control missing');
    expect(previous.disabled).toBe(true);
    const nextMatching = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Next page"]'
    );
    if (!nextMatching) throw new Error('Next page control missing');
    await click(nextMatching);
    expect(container.textContent).toContain('Showing 51–100 of 111');
    expect(rowCheckboxes()).toHaveLength(50);
    expect(selectAllCheckbox().getAttribute('aria-checked')).toBe('true');

    await click(selectAllCheckbox());
    expect(currentSelected.size).toBe(0);

    await click(nextMatching);
    await search('4999');
    expect(container.textContent).toContain('Showing 1–1 of 1');
    expect(rowCheckboxes()).toHaveLength(1);

    await search('does-not-match');
    expect(rowCheckboxes()).toHaveLength(0);
    expect(container.textContent).toContain('No models match.');
  });

  it('keeps selections on other pages and shows select-all indeterminate', async () => {
    await render({ models: models(120), capacity: 120 });

    const firstRow = rowCheckboxes()[0];
    await click(firstRow);
    expect(currentSelected.has('upstream-0000')).toBe(true);
    expect(selectAllCheckbox().getAttribute('aria-checked')).toBe('mixed');

    const next = container.querySelector<HTMLButtonElement>('button[aria-label="Next page"]');
    if (!next) throw new Error('Next page control missing');
    await click(next);
    const secondPageRow = rowCheckboxes()[0];
    await click(secondPageRow);
    expect(currentSelected.has('upstream-0050')).toBe(true);
    expect(currentSelected.has('upstream-0000')).toBe(true);

    await click(selectAllCheckbox());
    expect(currentSelected.size).toBe(120);
    await click(selectAllCheckbox());
    expect(currentSelected.size).toBe(0);
  });

  it('scopes select-all matching to search results without losing other selections', async () => {
    await render({ models: models(120), capacity: 120 });
    await click(rowCheckboxes()[0]);
    expect(currentSelected.has('upstream-0000')).toBe(true);

    await search('Model 1');
    await click(selectAllCheckbox());
    expect(currentSelected.has('upstream-0000')).toBe(true);
    expect(currentSelected.has('upstream-0001')).toBe(true);
    expect(currentSelected.has('upstream-0111')).toBe(true);

    await click(selectAllCheckbox());
    expect([...currentSelected]).toEqual(['upstream-0000']);
  });

  it('respects capacity and listed-model update rules when selecting all matching models', async () => {
    await render({
      models: models(5),
      listedInternalIds: new Set(['upstream-0002']),
      capacity: 1,
    });

    await click(selectAllCheckbox());
    expect([...currentSelected].sort()).toEqual(['upstream-0000', 'upstream-0002']);
    expect(rowCheckboxes()[2].disabled).toBe(false);
    expect(rowCheckboxes()[1].disabled).toBe(true);
  });

  it('clamps the current page when the model list shrinks', async () => {
    await render({ models: models(120), capacity: 120 });
    const next = container.querySelector<HTMLButtonElement>('button[aria-label="Next page"]');
    if (!next) throw new Error('Next page control missing');
    await click(next);
    await click(next);
    expect(container.textContent).toContain('Page 3 of 3');

    await render({ models: models(10), capacity: 120 });
    expect(container.textContent).toContain('Page 1 of 1');
    expect(container.textContent).toContain('Showing 1–10 of 10');
    expect(rowCheckboxes()).toHaveLength(10);
  });
});
