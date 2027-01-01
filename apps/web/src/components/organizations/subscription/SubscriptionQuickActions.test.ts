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

const mockToast = {
  success: jest.fn(),
  error: jest.fn(),
};

const mockState: {
  cancel: {
    mutateAsync: jest.Mock<(input: { organizationId: string }) => Promise<{ message: string }>>;
    isPending: boolean;
  };
} = {
  cancel: {
    mutateAsync: jest.fn(),
    isPending: false,
  },
};

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));
jest.mock('sonner', () => ({ toast: mockToast }));
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children?: React.ReactNode }) =>
    React.createElement('a', { href }, children),
}));
jest.mock('@/lib/organizations/use-organization-read-only', () => ({
  useOrganizationReadOnly: () => false,
}));
jest.mock('@/app/api/organizations/hooks', () => ({
  useCancelOrganizationSubscription: () => mockState.cancel,
  useChangeBillingCycle: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useGetCustomerPortalUrl: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useOrganizationWithMembers: () => ({ data: undefined }),
}));
jest.mock('./SeatChangeModal', () => ({ SeatChangeModal: () => null }));
jest.mock('./BillingCycleChangeDialog', () => ({ BillingCycleChangeDialog: () => null }));
jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    asChild,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { asChild?: boolean }) =>
    asChild ? children : React.createElement('button', props, children),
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
  mockClosePrevented = false;
  mockToast.success.mockReset();
  mockToast.error.mockReset();
  mockState.cancel.isPending = false;
  mockState.cancel.mutateAsync.mockReset();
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

function makeSubscription(overrides: Partial<SubscriptionWithPeriod> = {}): SubscriptionWithPeriod {
  return {
    id: 'sub_1',
    status: 'active',
    cancel_at: null,
    cancel_at_period_end: false,
    collection_method: 'charge_automatically',
    created: 1,
    ended_at: null,
    schedule: null,
    current_period_start: 1_700_000_000,
    current_period_end: 1_700_000_000,
    items: {
      data: [
        {
          id: 'si_1',
          quantity: 2,
          price: {
            id: 'price_1',
            unit_amount: 1000,
            product: 'prod_1',
            recurring: { interval: 'month' },
          },
          current_period_end: 1_700_000_000,
        },
      ],
    },
    ...overrides,
  } as unknown as SubscriptionWithPeriod;
}

function getButton(container: HTMLElement, text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find(el =>
    el.textContent?.includes(text)
  );
  if (!button) throw new Error(`Button not found: ${text}`);
  return button as HTMLButtonElement;
}

function getQuickActionsCard(container: HTMLElement): HTMLElement {
  const card = Array.from(container.querySelectorAll('div')).find(
    el => el.getAttribute('tabindex') === '-1' && el.textContent?.includes('Quick Actions')
  );
  if (!card) throw new Error('Quick Actions card not found');
  return card as HTMLElement;
}

function renderQuickActions(root: Root, subscription: SubscriptionWithPeriod) {
  act(() =>
    root.render(
      createElement(SubscriptionQuickActions, {
        subscription,
        organizationId: 'org_1',
        userRole: 'owner',
      })
    )
  );
}

async function clickAndFlush(button: HTMLButtonElement) {
  await act(async () => {
    button.click();
    await Promise.resolve();
    await Promise.resolve();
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

  it('moves focus to the Quick Actions card after a confirmed cancel when the opener stays mounted', async () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    const subscription = makeSubscription();
    mockState.cancel.mutateAsync.mockResolvedValue({ message: 'Subscription canceled' });
    renderQuickActions(root, subscription);
    const card = getQuickActionsCard(dom.container);
    const cancelButton = getButton(dom.container, 'Cancel Subscription');
    cancelButton.focus();
    act(() => cancelButton.click());

    const confirmButton = getButton(dom.container, 'Yes, Cancel Subscription');
    await clickAndFlush(confirmButton);

    expect(mockToast.success).toHaveBeenCalledWith('Subscription canceled');
    expect(dom.document.querySelector('[role="dialog"]')).toBeNull();
    expect(mockClosePrevented).toBe(true);
    expect(dom.focused.at(-1)).toBe(card);
    expect(dom.document.activeElement).toBe(card);
  });

  it('moves focus to the Quick Actions card after a confirmed cancel when the opener unmounts', async () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    renderQuickActions(root, makeSubscription());
    const card = getQuickActionsCard(dom.container);
    const cancelButton = getButton(dom.container, 'Cancel Subscription');
    cancelButton.focus();
    act(() => cancelButton.click());

    renderQuickActions(root, makeSubscription({ cancel_at_period_end: true }));
    const cancelButtons = Array.from(dom.container.querySelectorAll('button')).filter(
      button => button.textContent?.trim() === 'Cancel Subscription'
    );
    expect(cancelButtons).toHaveLength(0);

    let resolveCancel!: (value: { message: string }) => void;
    mockState.cancel.mutateAsync.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveCancel = resolve;
        })
    );
    const confirmButton = getButton(dom.container, 'Yes, Cancel Subscription');
    act(() => confirmButton.click());
    await act(async () => {
      resolveCancel({ message: 'Subscription canceled' });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(dom.document.querySelector('[role="dialog"]')).toBeNull();
    expect(mockClosePrevented).toBe(true);
    expect(dom.focused.at(-1)).toBe(card);
    expect(dom.document.activeElement).toBe(card);
  });

  it('returns focus to the Cancel Subscription button when the modal is dismissed without confirming', async () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    renderQuickActions(root, makeSubscription());
    const cancelButton = getButton(dom.container, 'Cancel Subscription');
    cancelButton.focus();
    act(() => cancelButton.click());

    const keepButton = getButton(dom.container, 'Keep Subscription');
    await clickAndFlush(keepButton);

    expect(mockToast.success).not.toHaveBeenCalled();
    expect(dom.document.querySelector('[role="dialog"]')).toBeNull();
    expect(mockClosePrevented).toBe(true);
    expect(dom.focused.at(-1)).toBe(cancelButton);
    expect(dom.document.activeElement).toBe(cancelButton);
  });

  it('keeps the modal open and returns focus to the opener after a rejected cancel', async () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    mockState.cancel.mutateAsync.mockRejectedValue(new Error('Cancel failed'));
    renderQuickActions(root, makeSubscription());
    const cancelButton = getButton(dom.container, 'Cancel Subscription');
    cancelButton.focus();
    act(() => cancelButton.click());

    const confirmButton = getButton(dom.container, 'Yes, Cancel Subscription');
    await clickAndFlush(confirmButton);

    expect(mockToast.error).toHaveBeenCalledWith('Cancel failed');
    expect(dom.document.querySelector('[role="dialog"]')).not.toBeNull();

    const keepButton = getButton(dom.container, 'Keep Subscription');
    await clickAndFlush(keepButton);

    expect(mockClosePrevented).toBe(true);
    expect(dom.focused.at(-1)).toBe(cancelButton);
    expect(dom.document.activeElement).toBe(cancelButton);
  });

  it('resets the fallback preference when the modal is reopened after a successful cancel', async () => {
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    mockState.cancel.mutateAsync.mockResolvedValue({ message: 'Subscription canceled' });
    renderQuickActions(root, makeSubscription());
    const card = getQuickActionsCard(dom.container);
    const cancelButton = getButton(dom.container, 'Cancel Subscription');
    cancelButton.focus();
    act(() => cancelButton.click());
    await clickAndFlush(getButton(dom.container, 'Yes, Cancel Subscription'));
    expect(dom.document.activeElement).toBe(card);

    cancelButton.focus();
    act(() => cancelButton.click());
    await clickAndFlush(getButton(dom.container, 'Keep Subscription'));

    expect(mockClosePrevented).toBe(true);
    expect(dom.focused.at(-1)).toBe(cancelButton);
    expect(dom.document.activeElement).toBe(cancelButton);
  });
});
