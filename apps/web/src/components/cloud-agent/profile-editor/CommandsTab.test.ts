import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';

import type { CommandsTab as CommandsTabComponent } from './CommandsTab';

jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

/**
 * A profile setup command is a Bash script, so the field must be a text area:
 * a single-line input drops the line breaks of a pasted script, and a return
 * key that submits would save a half-typed one. These cases mount the tab in a
 * linkedom window and drive the field the way a person does.
 */
describe('CommandsTab multi-line commands', () => {
  let root: Root | undefined;
  let container: HTMLElement | undefined;
  let cleanup: (() => void) | undefined;
  let CommandsTab: typeof CommandsTabComponent;
  const mutateAsync = jest.fn<(input: unknown) => Promise<void>>();

  beforeEach(async () => {
    mutateAsync.mockReset();
    mutateAsync.mockResolvedValue(undefined);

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
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globals, key, descriptor);
        else Reflect.deleteProperty(globals, key);
      }
    };

    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    container = element as HTMLElement;
    const { createRoot }: { createRoot: typeof createReactRoot } = await import('react-dom/client');
    ({ CommandsTab } = await import('./CommandsTab'));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    container = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  async function renderTab(
    options: {
      commands?: ComponentProps<typeof CommandsTab>['commands'];
      isPending?: boolean;
    } = {}
  ) {
    const mutations = {
      setCommands: { mutateAsync, isPending: options.isPending ?? false },
    } as unknown as ComponentProps<typeof CommandsTab>['mutations'];
    await act(async () => {
      root?.render(
        createElement(CommandsTab, {
          profileId: 'profile-1',
          commands: options.commands ?? [],
          mutations,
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

  function press(element: HTMLElement): void {
    element.dispatchEvent(new Event('click', { bubbles: true }));
  }

  function type(field: HTMLTextAreaElement, value: string): void {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')?.set;
    if (!setter) throw new Error('Textarea value setter missing');
    setter.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }

  async function openAddForm(): Promise<{
    element: HTMLElement;
    field: HTMLTextAreaElement;
  }> {
    const element = await renderTab();
    await act(async () => {
      press(buttonWithText(element, 'Add Command'));
    });
    const field = element.querySelector('textarea');
    if (!field) throw new Error('Command field missing');
    return { element, field };
  }

  // The script ends in a newline, as a pasted or typed script often does.
  const SCRIPT = [
    'if [ -f pnpm-lock.yaml ]; then',
    '  pnpm install --frozen-lockfile',
    'fi',
    '',
  ].join('\n');

  it('accepts a multi-line script and stores its text unchanged', async () => {
    const { element, field } = await openAddForm();

    expect(field.tagName).toBe('TEXTAREA');

    await act(async () => {
      type(field, SCRIPT);
    });
    expect(field.value).toBe(SCRIPT);

    await act(async () => {
      press(buttonWithText(element, 'Add'));
    });

    expect(mutateAsync).toHaveBeenCalledTimes(1);
    expect(mutateAsync).toHaveBeenCalledWith({
      profileId: 'profile-1',
      commands: [SCRIPT],
    });
  });

  it('does not save on Enter and leaves the newline to the field', async () => {
    const { field } = await openAddForm();

    await act(async () => {
      type(field, SCRIPT);
    });
    const enter = new Event('keydown', { bubbles: true, cancelable: true });
    Object.defineProperty(enter, 'key', { value: 'Enter' });
    await act(async () => {
      field.dispatchEvent(enter);
    });

    // Nothing saved, and nothing swallowed the key: the field's own default
    // inserts the newline. A handler that canceled the key would fail here even
    // if it never called the save.
    expect(mutateAsync).not.toHaveBeenCalled();
    expect(enter.defaultPrevented).toBe(false);
    expect(field.value).toBe(SCRIPT);
  });

  it('disables and blocks whole-list writes while the shared mutation is pending', async () => {
    const element = await renderTab({
      commands: [{ sequence: 1, command: 'pnpm install' }],
      isPending: true,
    });

    const deleteButton = element.querySelector<HTMLButtonElement>(
      'button[aria-label="Delete setup command"]'
    );
    if (!deleteButton) throw new Error('Delete button missing');
    expect(deleteButton.disabled).toBe(true);

    await act(async () => {
      press(deleteButton);
    });

    expect(mutateAsync).not.toHaveBeenCalled();
  });
});
