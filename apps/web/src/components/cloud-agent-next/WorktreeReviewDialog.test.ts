import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import React, { act, createElement, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createRequire } from 'node:module';

type DialogProps = {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children?: React.ReactNode;
};

const mockListRenders = { count: 0 };
const mockListState: {
  editorControls?: { current: { flush: () => void; cancel: () => void } | null };
} = {};

jest.mock('lucide-react', () => ({ MessageSquareText: () => null }));

jest.mock('./worktree-review', () => ({
  MAX_WORKTREE_REVIEW_COMMENT_LENGTH: 4_000,
  sameWorktreeReviewCapture: (left: unknown, right: unknown) =>
    JSON.stringify(left) === JSON.stringify(right),
}));

jest.mock('@/components/ui/button', () => {
  const ReactModule = jest.requireActual<typeof React>('react');
  return {
    Button: ({
      children,
      variant: _variant,
      size: _size,
      asChild: _asChild,
      ...props
    }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
      variant?: string;
      size?: string;
      asChild?: boolean;
    }) => ReactModule.createElement('button', props, children),
  };
});

jest.mock('@/components/ui/dialog', () => {
  const ReactModule = jest.requireActual<typeof React>('react');
  const DialogContext = ReactModule.createContext<DialogProps>({});
  return {
    Dialog: ({
      open,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
      children?: React.ReactNode;
    }) =>
      ReactModule.createElement(
        DialogContext.Provider,
        { value: { open, onOpenChange } },
        children
      ),
    DialogTrigger: ({ children }: { children?: React.ReactNode }) =>
      ReactModule.createElement('div', null, children),
    DialogContent: ({ children }: { children?: React.ReactNode }) => {
      const { open, onOpenChange } = ReactModule.useContext(DialogContext);
      if (!open) return null;
      return ReactModule.createElement(
        'div',
        { 'data-testid': 'dialog-content' },
        ReactModule.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'dialog-close',
            onClick: () => onOpenChange?.(false),
          },
          'Close'
        ),
        children
      );
    },
    DialogHeader: ({ children }: { children?: React.ReactNode }) =>
      ReactModule.createElement('div', null, children),
    DialogTitle: ({ children }: { children?: React.ReactNode }) =>
      ReactModule.createElement('div', null, children),
    DialogFooter: ({ children }: { children?: React.ReactNode }) =>
      ReactModule.createElement('div', null, children),
  };
});

jest.mock('@/components/ui/label', () => ({
  Label: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('label', null, children),
}));

jest.mock('@/components/ui/select', () => {
  const ReactModule = jest.requireActual<typeof React>('react');
  const stub =
    (tag: string) =>
    ({ children }: { children?: React.ReactNode }) =>
      ReactModule.createElement(tag, null, children);
  return {
    Select: stub('div'),
    SelectContent: stub('div'),
    SelectItem: stub('div'),
    SelectTrigger: stub('div'),
    SelectValue: stub('span'),
  };
});

jest.mock('@/components/ui/textarea', () => {
  const ReactModule = jest.requireActual<typeof React>('react');
  return {
    Textarea: ReactModule.forwardRef<
      HTMLTextAreaElement,
      React.TextareaHTMLAttributes<HTMLTextAreaElement>
    >((props, ref) => ReactModule.createElement('textarea', { ...props, ref })),
  };
});

jest.mock('./worktree-review-state', () => ({
  worktreeReviewScopeKey: (scope: unknown) => JSON.stringify(scope),
}));

jest.mock('./WorktreeReviewList', () => {
  const ReactModule = jest.requireActual<typeof React>('react');
  return {
    WorktreeReviewList: (props: {
      editorControls?: { current: { flush: () => void; cancel: () => void } | null };
    }) => {
      mockListRenders.count += 1;
      mockListState.editorControls = props.editorControls;
      return ReactModule.createElement('div', { 'data-testid': 'review-list' });
    },
  };
});

import { WorktreeReviewDialog } from './WorktreeReviewDialog';
import {
  WorktreeReviewCommentForm,
  type WorktreeReviewCommentFormControls,
} from './WorktreeReviewCommentForm';
import type { WorktreeReviewEditor } from './worktree-review-bindings';

type Review = Parameters<typeof WorktreeReviewDialog>[0]['review'];
type Scope = {
  userId: string;
  organizationId: string | undefined;
  workspaceScope: string;
};

const defaultScope: Scope = {
  userId: 'user-a',
  organizationId: undefined,
  workspaceScope: 'worktree:one',
};

const formAnchor = {
  capture: {
    ...defaultScope,
    sourceCloudAgentSessionId: 'workspace_one',
    revision: 1,
    capturedAt: '2026-09-01T10:00:00.000Z',
    comparison: {
      baseRef: 'origin/main',
      mergeBase: 'a'.repeat(40),
      head: 'b'.repeat(40),
    },
  },
  path: 'src/example.ts',
  range: { side: 'additions', startLine: 1, endLine: 1 },
  quote: {
    source: 'saved-patch',
    lines: [{ lineNumber: 1, kind: 'addition', text: 'const value = 1;\n' }],
  },
} as unknown as WorktreeReviewEditor['anchor'];

let mockScope: Scope;
let mockOverall: string;
let mockLocked: boolean;
const listeners = new Set<() => void>();

function notifyStore() {
  listeners.forEach(listener => listener());
}

function setStoreOverall(value: string) {
  mockOverall = value;
  notifyStore();
}

const mockSetOverall = jest.fn((value: string) => {
  setStoreOverall(value);
});
const mockSetOpen = jest.fn((_open: boolean) => {});
const mockSend = jest.fn(async () => undefined);
const mockDiscardDraft = jest.fn(() => {
  setStoreOverall('');
});

function createReview(overall: string): Review {
  return {
    visible: true,
    open: true,
    scope: mockScope,
    draft: {
      overall,
      comments: [
        {
          id: 'comment-1',
          anchor: {
            capture: { ...mockScope },
            path: 'src/example.ts',
            range: { side: 'additions', startLine: 1, endLine: 1 },
            quote: { source: 'saved-patch', lines: [] },
          },
          text: 'Please check this.',
        },
      ],
      destinationKiloSessionId: 'ses_target',
      editor: null,
      error: undefined,
      delivery: { phase: 'idle' },
    },
    destinations: [{ sessionId: 'ses_target', title: 'Target chat' }],
    unappliedCommentIds: new Set<string>(),
    locked: mockLocked,
    disabledReason: undefined,
    canSubmit: true,
    setOpen: mockSetOpen,
    setOverall: mockSetOverall,
    send: mockSend,
    discardDraft: mockDiscardDraft,
    removeComment: jest.fn(),
    setEditor: jest.fn(),
    saveEditor: jest.fn(),
  } as unknown as Review;
}

function Harness() {
  const overall = useSyncExternalStore(
    listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => mockOverall
  );
  return createElement(WorktreeReviewDialog, {
    review: createReview(overall),
    onOpenComment: () => {},
  });
}

type Fiber = {
  type: unknown;
  memoizedProps?: {
    onChange?: (event: { target: { value: string; nativeEvent: object } }) => void;
    onBlur?: (event: object) => void;
  };
  child?: Fiber | null;
  sibling?: Fiber | null;
};

function findTextareaProps(container: HTMLElement) {
  const reactKey = Object.keys(container).find(key => key.startsWith('__reactContainer'));
  const host = reactKey
    ? (container as unknown as Record<string, { stateNode?: { current?: Fiber } }>)[reactKey]
    : undefined;
  const walk = (fiber: Fiber | null | undefined, visit: (fiber: Fiber) => void) => {
    if (!fiber) return;
    visit(fiber);
    walk(fiber.child, visit);
    walk(fiber.sibling, visit);
  };
  let props: Fiber['memoizedProps'];
  walk(host?.stateNode?.current, fiber => {
    if (fiber.type === 'textarea') props = fiber.memoizedProps;
  });
  if (!props?.onChange || !props.onBlur) {
    throw new Error('textarea handlers not found on fiber tree');
  }
  return props as {
    onChange: (event: { target: { value: string; nativeEvent: object } }) => void;
    onBlur: (event: object) => void;
  };
}

function findFormSubmitProps(container: HTMLElement) {
  const reactKey = Object.keys(container).find(key => key.startsWith('__reactContainer'));
  const host = reactKey
    ? (container as unknown as Record<string, { stateNode?: { current?: Fiber } }>)[reactKey]
    : undefined;
  const walk = (fiber: Fiber | null | undefined, visit: (fiber: Fiber) => void) => {
    if (!fiber) return;
    visit(fiber);
    walk(fiber.child, visit);
    walk(fiber.sibling, visit);
  };
  let props: { onSubmit?: (event: { preventDefault: () => void }) => void } | undefined;
  walk(host?.stateNode?.current, fiber => {
    if (fiber.type === 'form') {
      props = fiber.memoizedProps as {
        onSubmit?: (event: { preventDefault: () => void }) => void;
      };
    }
  });
  if (!props?.onSubmit) throw new Error('form handlers not found on fiber tree');
  return props.onSubmit;
}

describe('WorktreeReviewDialog overall summary', () => {
  let root: Root;
  let container: HTMLElement;
  let previous: Map<string, unknown>;
  let EventClass: typeof Event;
  const globals = globalThis as typeof globalThis & Record<string, unknown>;

  beforeEach(() => {
    jest.useFakeTimers();
    mockListRenders.count = 0;
    mockListState.editorControls = undefined;
    mockScope = { ...defaultScope };
    mockOverall = '';
    mockLocked = false;
    listeners.clear();
    mockSetOverall.mockClear();
    mockSetOpen.mockClear();
    mockSend.mockClear();
    mockDiscardDraft.mockClear();

    const requireFromHere = createRequire(__filename);
    const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
    const { window, document } = (
      requireFromNext('linkedom') as {
        parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
      }
    ).parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    EventClass = window.Event as typeof Event;
    const replacements = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      Element: window.Element,
      Node: window.Node,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    previous = new Map(Object.keys(replacements).map(key => [key, globals[key]]));
    Object.assign(globals, replacements);
    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    container = element as unknown as HTMLElement;
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    jest.useRealTimers();
    previous.forEach((value, key) => {
      globals[key] = value;
    });
  });

  function render() {
    act(() => root.render(createElement(Harness)));
  }

  function textarea(): HTMLTextAreaElement {
    const element = container.querySelector('textarea');
    if (!element) throw new Error('Textarea missing');
    return element as unknown as HTMLTextAreaElement;
  }

  function type(value: string) {
    const props = findTextareaProps(container);
    act(() => {
      props.onChange({ target: { value, nativeEvent: {} } });
    });
  }

  function blur() {
    const props = findTextareaProps(container);
    act(() => {
      props.onBlur({});
    });
  }

  function click(target: Element | null | undefined) {
    if (!target) throw new Error('Click target missing');
    act(() => {
      target.dispatchEvent(new EventClass('click', { bubbles: true, cancelable: true }));
    });
  }

  function button(label: string) {
    return Array.from(container.querySelectorAll('button')).find(candidate =>
      candidate.textContent?.includes(label)
    );
  }

  it('updates local input immediately and commits once after the debounce without rerendering the list', () => {
    render();
    const initialListRenders = mockListRenders.count;

    type('f');
    type('fi');
    type('fix');

    expect(textarea().value).toBe('fix');
    expect(mockSetOverall).not.toHaveBeenCalled();
    expect(mockListRenders.count).toBe(initialListRenders);

    act(() => {
      jest.advanceTimersByTime(249);
    });
    expect(mockSetOverall).not.toHaveBeenCalled();

    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(mockSetOverall).toHaveBeenCalledTimes(1);
    expect(mockSetOverall).toHaveBeenCalledWith('fix');
    expect(mockListRenders.count).toBe(initialListRenders + 1);

    blur();
    expect(mockSetOverall).toHaveBeenCalledTimes(1);
  });

  it('flushes pending summary text on blur', () => {
    render();

    type('pending summary');
    blur();

    expect(mockSetOverall).toHaveBeenCalledTimes(1);
    expect(mockSetOverall).toHaveBeenCalledWith('pending summary');

    act(() => {
      jest.advanceTimersByTime(250);
    });
    expect(mockSetOverall).toHaveBeenCalledTimes(1);
  });

  it('flushes pending summary text when the dialog closes', () => {
    render();

    type('close me');
    click(container.querySelector('[data-testid="dialog-close"]'));

    expect(mockSetOverall).toHaveBeenCalledWith('close me');
    expect(mockSetOpen).toHaveBeenCalledWith(false);
    expect(mockSetOverall.mock.invocationCallOrder[0]).toBeLessThan(
      mockSetOpen.mock.invocationCallOrder[0]
    );
  });

  it('flushes pending summary text before sending the review', () => {
    render();

    type('send me');
    click(button('Send review'));

    expect(mockSetOverall).toHaveBeenCalledWith('send me');
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSetOverall.mock.invocationCallOrder[0]).toBeLessThan(
      mockSend.mock.invocationCallOrder[0]
    );
  });

  it('commits pending summary text when the page hides before the debounce expires', () => {
    render();
    const { window, document } = globals as unknown as {
      window: Window;
      document: Document;
    };

    type('hidden summary');
    act(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'hidden',
      });
      document.dispatchEvent(new EventClass('visibilitychange'));
    });
    expect(mockSetOverall).toHaveBeenCalledTimes(1);
    expect(mockSetOverall).toHaveBeenCalledWith('hidden summary');

    type('pagehide summary');
    act(() => {
      window.dispatchEvent(new EventClass('pagehide'));
    });
    expect(mockSetOverall).toHaveBeenCalledTimes(2);
    expect(mockSetOverall).toHaveBeenLastCalledWith('pagehide summary');
  });

  it('flushes pending comment text when the dialog closes and cancels it on discard', () => {
    render();
    const flush = jest.fn();
    const cancel = jest.fn();
    if (!mockListState.editorControls) throw new Error('editor controls missing');
    mockListState.editorControls.current = { flush, cancel };

    click(container.querySelector('[data-testid="dialog-close"]'));
    expect(flush).toHaveBeenCalledTimes(1);
    expect(flush.mock.invocationCallOrder[0]).toBeLessThan(mockSetOpen.mock.invocationCallOrder[0]);
    expect(cancel).not.toHaveBeenCalled();

    flush.mockClear();
    mockSetOpen.mockClear();
    click(button('Discard review'));
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel.mock.invocationCallOrder[0]).toBeLessThan(
      mockDiscardDraft.mock.invocationCallOrder[0]
    );
    expect(flush).not.toHaveBeenCalled();
  });

  it('cancels pending summary commits when discarding the review', () => {
    render();

    type('discard me');
    click(button('Discard review'));

    expect(mockDiscardDraft).toHaveBeenCalledTimes(1);
    expect(mockSetOverall).not.toHaveBeenCalled();

    act(() => {
      jest.advanceTimersByTime(500);
    });
    expect(mockSetOverall).not.toHaveBeenCalled();
  });

  it('cancels pending commits on scope change and unmount', () => {
    render();
    type('stale scope');
    mockScope = { ...defaultScope, workspaceScope: 'worktree:two' };
    render();
    act(() => {
      jest.advanceTimersByTime(500);
    });
    expect(mockSetOverall).not.toHaveBeenCalled();

    type('stale unmount');
    act(() => root.unmount());
    act(() => {
      jest.advanceTimersByTime(500);
    });
    expect(mockSetOverall).not.toHaveBeenCalled();
  });

  it('syncs external draft updates while preserving local typing across unrelated rerenders', () => {
    render();

    type('local typing');
    render();
    expect(textarea().value).toBe('local typing');

    act(() => {
      setStoreOverall('hydrated from store');
    });
    expect(textarea().value).toBe('hydrated from store');

    act(() => {
      jest.advanceTimersByTime(500);
    });
    expect(mockSetOverall).not.toHaveBeenCalled();
  });

  it('does not commit while locked', () => {
    mockLocked = true;
    mockOverall = 'locked value';
    render();

    expect(textarea().disabled).toBe(true);
    type('blocked edit');
    blur();
    act(() => {
      jest.advanceTimersByTime(500);
    });

    expect(mockSetOverall).not.toHaveBeenCalled();
  });

  function renderCommentForm({
    editor = { anchor: formAnchor, text: 'start' },
    disabled = false,
    onChange = jest.fn(),
    onSave = jest.fn(),
    controls,
    activeEditor,
  }: {
    editor?: WorktreeReviewEditor;
    disabled?: boolean;
    onChange?: jest.Mock;
    onSave?: jest.Mock;
    controls?: { current: WorktreeReviewCommentFormControls | null };
    activeEditor?: { current: WorktreeReviewEditor | null };
  } = {}) {
    act(() => {
      root.render(
        createElement(WorktreeReviewCommentForm, {
          editor,
          disabled,
          onChange,
          onSave,
          ...(controls ? { controls } : {}),
          ...(activeEditor ? { activeEditor } : {}),
        })
      );
    });
    return { onChange, onSave };
  }

  it('keeps comment typing local and commits once after the debounce', () => {
    const { onChange, onSave } = renderCommentForm();

    type('s');
    type('st');
    type('sta');

    expect(textarea().value).toBe('sta');
    expect(onChange).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();

    act(() => {
      jest.advanceTimersByTime(249);
    });
    expect(onChange).not.toHaveBeenCalled();

    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({ anchor: formAnchor, text: 'sta' });
  });

  it('flushes comment text on blur and immediately before saving', () => {
    const { onChange, onSave } = renderCommentForm();

    type('draft');
    blur();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({ anchor: formAnchor, text: 'draft' });
    act(() => {
      jest.advanceTimersByTime(500);
    });
    expect(onChange).toHaveBeenCalledTimes(1);

    type('draft two');
    const submit = findFormSubmitProps(container);
    act(() => {
      submit({ preventDefault: () => {} });
    });

    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith({ anchor: formAnchor, text: 'draft two' });
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onChange.mock.invocationCallOrder[1]).toBeLessThan(onSave.mock.invocationCallOrder[0]);

    act(() => {
      jest.advanceTimersByTime(500);
    });
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('commits pending comment text when the page hides before the debounce expires', () => {
    const { onChange } = renderCommentForm();
    const { window, document } = globals as unknown as {
      window: Window;
      document: Document;
    };

    type('hidden keystroke');
    act(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'hidden',
      });
      document.dispatchEvent(new EventClass('visibilitychange'));
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({ anchor: formAnchor, text: 'hidden keystroke' });

    type('pagehide keystroke');
    act(() => {
      window.dispatchEvent(new EventClass('pagehide'));
    });
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith({ anchor: formAnchor, text: 'pagehide keystroke' });
    act(() => {
      jest.advanceTimersByTime(500);
    });
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('cancels pending comment commits on cancel without resurrecting the editor', () => {
    const { onChange } = renderCommentForm();

    type('discard me');
    const cancel = button('Cancel');
    if (!cancel) throw new Error('Cancel button missing');
    const props = findTextareaProps(container);
    act(() => {
      props.onBlur({ relatedTarget: cancel });
    });
    click(cancel);

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(null);
    act(() => {
      jest.advanceTimersByTime(500);
    });
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('cancels pending comment commits on editor identity change and lock', () => {
    const onChange = jest.fn();
    const onSave = jest.fn();
    renderCommentForm({ editor: { anchor: formAnchor, text: 'first' }, onChange, onSave });

    type('pending');
    renderCommentForm({
      editor: { commentId: 'comment-1', anchor: formAnchor, text: 'second' },
      onChange,
      onSave,
    });
    expect(textarea().value).toBe('second');
    act(() => {
      jest.advanceTimersByTime(500);
    });
    expect(onChange).not.toHaveBeenCalled();

    type('pending two');
    renderCommentForm({
      editor: { commentId: 'comment-1', anchor: formAnchor, text: 'second' },
      disabled: true,
      onChange,
      onSave,
    });
    act(() => {
      jest.advanceTimersByTime(500);
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(textarea().disabled).toBe(true);
  });

  it('flushes pending comment text on unmount', () => {
    const { onChange } = renderCommentForm();

    type('unmounted draft');
    act(() => {
      root.unmount();
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({ anchor: formAnchor, text: 'unmounted draft' });
    act(() => {
      jest.advanceTimersByTime(500);
    });
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('does not flush pending comment text when the editor was removed before unmount', () => {
    const activeEditor: { current: WorktreeReviewEditor | null } = {
      current: { anchor: formAnchor, text: 'start' },
    };
    const { onChange } = renderCommentForm({ activeEditor });

    type('discarded draft');
    activeEditor.current = null;
    act(() => {
      root.unmount();
    });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('exposes flush and cancel controls and does not resurrect the editor after cancel', () => {
    const controls: { current: WorktreeReviewCommentFormControls | null } = { current: null };
    const { onChange } = renderCommentForm({ controls });

    type('close me');
    act(() => {
      controls.current?.flush();
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith({ anchor: formAnchor, text: 'close me' });

    type('discard me');
    act(() => {
      controls.current?.cancel();
    });
    act(() => {
      root.unmount();
    });
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});
