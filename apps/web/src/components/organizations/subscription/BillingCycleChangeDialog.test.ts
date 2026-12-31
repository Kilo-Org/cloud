import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

let mockDialogCloseAutoFocus: ((event: { preventDefault: () => void }) => void) | undefined;

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));
jest.mock('@/components/ui/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement('button', { type: 'button', ...props }, children),
}));
jest.mock('@/components/ui/dialog', () => {
  const Context = React.createContext(false);
  return {
    Dialog: ({ open, children }: { open: boolean; children?: React.ReactNode }) =>
      React.createElement(Context.Provider, { value: open }, children),
    DialogContent: ({
      children,
      onCloseAutoFocus,
    }: {
      children?: React.ReactNode;
      onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
    }) => {
      mockDialogCloseAutoFocus = onCloseAutoFocus;
      return React.useContext(Context)
        ? React.createElement('div', { role: 'dialog' }, children)
        : null;
    },
    DialogDescription: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('p', {}, children),
    DialogFooter: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('div', {}, children),
    DialogHeader: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('div', {}, children),
    DialogTitle: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('h2', {}, children),
  };
});

import type { BillingCycleChangeDialog as BillingCycleChangeDialogComponent } from './BillingCycleChangeDialog';

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const parsed = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  for (const name of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event']) {
    previous.set(name, globals[name]);
  }
  Object.assign(globals, {
    window: parsed.window,
    document: parsed.document,
    HTMLElement: (parsed.window as { HTMLElement: typeof HTMLElement }).HTMLElement,
    Element: (parsed.window as { Element: typeof Element }).Element,
    Node: (parsed.window as { Node: typeof Node }).Node,
    Event: (parsed.window as { Event: typeof Event }).Event,
  });
  const container = parsed.document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    document: parsed.document,
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, value] of previous) globals[name] = value;
    },
  };
}

let BillingCycleChangeDialog!: typeof BillingCycleChangeDialogComponent;

beforeAll(async () => {
  ({ BillingCycleChangeDialog } = await import('./BillingCycleChangeDialog'));
});

afterEach(() => {
  mockDialogCloseAutoFocus = undefined;
});

describe('BillingCycleChangeDialog', () => {
  it('restores focus to the invoking control when the dialog closes', () => {
    const dom = installDom();
    let root: Root | undefined;
    try {
      const opener = dom.document.createElement('button');
      opener.textContent = 'Change billing cycle';
      dom.document.body.appendChild(opener);
      Object.defineProperty(dom.document, 'activeElement', {
        configurable: true,
        get: () => opener,
      });

      root = createRoot(dom.container);
      act(() => {
        root?.render(
          createElement(BillingCycleChangeDialog, {
            isOpen: true,
            onClose: jest.fn(),
            onConfirm: jest.fn(),
            isLoading: false,
            targetCycle: 'annual',
            currentCycle: 'monthly',
            seatCount: 3,
            plan: 'teams',
            effectiveDate: null,
          })
        );
      });

      const focusSpy = jest.spyOn(opener, 'focus');
      const preventDefault = jest.fn();
      expect(mockDialogCloseAutoFocus).toBeDefined();
      act(() => {
        mockDialogCloseAutoFocus?.({ preventDefault });
      });

      expect(preventDefault).toHaveBeenCalled();
      expect(focusSpy).toHaveBeenCalled();
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });
});
