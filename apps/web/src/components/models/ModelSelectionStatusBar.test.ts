import { afterAll, beforeAll, expect, it, jest } from '@jest/globals';
import { parseHTML } from 'linkedom';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ModelSelectionDialogFooter as Footer } from './ModelSelectionStatusBar';

let ModelSelectionDialogFooter: typeof Footer;
const originalReact = Object.getOwnPropertyDescriptor(globalThis, 'React');

beforeAll(async () => {
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React });
  ({ ModelSelectionDialogFooter } = await import('./ModelSelectionStatusBar'));
});

afterAll(() => {
  if (originalReact) Object.defineProperty(globalThis, 'React', originalReact);
  else Reflect.deleteProperty(globalThis, 'React');
});

it.each([
  { hasUnsavedChanges: false, isSaving: false, disabled: true },
  { hasUnsavedChanges: true, isSaving: false, disabled: false },
  { hasUnsavedChanges: true, isSaving: true, disabled: true },
])(
  'keeps the dialog actions visible and enables them only for unsaved changes: %j',
  ({ hasUnsavedChanges, isSaving, disabled }) => {
    const html = renderToStaticMarkup(
      createElement(ModelSelectionDialogFooter, {
        hasUnsavedChanges,
        isSaving,
        selectedProvidersCount: 1,
        selectedModelsCount: 2,
        onSave: jest.fn(),
        onCancel: jest.fn(),
      })
    );
    const { document } = parseHTML(`<html><body>${html}</body></html>`);
    const buttons = [...document.querySelectorAll('button')];
    expect(buttons.map(item => item.textContent)).toEqual(['Discard changes', 'Save changes']);
    expect(buttons.map(item => item.hasAttribute('disabled'))).toEqual([disabled, disabled]);
  }
);
