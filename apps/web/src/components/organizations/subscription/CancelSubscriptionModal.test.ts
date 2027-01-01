import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { installLinkedom } from '@/tests/setup/installLinkedom';
import type { CancelSubscriptionModal as CancelSubscriptionModalComponent } from './CancelSubscriptionModal';

// @swc/jest compiles JSX with the classic runtime, which reads React from scope.
(globalThis as typeof globalThis & { React: typeof React }).React = React;

let mockClosePrevented = false;
let mockDialogOnOpenChange: ((open: boolean) => void) | undefined;
const mockCloseEvent = {
  preventDefault: () => {
    mockClosePrevented = true;
  },
};

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));
jest.mock('@/components/ui/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement('button', props, children),
}));
jest.mock('@/components/ui/dialog', () => {
  function Dialog({
    open,
    onOpenChange,
    children,
  }: {
    open: boolean;
    onOpenChange?: (open: boolean) => void;
    children?: React.ReactNode;
  }) {
    mockDialogOnOpenChange = onOpenChange;
    return open ? React.createElement(React.Fragment, null, children) : null;
  }

  function DialogContent({
    children,
    onOpenAutoFocus,
    onCloseAutoFocus,
  }: {
    children?: React.ReactNode;
    onOpenAutoFocus?: () => void;
    onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
  }) {
    const contentRef = React.useRef<HTMLDivElement>(null);
    const callbacks = React.useRef({ onOpenAutoFocus, onCloseAutoFocus });
    callbacks.current = { onOpenAutoFocus, onCloseAutoFocus };
    React.useEffect(() => {
      callbacks.current.onOpenAutoFocus?.();
      contentRef.current?.focus();
      return () => {
        callbacks.current.onCloseAutoFocus?.(mockCloseEvent);
      };
    }, []);
    return React.createElement('div', { ref: contentRef, role: 'dialog', tabIndex: -1 }, children);
  }

  const block = (tag: string) =>
    function Block({ children }: { children?: React.ReactNode }) {
      return React.createElement(tag, null, children);
    };

  return {
    Dialog,
    DialogContent,
    DialogDescription: block('p'),
    DialogFooter: block('div'),
    DialogHeader: block('div'),
    DialogTitle: block('h2'),
  };
});

let CancelSubscriptionModal!: typeof CancelSubscriptionModalComponent;

beforeAll(async () => {
  ({ CancelSubscriptionModal } = await import('./CancelSubscriptionModal'));
});

beforeEach(() => {
  mockClosePrevented = false;
  mockDialogOnOpenChange = undefined;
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

function renderModal(
  root: Root,
  isOpen: boolean,
  options: {
    fallbackFocusRef?: React.RefObject<HTMLElement | null>;
    preferFallbackFocus?: boolean;
    isLoading?: boolean;
  } = {}
) {
  act(() =>
    root.render(
      createElement(CancelSubscriptionModal, {
        isOpen,
        onClose: () => undefined,
        onConfirm: () => undefined,
        isLoading: false,
        ...options,
      })
    )
  );
}

describe('CancelSubscriptionModal focus return', () => {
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

  it('ignores dismissal while the cancel request is pending', () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    const onClose = jest.fn();
    root = createRoot(dom.container);
    act(() =>
      root?.render(
        createElement(CancelSubscriptionModal, {
          isOpen: true,
          onClose,
          onConfirm: () => undefined,
          isLoading: true,
        })
      )
    );

    mockDialogOnOpenChange?.(false);
    expect(onClose).not.toHaveBeenCalled();

    act(() =>
      root?.render(
        createElement(CancelSubscriptionModal, {
          isOpen: true,
          onClose,
          onConfirm: () => undefined,
          isLoading: false,
        })
      )
    );
    mockDialogOnOpenChange?.(false);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('returns focus to the invoking control when the dialog closes', () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    const trigger = dom.document.createElement('button');
    dom.document.body.append(trigger);
    trigger.focus();
    root = createRoot(dom.container);
    renderModal(root, true);
    const focusCount = dom.focused.length;

    renderModal(root, false);

    expect(mockClosePrevented).toBe(true);
    expect(dom.focused).toHaveLength(focusCount + 1);
    expect(dom.focused.at(-1)).toBe(trigger);
    expect(dom.document.activeElement).toBe(trigger);
  });

  it('does not touch a detached opener when the dialog closes', () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    const trigger = dom.document.createElement('button');
    dom.document.body.append(trigger);
    trigger.focus();
    root = createRoot(dom.container);
    renderModal(root, true);
    const focusCount = dom.focused.length;

    trigger.remove();
    renderModal(root, false);

    expect(mockClosePrevented).toBe(false);
    expect(dom.focused).toHaveLength(focusCount);
  });

  it('does not focus a disabled opener when the dialog closes', () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    const trigger = dom.document.createElement('button');
    dom.document.body.append(trigger);
    trigger.focus();
    root = createRoot(dom.container);
    renderModal(root, true);
    const focusCount = dom.focused.length;

    (trigger as HTMLButtonElement).disabled = true;
    renderModal(root, false);

    expect(mockClosePrevented).toBe(false);
    expect(dom.focused).toHaveLength(focusCount);
  });

  it('focuses the stable fallback when the opener is detached and preference is false', () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    const trigger = dom.document.createElement('button');
    const fallback = dom.document.createElement('div');
    fallback.tabIndex = -1;
    dom.document.body.append(trigger, fallback);
    trigger.focus();
    root = createRoot(dom.container);
    renderModal(root, true, {
      fallbackFocusRef: { current: fallback },
      preferFallbackFocus: false,
    });
    trigger.remove();
    const focusCount = dom.focused.length;

    renderModal(root, false, {
      fallbackFocusRef: { current: fallback },
      preferFallbackFocus: false,
    });

    expect(mockClosePrevented).toBe(true);
    expect(dom.focused).toHaveLength(focusCount + 1);
    expect(dom.focused.at(-1)).toBe(fallback);
    expect(dom.document.activeElement).toBe(fallback);
  });

  it('focuses the stable fallback when the opener is disabled and preference is false', () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    const trigger = dom.document.createElement('button');
    const fallback = dom.document.createElement('div');
    fallback.tabIndex = -1;
    dom.document.body.append(trigger, fallback);
    trigger.focus();
    root = createRoot(dom.container);
    renderModal(root, true, {
      fallbackFocusRef: { current: fallback },
      preferFallbackFocus: false,
    });
    (trigger as HTMLButtonElement).disabled = true;
    const focusCount = dom.focused.length;

    renderModal(root, false, {
      fallbackFocusRef: { current: fallback },
      preferFallbackFocus: false,
    });

    expect(mockClosePrevented).toBe(true);
    expect(dom.focused).toHaveLength(focusCount + 1);
    expect(dom.focused.at(-1)).toBe(fallback);
    expect(dom.document.activeElement).toBe(fallback);
  });

  it('focuses the stable fallback when the opener unmounts after a confirmed cancel', () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    const trigger = dom.document.createElement('button');
    const fallback = dom.document.createElement('div');
    fallback.tabIndex = -1;
    dom.document.body.append(trigger, fallback);
    trigger.focus();
    root = createRoot(dom.container);
    renderModal(root, true, {
      fallbackFocusRef: { current: fallback },
      preferFallbackFocus: false,
    });
    trigger.remove();
    const focusCount = dom.focused.length;

    renderModal(root, false, {
      fallbackFocusRef: { current: fallback },
      preferFallbackFocus: true,
    });

    expect(mockClosePrevented).toBe(true);
    expect(dom.focused).toHaveLength(focusCount + 1);
    expect(dom.focused.at(-1)).toBe(fallback);
    expect(dom.document.activeElement).toBe(fallback);
  });

  it('prefers the stable fallback when a confirmed cancel leaves the opener connected', () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    const trigger = dom.document.createElement('button');
    const fallback = dom.document.createElement('div');
    fallback.tabIndex = -1;
    dom.document.body.append(trigger, fallback);
    trigger.focus();
    root = createRoot(dom.container);
    renderModal(root, true, {
      fallbackFocusRef: { current: fallback },
      preferFallbackFocus: false,
    });
    const focusCount = dom.focused.length;

    renderModal(root, false, {
      fallbackFocusRef: { current: fallback },
      preferFallbackFocus: true,
    });

    expect(mockClosePrevented).toBe(true);
    expect(dom.focused).toHaveLength(focusCount + 1);
    expect(dom.focused.at(-1)).toBe(fallback);
    expect(dom.document.activeElement).toBe(fallback);
  });

  it('returns focus to the opener over a connected fallback when fallback preference is false', () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    const trigger = dom.document.createElement('button');
    const fallback = dom.document.createElement('div');
    fallback.tabIndex = -1;
    dom.document.body.append(trigger, fallback);
    trigger.focus();
    root = createRoot(dom.container);
    renderModal(root, true, {
      fallbackFocusRef: { current: fallback },
      preferFallbackFocus: false,
    });
    const focusCount = dom.focused.length;

    renderModal(root, false, {
      fallbackFocusRef: { current: fallback },
      preferFallbackFocus: false,
    });

    expect(mockClosePrevented).toBe(true);
    expect(dom.focused).toHaveLength(focusCount + 1);
    expect(dom.focused.at(-1)).toBe(trigger);
    expect(dom.document.activeElement).toBe(trigger);
  });

  it('focuses the stable fallback when the opener is detached and preference is false', () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    const trigger = dom.document.createElement('button');
    const fallback = dom.document.createElement('div');
    fallback.tabIndex = -1;
    dom.document.body.append(trigger, fallback);
    trigger.focus();
    root = createRoot(dom.container);
    renderModal(root, true, {
      fallbackFocusRef: { current: fallback },
      preferFallbackFocus: false,
    });
    trigger.remove();
    const focusCount = dom.focused.length;

    renderModal(root, false, {
      fallbackFocusRef: { current: fallback },
      preferFallbackFocus: false,
    });

    expect(mockClosePrevented).toBe(true);
    expect(dom.focused).toHaveLength(focusCount + 1);
    expect(dom.focused.at(-1)).toBe(fallback);
    expect(dom.document.activeElement).toBe(fallback);
  });

  it('focuses the stable fallback when the opener is disabled and preference is false', () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    const trigger = dom.document.createElement('button');
    const fallback = dom.document.createElement('div');
    fallback.tabIndex = -1;
    dom.document.body.append(trigger, fallback);
    trigger.focus();
    root = createRoot(dom.container);
    renderModal(root, true, {
      fallbackFocusRef: { current: fallback },
      preferFallbackFocus: false,
    });
    (trigger as HTMLButtonElement).disabled = true;
    const focusCount = dom.focused.length;

    renderModal(root, false, {
      fallbackFocusRef: { current: fallback },
      preferFallbackFocus: false,
    });

    expect(mockClosePrevented).toBe(true);
    expect(dom.focused).toHaveLength(focusCount + 1);
    expect(dom.focused.at(-1)).toBe(fallback);
    expect(dom.document.activeElement).toBe(fallback);
  });
});
