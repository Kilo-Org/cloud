import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { installLinkedom } from '@/tests/setup/installLinkedom';
import type { SubscriptionQuickActions as SubscriptionQuickActionsComponent } from './SubscriptionQuickActions';
import type { SubscriptionWithPeriod } from './types';

// @swc/jest compiles JSX with the classic runtime, which reads React from scope.
(globalThis as typeof globalThis & { React: typeof React }).React = React;

let mockClosePrevented = false;
const mockCloseEvent = {
  preventDefault: () => {
    mockClosePrevented = true;
  },
};

const mockCancelMutateAsync = jest.fn(async (_input: { organizationId: string }) => ({
  message: 'Subscription canceled',
}));
const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();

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
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    React.createElement('a', { ...props, href }, children),
}));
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
  function Dialog({ open, children }: { open: boolean; children?: React.ReactNode }) {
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
    DialogDescription: block('div'),
    DialogFooter: block('div'),
    DialogHeader: block('div'),
    DialogTitle: block('h2'),
  };
});
jest.mock('@/app/api/organizations/hooks', () => ({
  useCancelOrganizationSubscription: () => ({
    mutateAsync: mockCancelMutateAsync,
    isPending: false,
  }),
  useGetCustomerPortalUrl: () => ({
    mutateAsync: jest.fn(async () => ({ url: 'https://example.com' })),
    isPending: false,
  }),
  useOrganizationWithMembers: () => ({ data: null }),
  useChangeBillingCycle: () => ({
    mutateAsync: jest.fn(async () => ({ message: 'Billing cycle changed' })),
    isPending: false,
  }),
}));
jest.mock('@/lib/organizations/use-organization-read-only', () => ({
  useOrganizationReadOnly: () => false,
}));
jest.mock('./SeatChangeModal', () => ({ SeatChangeModal: () => null }));
jest.mock('./BillingCycleChangeDialog', () => ({ BillingCycleChangeDialog: () => null }));

let SubscriptionQuickActions!: typeof SubscriptionQuickActionsComponent;

beforeAll(async () => {
  ({ SubscriptionQuickActions } = await import('./SubscriptionQuickActions'));
});

beforeEach(() => {
  mockClosePrevented = false;
  mockCancelMutateAsync.mockReset();
  mockCancelMutateAsync.mockResolvedValue({ message: 'Subscription canceled' });
  mockToastSuccess.mockClear();
  mockToastError.mockClear();
});

function makeSubscription(overrides: Partial<SubscriptionWithPeriod> = {}): SubscriptionWithPeriod {
  return {
    id: 'sub_1',
    status: 'active',
    cancel_at: null,
    cancel_at_period_end: false,
    collection_method: 'charge_automatically',
    created: 1700000000,
    ended_at: null,
    current_period_start: 1700000000,
    current_period_end: 1893456000,
    schedule: null,
    items: {
      data: [
        {
          id: 'si_1',
          quantity: 2,
          current_period_start: 1700000000,
          current_period_end: 1893456000,
          price: {
            id: 'price_1',
            product: 'prod_1',
            unit_amount: 1000,
            recurring: { interval: 'month' },
          },
        },
      ],
    },
    ...overrides,
  } as unknown as SubscriptionWithPeriod;
}

function installDomWithFocus() {
  const dom = installLinkedom();
  let active: Element | null = null;
  const setActive = (element: Element) => {
    active = element;
  };
  Object.defineProperty(dom.document, 'activeElement', {
    configurable: true,
    get: () => active ?? dom.document.body,
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, 'focus', {
    configurable: true,
    value(this: Element) {
      setActive(this);
    },
  });
  return dom;
}

function renderQuickActions(root: Root, subscription: SubscriptionWithPeriod) {
  act(() =>
    root.render(
      createElement(SubscriptionQuickActions, {
        subscription,
        organizationId: 'org-1',
        userRole: 'owner',
        paidSeatItemId: 'si_1',
      })
    )
  );
}

function findButton(container: ParentNode, label: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find(
    element => element.textContent?.trim() === label
  );
  if (!button) throw new Error(`Missing button: ${label}`);
  return button as HTMLButtonElement;
}

function getCard(container: ParentNode): HTMLElement {
  const card = container.querySelector('[tabindex="-1"]');
  if (!card) throw new Error('Quick Actions card missing');
  return card as HTMLElement;
}

function openCancelDialog(container: ParentNode): HTMLButtonElement {
  const trigger = findButton(container, 'Cancel Subscription');
  trigger.focus();
  act(() => {
    trigger.click();
  });
  return trigger;
}

async function flush() {
  await act(async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
  });
}

describe('SubscriptionQuickActions cancel focus fallback', () => {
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

  it('moves focus to the Quick Actions card after a confirmed cancel while the trigger stays connected', async () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    renderQuickActions(root, makeSubscription());
    const card = getCard(dom.container);
    const trigger = openCancelDialog(dom.container);

    act(() => {
      findButton(dom.container, 'Yes, Cancel Subscription').click();
    });
    await flush();

    expect(mockCancelMutateAsync).toHaveBeenCalledWith({ organizationId: 'org-1' });
    expect(mockToastSuccess).toHaveBeenCalledWith('Subscription canceled');
    expect(dom.document.body.contains(trigger)).toBe(true);
    expect(dom.container.querySelector('[role="dialog"]')).toBeNull();
    expect(mockClosePrevented).toBe(true);
    expect(dom.document.activeElement).toBe(card);
  });

  it('moves focus to the Quick Actions card after a confirmed cancel when the trigger unmounts', async () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    renderQuickActions(root, makeSubscription());
    const trigger = openCancelDialog(dom.container);

    renderQuickActions(root, makeSubscription({ cancel_at_period_end: true }));
    const card = getCard(dom.container);
    expect(dom.document.body.contains(trigger)).toBe(false);

    act(() => {
      findButton(dom.container, 'Yes, Cancel Subscription').click();
    });
    await flush();

    expect(mockToastSuccess).toHaveBeenCalledWith('Subscription canceled');
    expect(dom.container.querySelector('[role="dialog"]')).toBeNull();
    expect(mockClosePrevented).toBe(true);
    expect(dom.document.activeElement).toBe(card);
  });

  it('returns focus to the trigger when the cancel dialog is dismissed without confirming', () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    renderQuickActions(root, makeSubscription());
    const trigger = openCancelDialog(dom.container);

    act(() => {
      findButton(dom.container, 'Keep Subscription').click();
    });

    expect(mockCancelMutateAsync).not.toHaveBeenCalled();
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(dom.container.querySelector('[role="dialog"]')).toBeNull();
    expect(mockClosePrevented).toBe(true);
    expect(dom.document.activeElement).toBe(trigger);
  });

  it('returns focus to the trigger after a failed cancel mutation is dismissed', async () => {
    mockCancelMutateAsync.mockRejectedValueOnce(new Error('billing failure'));
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    renderQuickActions(root, makeSubscription());
    const trigger = openCancelDialog(dom.container);

    act(() => {
      findButton(dom.container, 'Yes, Cancel Subscription').click();
    });
    await flush();

    expect(mockToastError).toHaveBeenCalledWith('billing failure');
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(dom.container.querySelector('[role="dialog"]')).not.toBeNull();

    act(() => {
      findButton(dom.container, 'Keep Subscription').click();
    });

    expect(dom.container.querySelector('[role="dialog"]')).toBeNull();
    expect(mockClosePrevented).toBe(true);
    expect(dom.document.activeElement).toBe(trigger);
  });

  it('resets the fallback preference when reopening after a confirmed cancel', async () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    renderQuickActions(root, makeSubscription());
    const card = getCard(dom.container);
    const trigger = openCancelDialog(dom.container);

    act(() => {
      findButton(dom.container, 'Yes, Cancel Subscription').click();
    });
    await flush();
    expect(dom.document.activeElement).toBe(card);

    const reopenedTrigger = openCancelDialog(dom.container);
    expect(reopenedTrigger).toBe(trigger);
    act(() => {
      findButton(dom.container, 'Keep Subscription').click();
    });

    expect(dom.container.querySelector('[role="dialog"]')).toBeNull();
    expect(mockClosePrevented).toBe(true);
    expect(dom.document.activeElement).toBe(trigger);
  });
});
