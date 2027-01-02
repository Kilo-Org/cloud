import { afterEach, describe, expect, jest, test } from '@jest/globals';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { installLinkedom } from '@/tests/setup/installLinkedom';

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

function installDom() {
  const { window, document, container, cleanup } = installLinkedom({
    globals: {
      React,
      requestAnimationFrame: (callback: FrameRequestCallback) =>
        setTimeout(() => callback(Date.now()), 0),
      cancelAnimationFrame: (id: number) => clearTimeout(id),
    },
  });
  const focused: Element[] = [];
  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get: () => focused.at(-1) ?? document.body,
  });
  Object.defineProperty(window.HTMLElement.prototype, 'focus', {
    configurable: true,
    value(this: Element) {
      focused.push(this);
    },
  });
  return { container, cleanup };
}

describe('DownloadCodeDialog focus return', () => {
  test('restores focus to the connected opener and skips stale, detached, or body openers', async () => {
    const dom = installDom();
    cleanup = dom.cleanup;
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
