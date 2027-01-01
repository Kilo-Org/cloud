import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { installLinkedom } from '@/tests/setup/installLinkedom';
import type { SubscriptionQuickActions as SubscriptionQuickActionsComponent } from './SubscriptionQuickActions';
import type { SubscriptionWithPeriod } from './types';

// @swc/jest compiles JSX with the classic runtime, which reads React from scope.
(globalThis as typeof globalThis & { React: typeof React }).React = React;

let mockDialogOnOpenChange: ((open: boolean) => void) | undefined;
let mockClosePrevented = false;
let mockCancelIsPending = false;

const mockToastSuccess = jest.fn<(...args: unknown[]) => void>();
const mockToastError = jest.fn<(...args: unknown[]) => void>();
const mockCancelMutateAsync = jest.fn<(args: unknown) => Promise<{ message: string }>>();
const mockChangeBillingCycleMutateAsync =
  jest.fn<(args: unknown) => Promise<{ message: string }>>();
const mockGetCustomerPortalUrlMutateAsync = jest.fn<(args: unknown) => Promise<{ url: string }>>();

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));
jest.mock('sonner', () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}));
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({
    children,
    href,
    ...props
  }: {
    children?: React.ReactNode;
    href: string;
  } & React.AnchorHTMLAttributes<HTMLAnchorElement>) =>
    React.createElement('a', { href, ...props }, children),
}));
jest.mock('@/app/api/organizations/hooks', () => ({
  useCancelOrganizationSubscription: () => ({
    mutateAsync: mockCancelMutateAsync,
    isPending: mockCancelIsPending,
  }),
  useChangeBillingCycle: () => ({
    mutateAsync: mockChangeBillingCycleMutateAsync,
    isPending: false,
  }),
  useGetCustomerPortalUrl: () => ({
    mutateAsync: mockGetCustomerPortalUrlMutateAsync,
    isPending: false,
  }),
  useOrganizationWithMembers: () => ({ data: undefined }),
}));
jest.mock('@/lib/organizations/use-organization-read-only', () => ({
  useOrganizationReadOnly: () => false,
}));
jest.mock('@/components/ui/card', () => {
  const Card = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
    (props, ref) => React.createElement('div', { ...props, ref })
  );
  Card.displayName = 'Card';

  const block = (tag: string) =>
    function Block({
      children,
      ...props
    }: React.HTMLAttributes<HTMLElement> & { children?: React.ReactNode }) {
      return React.createElement(tag, props, children);
    };

  return {
    Card,
    CardContent: block('div'),
    CardHeader: block('div'),
    CardTitle: block('div'),
  };
});
jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    asChild,
    variant: _variant,
    size: _size,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
    asChild?: boolean;
    variant?: string;
    size?: string;
  }) =>
    asChild
      ? React.createElement(React.Fragment, null, children)
      : React.createElement('button', { type: 'button', ...props }, children),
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
        callbacks.current.onCloseAutoFocus?.({
          preventDefault: () => {
            mockClosePrevented = true;
          },
        });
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

let SubscriptionQuickActions!: typeof SubscriptionQuickActionsComponent;

beforeAll(async () => {
  ({ SubscriptionQuickActions } = await import('./SubscriptionQuickActions'));
});

beforeEach(() => {
  mockDialogOnOpenChange = undefined;
  mockClosePrevented = false;
  mockCancelIsPending = false;
  mockToastSuccess.mockClear();
  mockToastError.mockClear();
  mockCancelMutateAsync.mockReset();
  mockChangeBillingCycleMutateAsync.mockReset();
  mockGetCustomerPortalUrlMutateAsync.mockReset();
});

const subscription = {
  id: 'sub_test',
  status: 'active',
  cancel_at: null,
  cancel_at_period_end: false,
  ended_at: null,
  collection_method: 'charge_automatically',
  created: 1,
  schedule: null,
  items: { data: [] },
} as unknown as SubscriptionWithPeriod;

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

function findButton(dom: ReturnType<typeof installDomWithFocus>, label: string): HTMLButtonElement {
  const button = Array.from(dom.document.querySelectorAll('button')).find(
    candidate => candidate.textContent?.trim() === label
  );
  if (!button) throw new Error(`Button not found: ${label}`);
  return button as HTMLButtonElement;
}

function getCard(dom: ReturnType<typeof installDomWithFocus>): HTMLElement {
  const card = dom.container.firstElementChild;
  if (!(card instanceof dom.window.HTMLElement)) throw new Error('Quick Actions card missing');
  return card;
}

describe('SubscriptionQuickActions cancellation focus handoff', () => {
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

  function renderQuickActions(
    dom: ReturnType<typeof installDomWithFocus>,
    subscriptionOverride: SubscriptionWithPeriod = subscription
  ) {
    if (!root) root = createRoot(dom.container);
    act(() =>
      root?.render(
        createElement(SubscriptionQuickActions, {
          subscription: subscriptionOverride,
          organizationId: 'org_1',
          userRole: 'owner',
        })
      )
    );
  }

  async function openCancellationModal(
    dom: ReturnType<typeof installDomWithFocus>
  ): Promise<HTMLButtonElement> {
    const opener = findButton(dom, 'Cancel Subscription');
    opener.focus();
    act(() => {
      opener.click();
    });
    expect(dom.document.querySelector('[role="dialog"]')).not.toBeNull();
    return opener;
  }

  it('moves focus to the Quick Actions card after a successful cancellation', async () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    mockCancelMutateAsync.mockResolvedValue({ message: 'Subscription canceled' });
    renderQuickActions(dom);
    const card = getCard(dom);
    expect(card.getAttribute('tabindex')).toBe('-1');
    await openCancellationModal(dom);

    await act(async () => {
      findButton(dom, 'Yes, Cancel Subscription').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockCancelMutateAsync).toHaveBeenCalledWith({ organizationId: 'org_1' });
    expect(mockToastSuccess).toHaveBeenCalledWith('Subscription canceled');
    expect(mockToastError).not.toHaveBeenCalled();
    expect(dom.document.querySelector('[role="dialog"]')).toBeNull();
    expect(mockClosePrevented).toBe(true);
    expect(dom.focused.at(-1)).toBe(card);
    expect(dom.document.activeElement).toBe(card);
  });

  it('returns focus to the opener when the modal is dismissed without confirming', async () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    renderQuickActions(dom);
    const card = getCard(dom);
    const opener = await openCancellationModal(dom);

    act(() => {
      findButton(dom, 'Keep Subscription').click();
    });

    expect(mockCancelMutateAsync).not.toHaveBeenCalled();
    expect(dom.document.querySelector('[role="dialog"]')).toBeNull();
    expect(mockClosePrevented).toBe(true);
    expect(dom.document.activeElement).toBe(opener);
    expect(dom.document.activeElement).not.toBe(card);
  });

  it('ignores dismissal requests while the cancellation request is pending', async () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    mockCancelIsPending = true;
    renderQuickActions(dom);
    await openCancellationModal(dom);
    expect(mockDialogOnOpenChange).toBeDefined();

    act(() => {
      mockDialogOnOpenChange?.(false);
    });

    expect(mockCancelMutateAsync).not.toHaveBeenCalled();
    expect(dom.document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it('falls back to the card when the opener unmounts before dismissal', async () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    renderQuickActions(dom);
    const card = getCard(dom);
    const opener = await openCancellationModal(dom);

    const canceledSubscription = {
      ...subscription,
      status: 'canceled',
    } as unknown as SubscriptionWithPeriod;
    renderQuickActions(dom, canceledSubscription);
    expect(opener.isConnected).toBe(false);

    act(() => {
      findButton(dom, 'Keep Subscription').click();
    });

    expect(dom.document.querySelector('[role="dialog"]')).toBeNull();
    expect(dom.document.activeElement).toBe(card);
    expect(dom.document.activeElement).not.toBe(opener);
  });

  it('falls back to the card when the opener is disabled before dismissal', async () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    renderQuickActions(dom);
    const card = getCard(dom);
    const opener = await openCancellationModal(dom);

    opener.disabled = true;
    act(() => {
      findButton(dom, 'Keep Subscription').click();
    });

    expect(dom.document.querySelector('[role="dialog"]')).toBeNull();
    expect(dom.document.activeElement).toBe(card);
    expect(dom.document.activeElement).not.toBe(opener);
  });

  it('resets the card fallback preference when cancellation is reopened after a success', async () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    mockCancelMutateAsync.mockResolvedValue({ message: 'Subscription canceled' });
    renderQuickActions(dom);
    const card = getCard(dom);
    await openCancellationModal(dom);

    await act(async () => {
      findButton(dom, 'Yes, Cancel Subscription').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(dom.document.activeElement).toBe(card);

    const opener = await openCancellationModal(dom);
    act(() => {
      findButton(dom, 'Keep Subscription').click();
    });

    expect(dom.document.querySelector('[role="dialog"]')).toBeNull();
    expect(dom.document.activeElement).toBe(opener);
    expect(dom.document.activeElement).not.toBe(card);
  });

  it('keeps the modal open and restores opener focus when cancellation fails', async () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    mockCancelMutateAsync.mockRejectedValueOnce(new Error('Cancellation failed'));
    renderQuickActions(dom);
    const card = getCard(dom);
    const opener = await openCancellationModal(dom);

    await act(async () => {
      findButton(dom, 'Yes, Cancel Subscription').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockToastError).toHaveBeenCalledWith('Cancellation failed');
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(dom.document.querySelector('[role="dialog"]')).not.toBeNull();

    act(() => {
      findButton(dom, 'Keep Subscription').click();
    });

    expect(dom.document.querySelector('[role="dialog"]')).toBeNull();
    expect(dom.document.activeElement).toBe(opener);
    expect(dom.document.activeElement).not.toBe(card);
  });
});
