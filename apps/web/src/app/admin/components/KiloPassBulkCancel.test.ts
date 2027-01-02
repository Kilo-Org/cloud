import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type BulkCancelInput = { emails: string[]; reason: string; refundLatestPayment: boolean };
type BulkCancelOutcome = {
  summary: {
    total: number;
    cancelled: number;
    skipped: number;
    errored: number;
    totalRefundedCents: number;
  };
  results: Array<{
    email: string;
    userId: string | null;
    status: 'cancelled_and_refunded';
    refundedAmountCents: number | null;
    balanceResetAmountUsd: number | null;
    blockOutcome: string | null;
    error: string | null;
  }>;
};

const mockMutationFn = jest.fn<(input: BulkCancelInput) => Promise<BulkCancelOutcome>>();
const mockToast = { success: jest.fn(), error: jest.fn(), info: jest.fn(), warning: jest.fn() };

jest.mock('sonner', () => ({
  toast: mockToast,
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      kiloPass: {
        cancelAndRefundKiloPassBulk: {
          mutationOptions: (options?: Record<string, unknown>) => ({
            ...options,
            mutationFn: mockMutationFn,
          }),
        },
      },
    },
  }),
}));

jest.mock('@/components/ui/input', () => ({
  Input: ({ onChange, ...props }: ComponentProps<'input'>) =>
    createElement('input', { ...props, onInput: onChange }),
}));

jest.mock('@/components/ui/textarea', () => ({
  Textarea: ({ onChange, ...props }: ComponentProps<'textarea'>) =>
    createElement('textarea', { ...props, onInput: onChange }),
}));

jest.mock('@/components/ui/alert-dialog', () => ({
  AlertDialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? createElement('div', { role: 'alertdialog' }, children) : null,
  AlertDialogContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  AlertDialogHeader: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  AlertDialogFooter: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  AlertDialogTitle: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  AlertDialogDescription: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  AlertDialogCancel: ({ children }: { children?: ReactNode }) =>
    createElement('button', null, children),
  AlertDialogAction: ({
    children,
    onClick,
    disabled,
  }: {
    children?: ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => createElement('button', { onClick, disabled, 'data-action': 'confirm' }, children),
}));

jest.mock('@/app/admin/useAdminPermissions', () => ({
  useAdminPermissions: () => ({
    isSuperadmin: true,
    isPermissionResolved: true,
    isError: false,
  }),
}));

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => createElement('a', null, children),
}));

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<html><body><div id="root"></div></body></html>'
  );
  document.oninput = null;
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  const globals = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries(globals)) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  return {
    container: container as HTMLElement,
    window,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

describe('KiloPassBulkCancel', () => {
  let dom: ReturnType<typeof installDom>;
  let root: Root;

  beforeEach(() => {
    dom = installDom();
    root = null as unknown as Root;
  });

  afterEach(() => {
    try {
      if (root) act(() => root.unmount());
    } finally {
      dom.cleanup();
    }
  });

  async function renderComponent() {
    const { createRoot } = await import('react-dom/client');
    const { KiloPassBulkCancel } = await import('./KiloPassBulkCancel');
    const queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false, gcTime: Infinity } },
    });
    await act(async () => {
      root = createRoot(dom.container);
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(KiloPassBulkCancel)
        )
      );
    });
    return queryClient;
  }

  function dispatchStorage(key: string, newValue: string, storageArea: unknown = null) {
    act(() => {
      const event = new dom.window.Event('storage');
      Object.assign(event, { key, newValue, storageArea });
      dom.window.dispatchEvent(event);
    });
  }

  function setField(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
    field.value = value;
    field.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  }

  const signOutValue = JSON.stringify({
    event: 'session',
    data: { trigger: 'signout' },
    timestamp: 1,
  });

  const completedOutcome: BulkCancelOutcome = {
    summary: { total: 1, cancelled: 1, skipped: 0, errored: 0, totalRefundedCents: 1200 },
    results: [
      {
        email: 'customer@example.com',
        userId: 'user_123',
        status: 'cancelled_and_refunded',
        refundedAmountCents: 1200,
        balanceResetAmountUsd: 4.5,
        blockOutcome: 'blocked',
        error: null,
      },
    ],
  };

  async function submitBulkCancel() {
    const emails = dom.container.querySelector<HTMLTextAreaElement>('textarea#emails');
    const reason = dom.container.querySelector<HTMLInputElement>('input#reason');
    if (!emails || !reason) throw new Error('Missing bulk cancel form controls');
    await act(async () => {
      setField(emails, 'customer@example.com');
      setField(reason, 'private reason');
    });
    const submit = [...dom.container.querySelectorAll<HTMLButtonElement>('button')].find(button =>
      button.textContent?.includes('Cancel + refund + block')
    );
    if (!submit) throw new Error('Missing submit button');
    await act(async () => {
      submit.click();
    });
    const confirm = dom.container.querySelector<HTMLButtonElement>('[data-action="confirm"]');
    if (!confirm) throw new Error('Missing confirm action');
    await act(async () => {
      confirm.click();
    });
  }

  it('clears populated input and results on a peer-tab sign-out notice', async () => {
    mockMutationFn.mockReset().mockResolvedValueOnce(completedOutcome);
    const queryClient = await renderComponent();
    try {
      await submitBulkCancel();
      expect(dom.container.querySelector<HTMLTextAreaElement>('textarea#emails')?.value).toBe(
        'customer@example.com'
      );
      expect(dom.container.querySelector<HTMLInputElement>('input#reason')?.value).toBe(
        'private reason'
      );
      expect(dom.container.textContent).toContain('Results');
      expect(dom.container.textContent).toContain('customer@example.com');

      dispatchStorage('unrelated-key', 'value');
      dispatchStorage('nextauth.message', signOutValue, {});
      expect(dom.container.textContent).toContain('customer@example.com');

      dispatchStorage('nextauth.message', signOutValue);
      expect(dom.container.textContent).toBe('');
    } finally {
      queryClient.clear();
    }
  });

  it('suppresses mutation feedback when an in-flight request settles after peer-tab sign-out', async () => {
    let resolveMutation: (outcome: BulkCancelOutcome) => void = () => {};
    mockMutationFn.mockReset().mockReturnValueOnce(
      new Promise(resolve => {
        resolveMutation = resolve;
      })
    );
    mockToast.success.mockClear();
    mockToast.error.mockClear();
    const queryClient = await renderComponent();
    try {
      await submitBulkCancel();
      expect(mockMutationFn).toHaveBeenCalledTimes(1);

      dispatchStorage('nextauth.message', signOutValue);
      expect(dom.container.textContent).toBe('');

      await act(async () => {
        resolveMutation(completedOutcome);
        await Promise.resolve();
      });
      expect(mockToast.success).not.toHaveBeenCalled();
      expect(mockToast.error).not.toHaveBeenCalled();
      expect(dom.container.textContent).toBe('');
    } finally {
      queryClient.clear();
    }
  });
});
