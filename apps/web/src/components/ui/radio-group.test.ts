import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { installLinkedom } from '@/tests/setup/installLinkedom';
import type * as RadioGroupModule from './radio-group';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('lucide-react', () => ({
  Circle: () => createElement('span', { 'data-radio-indicator': 'true' }),
}));

let RadioGroup: typeof RadioGroupModule.RadioGroup;
let RadioGroupItem: typeof RadioGroupModule.RadioGroupItem;

beforeAll(async () => {
  const dom = installLinkedom({ location: new URL('https://example.test/') });
  try {
    ({ RadioGroup, RadioGroupItem } = await import('./radio-group'));
  } finally {
    dom.cleanup();
  }
});

describe('RadioGroup', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let container: HTMLElement;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  async function renderGroup({
    value,
    onValueChange = jest.fn(),
    disabled = false,
  }: {
    value: string;
    onValueChange?: (value: string) => void;
    disabled?: boolean;
  }) {
    const dom = installLinkedom({ location: new URL('https://example.test/') });
    container = dom.container;
    cleanup = dom.cleanup;
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(
          RadioGroup,
          { value, onValueChange, disabled },
          createElement(RadioGroupItem, { value: 'bugs', id: 'bugs' }),
          createElement(RadioGroupItem, { value: 'security', id: 'security' })
        )
      );
    });
    return onValueChange;
  }

  it('uses neutral borders for unselected radios and brand yellow for the selected one', async () => {
    await renderGroup({ value: 'bugs' });

    const radios = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="radio"]')
    );
    expect(radios).toHaveLength(2);

    const selected = radios.find(radio => radio.getAttribute('aria-checked') === 'true');
    const unselected = radios.find(radio => radio.getAttribute('aria-checked') === 'false');
    expect(selected).toBeDefined();
    expect(unselected).toBeDefined();

    expect(selected?.className).toContain('border-primary');
    expect(selected?.className).toContain('text-primary');
    expect(selected?.className).not.toContain('border-border-strong');
    expect(selected?.querySelector('[data-radio-indicator="true"]')).not.toBeNull();

    expect(unselected?.className).toContain('border-border-strong');
    expect(unselected?.className).not.toContain('border-primary');
    expect(unselected?.className).not.toContain('text-primary');
    expect(unselected?.querySelector('[data-radio-indicator="true"]')).toBeNull();

    for (const radio of radios) {
      expect(radio.className).toContain('focus-visible:ring-2');
      expect(radio.className).toContain('motion-reduce:transition-none');
    }
  });

  it('calls onValueChange when an enabled option is selected', async () => {
    const onValueChange = jest.fn<(value: string) => void>();
    await renderGroup({ value: 'bugs', onValueChange });

    const security = container.querySelector<HTMLButtonElement>('#security');
    expect(security).not.toBeNull();
    await act(async () => {
      security?.dispatchEvent(new Event('click', { bubbles: true }));
    });

    expect(onValueChange).toHaveBeenCalledWith('security');
  });

  it('does not change selection when the group is disabled', async () => {
    const onValueChange = jest.fn<(value: string) => void>();
    await renderGroup({ value: 'bugs', onValueChange, disabled: true });

    const radios = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="radio"]')
    );
    expect(radios.every(radio => radio.disabled)).toBe(true);

    await act(async () => {
      radios[1]?.dispatchEvent(new Event('click', { bubbles: true }));
    });

    expect(onValueChange).not.toHaveBeenCalled();
  });
});
