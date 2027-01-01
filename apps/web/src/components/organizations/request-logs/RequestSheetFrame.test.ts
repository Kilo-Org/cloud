import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { installLinkedom } from '@/tests/setup/installLinkedom';
import type { RequestSheetFrame as RequestSheetFrameComponent } from './RequestSheetFrame';

// @swc/jest compiles JSX with the classic runtime, which reads React from scope.
(globalThis as typeof globalThis & { React: typeof React }).React = React;

let mockClosePrevented = false;
const mockCloseEvent = {
  preventDefault: () => {
    mockClosePrevented = true;
  },
};

jest.mock('@/components/ui/sheet', () => {
  function Sheet({ open, children }: { open: boolean; children?: React.ReactNode }) {
    return open ? React.createElement(React.Fragment, null, children) : null;
  }

  function SheetContent({
    children,
    onOpenAutoFocus,
    onCloseAutoFocus,
  }: {
    children?: React.ReactNode;
    onOpenAutoFocus?: () => void;
    onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
  }) {
    const callbacks = React.useRef({ onOpenAutoFocus, onCloseAutoFocus });
    callbacks.current = { onOpenAutoFocus, onCloseAutoFocus };
    React.useEffect(() => {
      callbacks.current.onOpenAutoFocus?.();
      return () => {
        callbacks.current.onCloseAutoFocus?.(mockCloseEvent);
      };
    }, []);
    return React.createElement('div', { role: 'dialog' }, children);
  }

  const block = (tag: string) =>
    function Block({ children }: { children?: React.ReactNode }) {
      return React.createElement(tag, null, children);
    };

  return {
    Sheet,
    SheetContent,
    SheetDescription: block('p'),
    SheetHeader: block('div'),
    SheetTitle: block('h2'),
  };
});

let RequestSheetFrame!: typeof RequestSheetFrameComponent;

beforeAll(async () => {
  ({ RequestSheetFrame } = await import('./RequestSheetFrame'));
});

beforeEach(() => {
  mockClosePrevented = false;
});

function installDomWithFocus() {
  const dom = installLinkedom();
  const focused: Element[] = [];
  Object.defineProperty(dom.document, 'activeElement', {
    configurable: true,
    get: () => focused.at(-1) ?? dom.document.body,
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, 'focus', {
    configurable: true,
    value(this: Element) {
      focused.push(this);
    },
  });
  return { ...dom, focused };
}

const content = {
  title: 'Request details',
  description: 'Details for a request',
  body: createElement('p', null, 'Body'),
};

describe('RequestSheetFrame focus return', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  beforeEach(() => {
    root = undefined;
    cleanup = undefined;
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  it('returns focus to the invoking row when the sheet closes', () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    const row = dom.document.createElement('button');
    dom.document.body.append(row);
    row.focus();
    root = createRoot(dom.container);
    act(() =>
      root?.render(createElement(RequestSheetFrame, { content, onOpenChange: () => undefined }))
    );
    const focusCount = dom.focused.length;

    act(() =>
      root?.render(
        createElement(RequestSheetFrame, { content: null, onOpenChange: () => undefined })
      )
    );

    expect(mockClosePrevented).toBe(true);
    expect(dom.focused).toHaveLength(focusCount + 1);
    expect(dom.focused.at(-1)).toBe(row);
    expect(dom.document.activeElement).toBe(row);
    row.remove();
  });

  it('does not touch a detached opener when closing', () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    const row = dom.document.createElement('button');
    dom.document.body.append(row);
    row.focus();
    root = createRoot(dom.container);
    act(() =>
      root?.render(createElement(RequestSheetFrame, { content, onOpenChange: () => undefined }))
    );
    const focusCount = dom.focused.length;

    row.remove();
    act(() =>
      root?.render(
        createElement(RequestSheetFrame, { content: null, onOpenChange: () => undefined })
      )
    );

    expect(mockClosePrevented).toBe(false);
    expect(dom.focused).toHaveLength(focusCount);
  });

  it('does not focus a disabled opener when closing', () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    const row = dom.document.createElement('button');
    dom.document.body.append(row);
    row.focus();
    root = createRoot(dom.container);
    act(() =>
      root?.render(createElement(RequestSheetFrame, { content, onOpenChange: () => undefined }))
    );
    const focusCount = dom.focused.length;

    (row as HTMLButtonElement).disabled = true;
    act(() =>
      root?.render(
        createElement(RequestSheetFrame, { content: null, onOpenChange: () => undefined })
      )
    );

    expect(mockClosePrevented).toBe(false);
    expect(dom.focused).toHaveLength(focusCount);
  });
});
