import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';

import type { VarsTab as VarsTabComponent } from './VarsTab';

const mockToast = { success: jest.fn(), error: jest.fn() };
const setVars = jest.fn<(input: unknown) => Promise<{ success: boolean }>>();
const setVar = jest.fn<(input: unknown) => Promise<{ success: boolean }>>();

jest.mock('sonner', () => ({ toast: mockToast }));
jest.mock('./ProfileNetworkSecrets', () => ({ ProfileNetworkSecrets: () => null }));

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

describe('VarsTab bulk save', () => {
  let root: Root | undefined;
  let container: HTMLElement | undefined;
  let cleanup: (() => void) | undefined;
  let VarsTab: typeof VarsTabComponent;

  beforeEach(async () => {
    mockToast.success.mockReset();
    mockToast.error.mockReset();
    setVars.mockReset();
    setVar.mockReset();
    setVars.mockResolvedValue({ success: true });
    setVar.mockResolvedValue({ success: true });

    const requireFromNext = createRequire(require.resolve('next/package.json'));
    const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
      '<!doctype html><html><body><div id="root"></div></body></html>'
    );
    document.oninput = null;
    const replacements = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      HTMLInputElement: window.HTMLInputElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const globals = globalThis as typeof globalThis & Record<string, unknown>;
    const previous = new Map(
      Object.keys(replacements).map(key => [key, Object.getOwnPropertyDescriptor(globals, key)])
    );
    Object.assign(globals, replacements);
    cleanup = () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globals, key, descriptor);
        else Reflect.deleteProperty(globals, key);
      }
    };

    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    container = element as HTMLElement;
    const { createRoot }: { createRoot: typeof createReactRoot } = await import('react-dom/client');
    ({ VarsTab } = await import('./VarsTab'));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    container = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  async function renderTab(vars: ComponentProps<typeof VarsTabComponent>['vars'] = []) {
    const mutations = {
      setVars: { mutateAsync: setVars },
      setVar: { mutateAsync: setVar },
      deleteVar: { mutateAsync: jest.fn() },
    } as unknown as ComponentProps<typeof VarsTabComponent>['mutations'];
    await act(async () => {
      root?.render(
        createElement(VarsTab, {
          profileId: 'test-profile',
          vars,
          mutations,
          readOnly: false,
        })
      );
    });
    if (!container) throw new Error('Test root missing');
    return container;
  }

  function buttonWithText(element: HTMLElement, text: string): HTMLButtonElement {
    const button = Array.from(element.querySelectorAll('button')).find(
      candidate => candidate.textContent?.trim() === text
    );
    if (!button) throw new Error(`Button ${text} missing`);
    return button;
  }

  async function click(element: HTMLElement, text: string): Promise<void> {
    await act(async () => {
      buttonWithText(element, text).click();
    });
  }

  async function typeInput(element: HTMLElement, index: number, value: string): Promise<void> {
    await act(async () => {
      const input = element.querySelectorAll<HTMLInputElement>('input')[index];
      if (!input) throw new Error(`Input ${index} missing`);
      // Linkedom leaves an untyped <input> with `type === null`, so React's
      // change plugin does not classify it as a text input.
      if (!input.type) input.type = 'text';
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value'
      )?.set;
      if (!setter) throw new Error('Input value setter missing');
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }

  it('saves every drafted variable in one setVars mutation', async () => {
    const tab = await renderTab();
    await click(tab, 'Add Variable');
    await typeInput(tab, 0, 'FIRST');
    await typeInput(tab, 1, 'one');
    await click(tab, 'Add another');
    await typeInput(tab, 2, 'SECOND');
    await typeInput(tab, 3, 'two');

    await click(tab, 'Save');

    expect(setVars).toHaveBeenCalledTimes(1);
    expect(setVars).toHaveBeenCalledWith({
      profileId: 'test-profile',
      organizationId: undefined,
      vars: [
        { key: 'FIRST', value: 'one', isSecret: false },
        { key: 'SECOND', value: 'two', isSecret: false },
      ],
    });
    expect(setVar).not.toHaveBeenCalled();
    expect(mockToast.success).toHaveBeenCalledWith('Added 2 variables');
  });

  it('keeps the drafted rows and surfaces the mutation error when the batch fails', async () => {
    setVars.mockRejectedValueOnce(new Error('Profiles are limited to 50 variables'));
    const tab = await renderTab();
    await click(tab, 'Add Variable');
    await typeInput(tab, 0, 'FIRST');
    await typeInput(tab, 1, 'one');

    await click(tab, 'Save');

    expect(mockToast.error).toHaveBeenCalledWith('Profiles are limited to 50 variables');
    const inputs = tab.querySelectorAll<HTMLInputElement>('input');
    expect(inputs[0]?.value).toBe('FIRST');
    expect(inputs[1]?.value).toBe('one');
  });

  it('labels the visibility toggle and switches the input type', async () => {
    const tab = await renderTab([
      {
        key: 'API_KEY',
        value: 'secret',
        isSecret: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);

    await click(tab, 'Edit');
    const toggle = tab.querySelector<HTMLButtonElement>('button[aria-label="Show value"]');
    expect(toggle).not.toBeNull();
    const input = tab.querySelector<HTMLInputElement>('input');
    expect(input?.type).toBe('password');

    await act(async () => {
      toggle?.click();
    });

    expect(tab.querySelector('button[aria-label="Show value"]')).toBeNull();
    const hideToggle = tab.querySelector<HTMLButtonElement>('button[aria-label="Hide value"]');
    expect(hideToggle).not.toBeNull();
    expect(input?.type).toBe('text');

    await act(async () => {
      hideToggle?.click();
    });

    expect(tab.querySelector('button[aria-label="Show value"]')).not.toBeNull();
    expect(input?.type).toBe('password');
  });

  it('exposes an accessible, tabbable visibility toggle on drafted secret rows', async () => {
    const tab = await renderTab();
    await click(tab, 'Add Variable');
    const secretToggle = tab.querySelector<HTMLButtonElement>(
      'button[aria-label="Visible value — click to hide"]'
    );
    expect(secretToggle).not.toBeNull();

    await act(async () => {
      secretToggle?.click();
    });

    const valueInput = tab.querySelector<HTMLInputElement>('input[aria-label="Variable value"]');
    expect(valueInput?.type).toBe('password');
    const toggle = tab.querySelector<HTMLButtonElement>('button[aria-label="Show value"]');
    expect(toggle).not.toBeNull();
    expect(toggle?.hasAttribute('tabindex')).toBe(false);

    await act(async () => {
      toggle?.click();
    });

    expect(tab.querySelector('button[aria-label="Show value"]')).toBeNull();
    const hideToggle = tab.querySelector<HTMLButtonElement>('button[aria-label="Hide value"]');
    expect(hideToggle).not.toBeNull();
    expect(hideToggle?.hasAttribute('tabindex')).toBe(false);
    expect(valueInput?.type).toBe('text');
  });
});
