import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ReactNode } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type * as CloudAgentProfile from '@kilocode/cloud-agent-profile';

import type { EnvVarsDialog as EnvVarsDialogComponent } from './EnvVarsDialog';

const mockToast = { success: jest.fn(), error: jest.fn() };

jest.mock('sonner', () => ({ toast: mockToast }));

jest.mock('@kilocode/cloud-agent-profile', () => {
  const actual = jest.requireActual<typeof CloudAgentProfile>('@kilocode/cloud-agent-profile');
  return {
    ...actual,
    ENVIRONMENT_LIMITS: {
      ...actual.ENVIRONMENT_LIMITS,
      MAX_VARS: 2,
      MAX_KEY_LENGTH: 8,
      MAX_PLAINTEXT_VALUE_LENGTH: 5,
    },
  };
});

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

jest.mock('./MonacoJsonEditor', () => ({
  MonacoJsonEditor: ({ value, onChange }: { value: string; onChange: (value: string) => void }) =>
    createElement('textarea', {
      value,
      onChange: (event: { target: { value: string } }) => onChange(event.target.value),
    }),
}));

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

describe('EnvVarsDialog canonical limits', () => {
  let root: Root | undefined;
  let container: HTMLElement | undefined;
  let cleanup: (() => void) | undefined;
  let EnvVarsDialog: typeof EnvVarsDialogComponent;
  const onChange = jest.fn<(value: Record<string, string>) => void>();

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
    ({ EnvVarsDialog } = await import('./EnvVarsDialog'));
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
      root?.render(createElement(EnvVarsDialog, { value: {}, onChange }));
    });
    if (!container) throw new Error('Test root missing');
    const trigger = Array.from(container.querySelectorAll('button')).find(button =>
      button.textContent?.includes('Environment Variables')
    );
    if (!trigger) throw new Error('Dialog trigger missing');
    await act(async () => trigger.click());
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

  it('displays and accepts values up to the canonical limits', async () => {
    const dialog = await renderDialog();

    expect(dialog.textContent).toContain('max 2 variables, 8 chars per key, 5 per value');

    await enterJson(dialog, JSON.stringify({ A: '12345', B: 'abcde' }));
    await clickSave(dialog);

    expect(onChange).toHaveBeenCalledWith({ A: '12345', B: 'abcde' });
    expect(mockToast.success).toHaveBeenCalledWith('Environment variables saved');
  });

  it('rejects more variables than the canonical maximum', async () => {
    const dialog = await renderDialog();

    await enterJson(dialog, JSON.stringify({ A: '1', B: '2', C: '3' }));
    await clickSave(dialog);

    expect(dialog.textContent).toContain('Maximum 2 environment variables allowed');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('rejects values longer than the canonical plaintext maximum', async () => {
    const dialog = await renderDialog();

    await enterJson(dialog, JSON.stringify({ A: '123456' }));
    await clickSave(dialog);

    expect(dialog.textContent).toContain('Value for "A" exceeds 5 characters');
    expect(onChange).not.toHaveBeenCalled();
  });
});
