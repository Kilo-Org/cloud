import { afterEach, beforeEach, describe, expect, it, jest, test } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type { SecurityFinding } from '@kilocode/db/schema';
import type { SecurityFindingAnalysis } from '@kilocode/db/schema-types';
import { getDismissFindingFormDefaults } from './dismiss-finding-form';

let mockDialogContentFocusProps:
  | {
      onOpenAutoFocus?: () => void;
      onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
    }
  | undefined;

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

jest.mock('@/components/ui/label', () => ({
  Label: (props: React.LabelHTMLAttributes<HTMLLabelElement>) => createElement('label', props),
}));

jest.mock('@/components/ui/textarea', () => ({
  Textarea: (props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) =>
    createElement('textarea', props),
}));

jest.mock('@/components/ui/radio-group', () => ({
  RadioGroup: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', { role: 'radiogroup' }, children),
  RadioGroupItem: (props: React.InputHTMLAttributes<HTMLInputElement>) =>
    createElement('input', { ...props, type: 'radio' }),
}));

const triageDismissAnalysis = {
  analyzedAt: '2026-06-16T12:00:00.000Z',
  triage: {
    needsSandboxAnalysis: false,
    needsSandboxReasoning: 'Package is only used by an inactive development tool.',
    suggestedAction: 'dismiss',
    confidence: 'high',
    triageAt: '2026-06-16T12:00:00.000Z',
  },
} satisfies SecurityFindingAnalysis;

const sandboxNotExploitableAnalysis = {
  ...triageDismissAnalysis,
  analyzedAt: '2026-06-16T12:05:00.000Z',
  sandboxAnalysis: {
    isExploitable: false,
    exploitabilityReasoning: 'No vulnerable code path is reachable in this repository.',
    usageLocations: [],
    suggestedFix: 'No change needed.',
    suggestedAction: 'open_pr',
    summary: 'Dependency is not used by application code.',
    rawMarkdown: 'Analysis details',
    analysisAt: '2026-06-16T12:05:00.000Z',
  },
} satisfies SecurityFindingAnalysis;

describe('getDismissFindingFormDefaults', () => {
  it('uses empty defaults when analysis is unavailable', () => {
    expect(getDismissFindingFormDefaults(null)).toEqual({
      reason: 'not_used',
      comment: '',
    });
  });

  it('uses non-exploitable sandbox reasoning when analysis recommends opening a PR', () => {
    expect(getDismissFindingFormDefaults(sandboxNotExploitableAnalysis)).toEqual({
      reason: 'not_used',
      comment: 'No vulnerable code path is reachable in this repository.',
    });
  });

  it('uses triage dismissal reasoning when sandbox analysis is unavailable', () => {
    expect(getDismissFindingFormDefaults(triageDismissAnalysis)).toEqual({
      reason: 'not_used',
      comment: 'Package is only used by an inactive development tool.',
    });
  });

  it('does not use stale triage reasoning when sandbox analysis finds exploitability', () => {
    const conflictingAnalysis = {
      ...sandboxNotExploitableAnalysis,
      sandboxAnalysis: {
        ...sandboxNotExploitableAnalysis.sandboxAnalysis,
        isExploitable: true,
        suggestedAction: 'open_pr',
      },
    } satisfies SecurityFindingAnalysis;

    expect(getDismissFindingFormDefaults(conflictingAnalysis)).toEqual({
      reason: 'not_used',
      comment: '',
    });
  });

  it('limits generated comments to GitHub dismissal constraints', () => {
    const longReasoningAnalysis = {
      ...sandboxNotExploitableAnalysis,
      sandboxAnalysis: {
        ...sandboxNotExploitableAnalysis.sandboxAnalysis,
        exploitabilityReasoning: 'x'.repeat(300),
      },
    } satisfies SecurityFindingAnalysis;

    const defaults = getDismissFindingFormDefaults(longReasoningAnalysis);

    expect(defaults.comment).toHaveLength(280);
    expect(defaults.comment).toBe(`${'x'.repeat(279)}…`);
  });
});

type LinkedomParseHtml = (html: string) => {
  window: typeof globalThis & {
    HTMLElement: typeof HTMLElement;
    Element: typeof Element;
    Node: typeof Node;
    Text: typeof Text;
    Comment: typeof Comment;
    DocumentFragment: typeof DocumentFragment;
    Document: typeof Document;
    SVGElement: typeof SVGElement;
    Event: typeof Event;
    CustomEvent: typeof CustomEvent;
    navigator: Navigator;
  };
  document: Document;
};

function installDom(): {
  container: HTMLElement;
  setActiveElement: (element: Element) => void;
  cleanup: () => void;
} {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { parseHTML } = requireFromNext('linkedom') as { parseHTML: LinkedomParseHtml };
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
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('React root missing');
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

describe('DismissFindingDialog focus return', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  beforeEach(() => {
    mockDialogContentFocusProps = undefined;
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
    mockDialogContentFocusProps = undefined;
  });

  test('restores focus to the connected opener and skips stale, detached, or body openers', async () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    const { createRoot } = await import('react-dom/client');
    const { DismissFindingDialog } = await import('./DismissFindingDialog');
    const finding = {
      title: 'Prototype pollution',
      package_name: 'example-package',
      severity: 'high',
      analysis: null,
    } as SecurityFinding;
    await act(async () => {
      root = createRoot(dom.container);
      root.render(
        createElement(DismissFindingDialog, {
          finding,
          open: true,
          onOpenChange: jest.fn(),
          onDismiss: jest.fn(),
          isLoading: false,
        })
      );
    });

    const opener = document.createElement('button');
    const other = document.createElement('button');
    document.body.append(opener, other);

    opener.focus();
    act(() => mockDialogContentFocusProps?.onOpenAutoFocus?.());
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
