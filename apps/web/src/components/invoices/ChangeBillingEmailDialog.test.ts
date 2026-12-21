import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import type { ChangeBillingEmailDialog as ChangeBillingEmailDialogComponent } from './ChangeBillingEmailDialog';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type DialogContentMockProps = {
  showCloseButton?: boolean;
  onEscapeKeyDown?: (event: { preventDefault: () => void }) => void;
  onPointerDownOutside?: (event: { preventDefault: () => void }) => void;
  children?: React.ReactNode;
};

let mockDialogContentProps: DialogContentMockProps = {};
let mockDialogOnOpenChange: ((open: boolean) => void) | undefined;

const mockToastSuccess = jest.fn<(message: string) => void>();
const mockToastError = jest.fn<(message: string) => void>();

type MockFetchResponse = {
  ok: boolean;
  json: () => Promise<unknown>;
};

const mockFetch = jest.fn<(input: string, init?: RequestInit) => Promise<MockFetchResponse>>();

jest.mock('sonner', () => ({
  toast: {
    success: (message: string) => mockToastSuccess(message),
    error: (message: string) => mockToastError(message),
  },
}));

jest.mock('@/components/ui/dialog', () => {
  const react = jest.requireActual<typeof React>('react');
  const DialogContext = react.createContext<{
    open: boolean;
    onOpenChange: (open: boolean) => void;
  }>({ open: false, onOpenChange: () => {} });

  const Dialog = ({
    open,
    onOpenChange,
    children,
  }: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    children?: React.ReactNode;
  }) => {
    mockDialogOnOpenChange = onOpenChange;
    return react.createElement(DialogContext.Provider, { value: { open, onOpenChange } }, children);
  };

  const DialogTrigger = ({ children }: { children: React.ReactElement<any> }) => {
    const context = react.useContext(DialogContext);
    return react.cloneElement(children, {
      onClick: (event: unknown) => {
        children.props.onClick?.(event);
        context.onOpenChange(true);
      },
    });
  };

  const DialogContent = (props: DialogContentMockProps & { className?: string }) => {
    const context = react.useContext(DialogContext);
    mockDialogContentProps = props;
    if (!context.open) return null;
    const { showCloseButton, className, children } = props;
    return react.createElement(
      'div',
      { 'data-testid': 'billing-email-dialog', className },
      children,
      showCloseButton
        ? react.createElement(
            'button',
            {
              type: 'button',
              'aria-label': 'Close dialog',
              onClick: () => context.onOpenChange(false),
            },
            'Close'
          )
        : null
    );
  };

  const block =
    (tag: string) =>
    ({ children }: { children?: React.ReactNode }) =>
      react.createElement(tag, null, children);

  return {
    Dialog,
    DialogTrigger,
    DialogContent,
    DialogHeader: block('div'),
    DialogTitle: block('h2'),
    DialogDescription: block('p'),
  };
});

let ChangeBillingEmailDialog: typeof ChangeBillingEmailDialogComponent;

beforeAll(async () => {
  ({ ChangeBillingEmailDialog } = await import('./ChangeBillingEmailDialog'));
});

type Globals = typeof globalThis & Record<string, unknown>;

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const { window, document } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as Globals;
  const previous = new Map<string, unknown>();
  const names = [
    'window',
    'document',
    'HTMLElement',
    'HTMLInputElement',
    'Element',
    'Node',
    'Text',
    'Comment',
    'DocumentFragment',
    'Document',
    'SVGElement',
    'Event',
    'CustomEvent',
    'navigator',
    'requestAnimationFrame',
    'cancelAnimationFrame',
  ];
  for (const name of names) previous.set(name, globals[name]);
  Object.assign(globals, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, value] of previous) globals[name] = value;
    },
  };
}

function reactProps(element: Element): Record<string, (...args: any[]) => any> {
  const key = Object.keys(element).find(name => name.startsWith('__reactProps$'));
  if (!key) throw new Error('not a React element');
  return (element as any)[key];
}

function findButton(container: HTMLElement, label: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find(
    candidate => candidate.textContent?.trim() === label
  );
  if (!button) throw new Error(`button not found: ${label}`);
  return button as HTMLButtonElement;
}

let dom: { container: HTMLElement; cleanup: () => void } | undefined;
let root: Root | undefined;
let originalFetch: typeof fetch | undefined;

function mountDialog(onEmailUpdated: (email: string) => void = jest.fn()) {
  dom = installDom();
  root = createRoot(dom.container);
  act(() => {
    root?.render(
      createElement(ChangeBillingEmailDialog, {
        currentEmail: 'old@example.com',
        onEmailUpdated,
        children: createElement('button', { type: 'button' }, 'Change billing email'),
      })
    );
  });
  return {
    container: dom.container,
    trigger: findButton(dom.container, 'Change billing email'),
  };
}

function submitEmail(container: HTMLElement, email: string) {
  const input = container.querySelector('input');
  if (!input) throw new Error('billing email input missing');
  act(() => {
    reactProps(input).onChange({ target: { value: email } });
  });
  const form = container.querySelector('form');
  if (!form) throw new Error('billing email form missing');
  act(() => {
    reactProps(form).onSubmit({ preventDefault: () => {} });
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockDialogContentProps = {};
  mockDialogOnOpenChange = undefined;
  originalFetch = globalThis.fetch;
  globalThis.fetch = mockFetch as unknown as typeof fetch;
});

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
  }
  root = undefined;
  dom?.cleanup();
  dom = undefined;
  if (originalFetch) {
    globalThis.fetch = originalFetch;
  } else {
    Reflect.deleteProperty(globalThis, 'fetch');
  }
});

describe('ChangeBillingEmailDialog', () => {
  it('blocks dismissal and duplicate submits while saving', async () => {
    let resolveFetch!: (response: MockFetchResponse) => void;
    mockFetch.mockReturnValue(
      new Promise<MockFetchResponse>(resolve => {
        resolveFetch = resolve;
      })
    );

    const { container, trigger } = mountDialog();
    act(() => {
      trigger.click();
    });
    submitEmail(container, 'new@example.com');

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockDialogContentProps.showCloseButton).toBe(false);
    expect(container.querySelector('[aria-label="Close dialog"]')).toBeNull();
    expect(findButton(container, 'Cancel').disabled).toBe(true);
    expect(findButton(container, 'Saving…').disabled).toBe(true);

    const escapeEvent = {
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    mockDialogContentProps.onEscapeKeyDown?.(escapeEvent);
    expect(escapeEvent.defaultPrevented).toBe(true);

    const outsideEvent = {
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    mockDialogContentProps.onPointerDownOutside?.(outsideEvent);
    expect(outsideEvent.defaultPrevented).toBe(true);

    act(() => {
      mockDialogOnOpenChange?.(false);
    });
    expect(container.querySelector('[data-testid="billing-email-dialog"]')).not.toBeNull();
    expect(reactProps(container.querySelector('input')!).value).toBe('new@example.com');

    const form = container.querySelector('form');
    if (!form) throw new Error('billing email form missing');
    act(() => {
      reactProps(form).onSubmit({ preventDefault: () => {} });
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFetch({ ok: false, json: async () => ({ error: 'Stripe rejected that address.' }) });
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain('Stripe rejected that address.');
    expect(mockToastError).toHaveBeenCalledWith('Stripe rejected that address.');
    expect(mockDialogContentProps.showCloseButton).toBe(true);
  });

  it('clears stale input and error state when the dialog is closed and reopened', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      json: async () => ({ error: 'Stripe rejected that address.' }),
    });

    const { container, trigger } = mountDialog();
    act(() => {
      trigger.click();
    });
    submitEmail(container, 'new@example.com');

    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain('Stripe rejected that address.');
    act(() => {
      mockDialogOnOpenChange?.(false);
    });
    expect(container.querySelector('[data-testid="billing-email-dialog"]')).toBeNull();

    act(() => {
      trigger.click();
    });
    const input = container.querySelector('input');
    expect(input).not.toBeNull();
    expect(reactProps(input!).value).toBe('');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).not.toContain('Stripe rejected that address.');
  });

  it('submits a trimmed email, notifies the caller, and closes on success', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    const onEmailUpdated = jest.fn<(email: string) => void>();

    const { container, trigger } = mountDialog(onEmailUpdated);
    act(() => {
      trigger.click();
    });
    submitEmail(container, '  new@example.com  ');

    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(mockFetch).toHaveBeenCalledWith('/api/billing/update-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'new@example.com' }),
    });
    expect(onEmailUpdated).toHaveBeenCalledWith('new@example.com');
    expect(mockToastSuccess).toHaveBeenCalledWith('Billing email updated.');
    expect(container.querySelector('[data-testid="billing-email-dialog"]')).toBeNull();
  });
});
