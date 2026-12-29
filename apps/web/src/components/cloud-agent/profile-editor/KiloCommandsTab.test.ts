/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- Register Jest mocks before loading the component. */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';

import type { KiloCommandsTab as KiloCommandsTabComponent } from './KiloCommandsTab';

const mockToast = { success: jest.fn(), error: jest.fn() };
const createKiloCommand = jest.fn<(input: unknown) => Promise<void>>();
const updateKiloCommand = jest.fn<(input: unknown) => Promise<void>>();
const mockUseProfileMutations = jest.fn();
let mockModelsSelectorResult: { data: { data: { id: string; name: string }[] } | undefined } = {
  data: { data: [] },
};
let mockModelComboboxProps:
  | { models: { id: string; name: string }[]; isLoading?: boolean }
  | undefined;

jest.mock('sonner', () => ({ toast: mockToast }));
jest.mock('@/hooks/useCloudAgentProfiles', () => ({
  useProfileMutations: (options: unknown) => {
    mockUseProfileMutations(options);
    return {
      createKiloCommand: { mutateAsync: createKiloCommand },
      updateKiloCommand: { mutateAsync: updateKiloCommand },
      deleteKiloCommand: { mutateAsync: jest.fn() },
    };
  },
}));
jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: () => mockModelsSelectorResult,
}));
jest.mock('@/components/shared/ModelCombobox', () => ({
  ModelCombobox: (props: { models: { id: string; name: string }[]; isLoading?: boolean }) => {
    mockModelComboboxProps = props;
    return null;
  },
}));

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

describe('KiloCommandsTab name validation', () => {
  let root: Root | undefined;
  let container: HTMLElement | undefined;
  let cleanup: (() => void) | undefined;
  let KiloCommandsTab: typeof KiloCommandsTabComponent;

  beforeEach(async () => {
    mockToast.success.mockReset();
    mockToast.error.mockReset();
    mockModelsSelectorResult = { data: { data: [] } };
    mockModelComboboxProps = undefined;
    createKiloCommand.mockReset();
    updateKiloCommand.mockReset();
    createKiloCommand.mockResolvedValue(undefined);
    updateKiloCommand.mockResolvedValue(undefined);
    mockUseProfileMutations.mockClear();

    const requireFromNext = createRequire(require.resolve('next/package.json'));
    const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
      '<!doctype html><html><body><div id="root"></div></body></html>'
    );
    document.oninput = null;
    const checkedDescriptor = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'checked'
    );
    Object.defineProperty(window.HTMLInputElement.prototype, 'checked', {
      configurable: true,
      get(this: HTMLInputElement) {
        return this.hasAttribute('checked');
      },
      set(this: HTMLInputElement, checked: boolean) {
        this.toggleAttribute('checked', checked);
      },
    });
    const replacements = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      HTMLInputElement: window.HTMLInputElement,
      HTMLTextAreaElement: window.HTMLTextAreaElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const globals = globalThis as typeof globalThis & Record<string, unknown>;
    const previous = new Map(
      Object.keys(replacements).map(key => [key, Object.getOwnPropertyDescriptor(globals, key)])
    );
    Object.assign(globals, replacements);
    cleanup = () => {
      if (checkedDescriptor) {
        Object.defineProperty(window.HTMLInputElement.prototype, 'checked', checkedDescriptor);
      } else {
        Reflect.deleteProperty(window.HTMLInputElement.prototype, 'checked');
      }
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globals, key, descriptor);
        else Reflect.deleteProperty(globals, key);
      }
    };

    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    container = element as HTMLElement;
    const { createRoot }: { createRoot: typeof createReactRoot } = await import('react-dom/client');
    ({ KiloCommandsTab } = await import('./KiloCommandsTab'));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    container = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  async function openAddForm() {
    await act(async () => {
      root?.render(
        createElement(KiloCommandsTab, {
          profileId: 'profile-1',
          organizationId: undefined,
          kiloCommands: [],
        })
      );
    });
    if (!container) throw new Error('Test root missing');
    const addButton = Array.from(container.querySelectorAll('button')).find(
      candidate => candidate.textContent?.trim() === 'Add command'
    );
    if (!addButton) throw new Error('Add command button missing');
    await act(async () => {
      addButton.dispatchEvent(new Event('click', { bubbles: true }));
    });
    return container;
  }

  function setField(field: HTMLInputElement | HTMLTextAreaElement, value: string): void {
    // Linkedom leaves an untyped <input> with `type === null`, so React's
    // change plugin does not classify it as a text input.
    if (field instanceof HTMLInputElement) field.type = 'text';
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')?.set;
    if (!setter) throw new Error('Field value setter missing');
    setter.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function buttonWithText(element: HTMLElement, text: string): HTMLButtonElement {
    const button = Array.from(element.querySelectorAll('button')).find(
      candidate => candidate.textContent?.trim() === text
    );
    if (!button) throw new Error(`Button ${text} missing`);
    return button;
  }

  it('allocates the mutation bundle once per tab regardless of command count', async () => {
    await act(async () => {
      root?.render(
        createElement(KiloCommandsTab, {
          profileId: 'profile-1',
          organizationId: undefined,
          kiloCommands: ['one', 'two', 'three', 'four'].map((name, index) => ({
            id: name,
            name,
            description: null,
            template: 'Do something',
            agent: null,
            model: null,
            subtask: false,
            enabled: true,
            sortOrder: index,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          })),
        })
      );
    });

    expect(mockUseProfileMutations).toHaveBeenCalledTimes(1);
  });

  it('passes catalog models to the model picker as mapped options', async () => {
    mockModelsSelectorResult = {
      data: { data: [{ id: 'anthropic/claude-sonnet', name: 'Claude Sonnet' }] },
    };

    await openAddForm();

    expect(mockModelComboboxProps?.models).toEqual([
      expect.objectContaining({ id: 'anthropic/claude-sonnet', name: 'Claude Sonnet' }),
    ]);
    expect(mockModelComboboxProps?.isLoading).toBe(false);
  });

  it('passes an empty picker option list when the selector result has no catalog entries', async () => {
    mockModelsSelectorResult = { data: { data: [] } };

    await openAddForm();

    expect(mockModelComboboxProps?.models).toEqual([]);
    expect(mockModelComboboxProps?.isLoading).toBe(false);
  });

  it('rejects a built-in command name with an inline invalid state and conflict toast', async () => {
    const element = await openAddForm();
    const nameInput = element.querySelector('input[placeholder="my-command"]');
    const templateField = element.querySelector('textarea');
    if (
      !(nameInput instanceof HTMLInputElement) ||
      !(templateField instanceof HTMLTextAreaElement)
    ) {
      throw new Error('Form fields missing');
    }

    await act(async () => {
      setField(nameInput, 'review');
      setField(templateField, 'Review this change');
    });
    expect(element.textContent).toContain('Invalid');

    await act(async () => {
      buttonWithText(element, 'Add command').dispatchEvent(new Event('click', { bubbles: true }));
    });

    expect(createKiloCommand).not.toHaveBeenCalled();
    expect(mockToast.error).toHaveBeenCalledWith(
      'Name conflicts with a built-in command; choose a different name'
    );
  });

  it('saves a valid non-reserved command name unchanged', async () => {
    const element = await openAddForm();
    const nameInput = element.querySelector('input[placeholder="my-command"]');
    const templateField = element.querySelector('textarea');
    if (
      !(nameInput instanceof HTMLInputElement) ||
      !(templateField instanceof HTMLTextAreaElement)
    ) {
      throw new Error('Form fields missing');
    }

    await act(async () => {
      setField(nameInput, 'my-command');
      setField(templateField, 'Do the thing');
    });
    expect(element.textContent).toContain('Valid');

    await act(async () => {
      buttonWithText(element, 'Add command').dispatchEvent(new Event('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(createKiloCommand).toHaveBeenCalledWith({
      profileId: 'profile-1',
      organizationId: undefined,
      name: 'my-command',
      template: 'Do the thing',
      subtask: false,
      description: undefined,
      agent: undefined,
      model: undefined,
    });
  });
});
