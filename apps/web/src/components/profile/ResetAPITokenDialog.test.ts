import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ResetAPITokenDialog as ResetAPITokenDialogComponent } from './ResetAPITokenDialog';

// @swc/jest compiles the dialog's JSX for the classic runtime, which reads React from scope.
(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockResetMutationFn = jest.fn<() => Promise<unknown>>();
const mockSignOutBrowser = jest.fn<(options: unknown) => Promise<void>>();
const mockToastSuccess = jest.fn<(...args: unknown[]) => void>();

const mockTrpc = {
  user: {
    resetAPIKey: {
      mutationOptions: jest.fn((options: Record<string, unknown>) => ({
        ...options,
        mutationFn: mockResetMutationFn,
      })),
    },
  },
};

jest.mock('sonner', () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
  },
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => mockTrpc,
}));

jest.mock('@/lib/auth/browser-sign-out', () => ({
  useBrowserSignOut: () => mockSignOutBrowser,
}));

jest.mock('@tanstack/react-query', () => {
  function useMutation(options: any) {
    const [isPending, setIsPending] = React.useState(false);
    const [isError, setIsError] = React.useState(false);
    const [error, setError] = React.useState<any>(null);
    const mutate = (variables: unknown) => {
      setIsPending(true);
      setIsError(false);
      setError(null);
      Promise.resolve()
        .then(() => options.mutationFn(variables))
        .then(
          (data: unknown) => {
            setIsPending(false);
            options.onSuccess?.(data);
          },
          (failure: unknown) => {
            setIsPending(false);
            setIsError(true);
            setError(failure);
            options.onError?.(failure);
          }
        );
    };
    return { isPending, isError, error, mutate };
  }

  return { useMutation };
});

jest.mock('@/components/ui/dialog', () => {
  const Context = React.createContext<{
    open: boolean;
    onOpenChange: (open: boolean) => void;
  } | null>(null);

  function Dialog({ children }: any) {
    const [open, setOpen] = React.useState(false);
    return React.createElement(
      Context.Provider,
      { value: { open, onOpenChange: setOpen } },
      children
    );
  }

  function DialogTrigger({ children }: any) {
    const context = React.useContext(Context);
    const child = React.Children.only(children);
    return React.cloneElement(child, {
      onClick: (event: unknown) => {
        child.props.onClick?.(event);
        context?.onOpenChange(true);
      },
    });
  }

  function DialogClose({ children }: any) {
    const context = React.useContext(Context);
    const child = React.Children.only(children);
    return React.cloneElement(child, {
      onClick: (event: unknown) => {
        child.props.onClick?.(event);
        context?.onOpenChange(false);
      },
    });
  }

  function DialogContent({ children }: any) {
    const context = React.useContext(Context);
    if (!context?.open) return null;
    return React.createElement('div', { role: 'dialog' }, children);
  }

  const block = (tag: string) =>
    function Block({ children, ...props }: any) {
      return React.createElement(tag, props, children);
    };

  return {
    Dialog,
    DialogContent,
    DialogDescription: block('p'),
    DialogFooter: block('div'),
    DialogHeader: block('div'),
    DialogTitle: block('h2'),
    DialogTrigger,
    DialogClose,
  };
});

let ResetAPITokenDialog!: typeof ResetAPITokenDialogComponent;

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

type MountedDialog = {
  container: HTMLElement;
  root: Root;
  cleanup: () => void;
};

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const requireFromHere = createRequire(__filename);
  let linkedom: LinkedomModule;
  try {
    linkedom = requireFromHere('linkedom') as LinkedomModule;
  } catch {
    linkedom = requireFromHere(
      '../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
    ) as LinkedomModule;
  }

  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  const names = [
    'window',
    'document',
    'HTMLElement',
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

function mountDialog(): MountedDialog {
  const dom = installDom();
  let root!: Root;
  act(() => {
    root = createRoot(dom.container);
    root.render(createElement(ResetAPITokenDialog));
  });
  return {
    container: dom.container,
    root,
    cleanup: () => {
      act(() => root.unmount());
      dom.cleanup();
    },
  };
}

function button(container: ParentNode, text: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll('button')).find(
    candidate => candidate.textContent?.trim() === text
  );
  if (!found) throw new Error(`button not found: ${text}`);
  return found as HTMLButtonElement;
}

function clickButton(container: ParentNode, text: string): void {
  act(() => button(container, text).click());
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function openDialog(container: HTMLElement): HTMLElement {
  clickButton(container, 'Reset API Token');
  const dialog = container.querySelector<HTMLElement>('[role="dialog"]');
  if (!dialog) throw new Error('dialog did not open');
  return dialog;
}

describe('ResetAPITokenDialog', () => {
  let mounted: MountedDialog | undefined;

  beforeAll(async () => {
    ({ ResetAPITokenDialog } = await import('./ResetAPITokenDialog'));
  });

  beforeEach(() => {
    mockResetMutationFn.mockResolvedValue({});
    mockSignOutBrowser.mockResolvedValue(undefined);
    mounted = mountDialog();
  });

  afterEach(() => {
    mounted?.cleanup();
    jest.clearAllMocks();
  });

  it('warns that resetting revokes PATs and unexpired legacy JWTs and signs out sessions', () => {
    if (!mounted) throw new Error('dialog was not mounted');
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
    const dialog = openDialog(mounted.container);
    const text = dialog.textContent ?? '';

    expect(text).toContain('This action cannot be undone.');
    expect(text).toContain('Personal Access Tokens (PATs)');
    expect(text).toContain('unexpired legacy API keys (JWTs)');
    expect(text).toContain('CLI, VS Code, JetBrains, and other API tokens');
    expect(text).toContain('signs out every browser and mobile session, including this one');
    expect(text).toContain(
      'revoke a single Personal Access Token without resetting all tokens or signing out'
    );
    expect(text).toContain('Personal access tokens section');
  });

  it('disables Cancel and confirm while resetting, then signs out after success', async () => {
    if (!mounted) throw new Error('dialog was not mounted');
    const pending = Promise.withResolvers<unknown>();
    mockResetMutationFn.mockImplementationOnce(() => pending.promise);
    const dialog = openDialog(mounted.container);

    clickButton(dialog, 'Reset API Token');
    await flush();
    const resetButton = button(dialog, 'Resetting...');
    expect(resetButton.disabled).toBe(true);
    expect(button(dialog, 'Cancel').disabled).toBe(true);
    expect(mockResetMutationFn).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve({});
      await Promise.resolve();
    });
    await flush();

    expect(mockToastSuccess).toHaveBeenCalledWith(
      'All API tokens revoked and all sessions signed out. Redirecting to sign-in page...'
    );
    expect(mockSignOutBrowser).toHaveBeenCalledWith({ callbackUrl: '/users/sign_in' });
  });

  it('signs out on a non-retryable UNAUTHORIZED error without showing the retry banner', async () => {
    if (!mounted) throw new Error('dialog was not mounted');
    mockResetMutationFn.mockRejectedValueOnce({ data: { code: 'UNAUTHORIZED' } });
    const dialog = openDialog(mounted.container);

    clickButton(dialog, 'Reset API Token');
    await flush();

    expect(mockSignOutBrowser).toHaveBeenCalledWith({ callbackUrl: '/users/sign_in' });
    expect(dialog.textContent).not.toContain('The reset may not have completed');
  });

  it('shows the reload-and-retry message for retryable errors without signing out', async () => {
    if (!mounted) throw new Error('dialog was not mounted');
    mockResetMutationFn.mockRejectedValueOnce({ data: { code: 'INTERNAL_SERVER_ERROR' } });
    const dialog = openDialog(mounted.container);

    clickButton(dialog, 'Reset API Token');
    await flush();

    expect(dialog.textContent).toContain(
      'The reset may not have completed. Reload the page and try again.'
    );
    expect(mockSignOutBrowser).not.toHaveBeenCalled();
  });
});
