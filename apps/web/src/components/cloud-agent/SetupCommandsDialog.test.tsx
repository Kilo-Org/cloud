import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ReactNode } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';

import type { SetupCommandsDialog as SetupCommandsDialogComponent } from './SetupCommandsDialog';

const mockToast = { success: jest.fn(), error: jest.fn() };

jest.mock('sonner', () => ({ toast: mockToast }));

jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogDescription: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogTitle: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogTrigger: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) =>
    createElement('button', { onClick }, children),
}));

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

describe('SetupCommandsDialog validation accessibility', () => {
  let root: Root | undefined;
  let container: HTMLElement | undefined;
  let cleanup: (() => void) | undefined;
  let SetupCommandsDialog: typeof SetupCommandsDialogComponent;
  const onChange = jest.fn<(value: string[]) => void>();

  beforeEach(async () => {
    onChange.mockReset();
    mockToast.success.mockReset();
    mockToast.error.mockReset();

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
    ({ SetupCommandsDialog } = await import('./SetupCommandsDialog'));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    container = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  async function renderDialog(): Promise<HTMLElement> {
    await act(async () => {
      root?.render(createElement(SetupCommandsDialog, { value: [], onChange }));
    });
    if (!container) throw new Error('Test root missing');
    return container;
  }

  async function enterJson(element: HTMLElement, value: string): Promise<void> {
    const textarea = element.querySelector('textarea');
    if (!textarea) throw new Error('JSON editor missing');
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value'
    )?.set;
    if (!setter) throw new Error('Textarea value setter missing');
    await act(async () => {
      setter.call(textarea, value);
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      textarea.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }

  async function clickSave(element: HTMLElement): Promise<void> {
    const save = Array.from(element.querySelectorAll('button')).find(
      button => button.textContent?.trim() === 'Save'
    );
    if (!save) throw new Error('Save button missing');
    await act(async () => save.click());
  }

  it('exposes validation errors in an alert live region', async () => {
    const dialog = await renderDialog();

    await enterJson(dialog, '{"not":"an array"}');
    await clickSave(dialog);

    const alert = dialog.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('Must be a valid JSON array');
    expect(onChange).not.toHaveBeenCalled();
  });
});
