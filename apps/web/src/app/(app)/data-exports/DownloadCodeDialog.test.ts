import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';

let mockDialogContentFocusProps:
  | {
      onOpenAutoFocus?: () => void;
      onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
    }
  | undefined;

const mockMutate = jest.fn();
const mockReset = jest.fn();

jest.mock('@tanstack/react-query', () => ({
  useMutation: () => ({
    mutate: mockMutate,
    reset: mockReset,
    isPending: false,
    error: null,
  }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    userExports: {
      createDownload: {
        mutationOptions: (options: unknown) => options,
      },
    },
  }),
}));

jest.mock('@/components/ui/dialog', () => {
  const wrapper = ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children);
  return {
    Dialog: wrapper,
    DialogContent: ({
      children,
      onOpenAutoFocus,
      onCloseAutoFocus,
    }: {
      children?: React.ReactNode;
      onOpenAutoFocus?: () => void;
      onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
    }) => {
      mockDialogContentFocusProps = { onOpenAutoFocus, onCloseAutoFocus };
      return createElement('div', null, children);
    },
    DialogDescription: wrapper,
    DialogFooter: wrapper,
    DialogHeader: wrapper,
    DialogTitle: wrapper,
  };
});

jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    variant: _variant,
    size: _size,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string; size?: string }) =>
    createElement('button', props, children),
}));

jest.mock('@/components/ui/input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => createElement('input', props),
}));

jest.mock('@/components/ui/label', () => ({
  Label: (props: React.LabelHTMLAttributes<HTMLLabelElement>) => createElement('label', props),
}));

function findButton(container: Element, text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find(
    element => element.textContent === text
  );
  if (!button) throw new Error(`Missing button: ${text}`);
  return button as HTMLButtonElement;
}

let root: Root | undefined;
let cleanup: (() => void) | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  cleanup?.();
  cleanup = undefined;
  mockDialogContentFocusProps = undefined;
  mockMutate.mockClear();
  mockReset.mockClear();
});

function installDom(): {
  container: HTMLElement;
  setActiveElement: (element: Element) => void;
  cleanup: () => void;
} {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { parseHTML } = requireFromNext('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const previous = {
    React: (globalThis as { React?: unknown }).React,
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    Text: globalThis.Text,
    Comment: globalThis.Comment,
    DocumentFragment: globalThis.DocumentFragment,
    Document: globalThis.Document,
    SVGElement: globalThis.SVGElement,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    navigator: globalThis.navigator,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    React,
    window,
    document,
    HTMLElement: (window as typeof globalThis).HTMLElement,
    Element: (window as typeof globalThis).Element,
    Node: (window as typeof globalThis).Node,
    Text: (window as typeof globalThis).Text,
    Comment: (window as typeof globalThis).Comment,
    DocumentFragment: (window as typeof globalThis).DocumentFragment,
    Document: (window as typeof globalThis).Document,
    SVGElement: (window as typeof globalThis).SVGElement,
    Event: (window as typeof globalThis).Event,
    CustomEvent: (window as typeof globalThis).CustomEvent,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing root');
  let activeElement: Element = document.body;
  const setActive = (element: Element) => {
    activeElement = element;
  };
  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get: () => activeElement,
  });
  Object.defineProperty(window.HTMLElement.prototype, 'focus', {
    configurable: true,
    value(this: Element) {
      setActive(this);
    },
  });
  return {
    container: container as unknown as HTMLElement,
    setActiveElement: (element: Element) => {
      activeElement = element;
    },
    cleanup: () => Object.assign(globalThis, previous),
  };
}

describe('DownloadCodeDialog focus return', () => {
  test('restores focus to the connected opener and skips stale, detached, or body openers', async () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    const { createRoot } = await import('react-dom/client');
    const { DownloadCodeDialog } = await import('./DownloadCodeDialog');
    const opener = document.createElement('button');
    const other = document.createElement('button');
    document.body.append(opener, other);
    opener.focus();

    await act(async () => {
      root = createRoot(dom.container);
      root.render(
        createElement(DownloadCodeDialog, {
          challenge: {
            exportId: 'export-1',
            challengeId: 'challenge-1',
            expiresAt: Date.now() + 600_000,
          },
          open: true,
          isResending: false,
          onResend: jest.fn(),
          onClose: jest.fn(),
          onVerified: jest.fn(),
        })
      );
    });
    expect(findButton(dom.container, 'Download export')).toBeTruthy();

    const codeInput = dom.container.querySelector('#data-export-download-code');
    if (!(codeInput instanceof HTMLElement)) throw new Error('Missing code input');

    // React commits autoFocus before Radix's FocusScope runs onOpenAutoFocus, so the
    // input must not steal focus during mount or the opener capture would be wrong.
    expect(document.activeElement).toBe(opener);
    expect(document.activeElement).not.toBe(codeInput);

    // Radix runs onOpenAutoFocus before moving focus to the first tabbable element.
    act(() => mockDialogContentFocusProps?.onOpenAutoFocus?.());
    codeInput.focus();
    expect(document.activeElement).toBe(codeInput);
    const restoreEvent = { preventDefault: jest.fn() };
    act(() => mockDialogContentFocusProps?.onCloseAutoFocus?.(restoreEvent));
    expect(restoreEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(opener);

    other.focus();
    const staleEvent = { preventDefault: jest.fn() };
    act(() => mockDialogContentFocusProps?.onCloseAutoFocus?.(staleEvent));
    expect(staleEvent.preventDefault).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(other);

    opener.focus();
    act(() => mockDialogContentFocusProps?.onOpenAutoFocus?.());
    opener.parentNode?.removeChild(opener);
    other.focus();
    const detachedEvent = { preventDefault: jest.fn() };
    act(() => mockDialogContentFocusProps?.onCloseAutoFocus?.(detachedEvent));
    expect(detachedEvent.preventDefault).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(other);

    (document.body as HTMLElement).focus();
    act(() => mockDialogContentFocusProps?.onOpenAutoFocus?.());
    const bodyEvent = { preventDefault: jest.fn() };
    act(() => mockDialogContentFocusProps?.onCloseAutoFocus?.(bodyEvent));
    expect(bodyEvent.preventDefault).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(document.body);
  });
});
