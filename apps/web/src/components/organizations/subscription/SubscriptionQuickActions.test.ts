/* eslint-disable @typescript-eslint/no-require-imports -- @swc/jest does not hoist `jest.mock` above imports when `jest` is imported from `@jest/globals`. */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { installLinkedom } from '@/tests/setup/installLinkedom';
import type * as OrganizationHooks from '@/app/api/organizations/hooks';
import type * as SubscriptionQuickActionsModule from './SubscriptionQuickActions';
import type { SubscriptionWithPeriod } from './types';

const mockCloseEvent = {
  preventDefault: () => {
    mockClosePrevented = true;
  },
};
let mockClosePrevented = false;
let mockCancelMutateAsync: ReturnType<typeof jest.fn>;

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({
    href,
    children,
    ...props
  }: { href: string; children?: React.ReactNode } & Record<string, unknown>) =>
    React.createElement('a', { href, ...props }, children),
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    asChild,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { asChild?: boolean }) =>
    asChild
      ? React.createElement(React.Fragment, null, children)
      : React.createElement('button', props, children),
}));
jest.mock('@/components/ui/dialog', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const DialogContext = ReactActual.createContext<{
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
  }) =>
    ReactActual.createElement(DialogContext.Provider, { value: { open, onOpenChange } }, children);

  const DialogContent = ({
    children,
    onOpenAutoFocus,
    onCloseAutoFocus,
  }: {
    children?: React.ReactNode;
    onOpenAutoFocus?: () => void;
    onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
  }) => {
    const context = ReactActual.useContext(DialogContext);
    const contentRef = ReactActual.useRef<HTMLDivElement>(null);
    const openCallbackRef = ReactActual.useRef(onOpenAutoFocus);
    openCallbackRef.current = onOpenAutoFocus;
    const callbackRef = ReactActual.useRef(onCloseAutoFocus);
    callbackRef.current = onCloseAutoFocus;
    const wasOpenRef = ReactActual.useRef(false);
    ReactActual.useEffect(() => {
      const wasOpen = wasOpenRef.current;
      wasOpenRef.current = context.open;
      if (!wasOpen && context.open) {
        openCallbackRef.current?.();
        contentRef.current?.focus();
      } else if (wasOpen && !context.open) {
        callbackRef.current?.(mockCloseEvent);
      }
    });
    if (!context.open) return null;
    return ReactActual.createElement(
      'div',
      { role: 'dialog', tabIndex: -1, ref: contentRef },
      children
    );
  };

  const block =
    (tag: string) =>
    ({ children }: { children?: React.ReactNode }) =>
      ReactActual.createElement(tag, null, children);

  return {
    Dialog,
    DialogContent,
    DialogDescription: block('div'),
    DialogFooter: block('div'),
    DialogHeader: block('div'),
    DialogTitle: block('div'),
  };
});
jest.mock('./SeatChangeModal', () => ({ SeatChangeModal: () => null }));
jest.mock('./BillingCycleChangeDialog', () => ({ BillingCycleChangeDialog: () => null }));
jest.mock('@/app/api/organizations/hooks', () => ({
  useCancelOrganizationSubscription: jest.fn(),
  useChangeBillingCycle: jest.fn(),
  useGetCustomerPortalUrl: jest.fn(),
  useOrganizationWithMembers: jest.fn(),
  useOrganizationTrialStatus: jest.fn(),
}));

// @swc/jest compiles JSX with the classic runtime, which reads React from scope.
Object.assign(globalThis, { React });

const hooks = require('@/app/api/organizations/hooks') as typeof OrganizationHooks;
const { toast } = require('sonner') as {
  toast: { success: ReturnType<typeof jest.fn>; error: ReturnType<typeof jest.fn> };
};
const { SubscriptionQuickActions } =
  require('./SubscriptionQuickActions') as typeof SubscriptionQuickActionsModule;

const mockedUseCancelOrganizationSubscription = jest.mocked(
  hooks.useCancelOrganizationSubscription
);
const mockedUseChangeBillingCycle = jest.mocked(hooks.useChangeBillingCycle);
const mockedUseGetCustomerPortalUrl = jest.mocked(hooks.useGetCustomerPortalUrl);
const mockedUseOrganizationWithMembers = jest.mocked(hooks.useOrganizationWithMembers);
const mockedUseOrganizationTrialStatus = jest.mocked(hooks.useOrganizationTrialStatus);

const subscription = {
  id: 'sub_test',
  status: 'active',
  cancel_at: null,
  cancel_at_period_end: false,
  collection_method: 'charge_automatically',
  created: 1700000000,
  ended_at: null,
  items: {
    data: [
      {
        id: 'si_seat',
        quantity: 2,
        price: {
          id: 'price_seat',
          unit_amount: 2000,
          product: 'prod_seat',
          recurring: { interval: 'month' },
        },
      },
    ],
  },
  schedule: null,
  current_period_start: 1700000000,
  current_period_end: 1702592000,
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

function renderQuickActions(root: Root) {
  act(() =>
    root.render(
      React.createElement(SubscriptionQuickActions, {
        subscription,
        organizationId: 'org_test',
        userRole: 'owner',
        paidSeatItemId: 'si_seat',
      })
    )
  );
}

function findButton(container: HTMLElement, label: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    button => button.textContent?.trim() === label
  );
  if (!match) throw new Error(`Button "${label}" not found`);
  return match as HTMLButtonElement;
}

function findQuickActionsCard(container: HTMLElement): HTMLElement {
  const title = Array.from(container.querySelectorAll('div')).find(
    element => element.textContent?.trim() === 'Quick Actions'
  );
  if (!title) throw new Error('Quick Actions title not found');
  let node = title.parentElement;
  while (node && node !== container) {
    if (node.getAttribute('tabindex') === '-1' || node.tabIndex === -1) return node;
    node = node.parentElement;
  }
  throw new Error('Quick Actions card not found');
}

async function clickAsync(container: HTMLElement, label: string) {
  const button = findButton(container, label);
  await act(async () => {
    button.click();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('SubscriptionQuickActions cancellation focus', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  beforeEach(() => {
    jest.clearAllMocks();
    mockClosePrevented = false;
    mockCancelMutateAsync = jest.fn();
    mockedUseCancelOrganizationSubscription.mockReturnValue({
      mutateAsync: mockCancelMutateAsync,
      isPending: false,
    } as unknown as ReturnType<typeof hooks.useCancelOrganizationSubscription>);
    mockedUseChangeBillingCycle.mockReturnValue({
      mutateAsync: jest.fn(),
      isPending: false,
    } as unknown as ReturnType<typeof hooks.useChangeBillingCycle>);
    mockedUseGetCustomerPortalUrl.mockReturnValue({
      mutateAsync: jest.fn(),
      isPending: false,
    } as unknown as ReturnType<typeof hooks.useGetCustomerPortalUrl>);
    mockedUseOrganizationWithMembers.mockReturnValue({
      data: undefined,
    } as unknown as ReturnType<typeof hooks.useOrganizationWithMembers>);
    mockedUseOrganizationTrialStatus.mockReturnValue('subscribed');
    root = undefined;
    cleanup = undefined;
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  it('moves focus to the Quick Actions card after a successful cancellation', async () => {
    mockCancelMutateAsync.mockResolvedValue({ message: 'Subscription canceled' });
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    renderQuickActions(root);

    const card = findQuickActionsCard(dom.container);
    expect(card.getAttribute('tabindex')).toBe('-1');
    const opener = findButton(dom.container, 'Cancel Subscription');
    expect(card.contains(opener)).toBe(true);
    opener.focus();
    act(() => opener.click());
    expect(dom.container.querySelector('[role="dialog"]')).not.toBeNull();

    await clickAsync(dom.container, 'Yes, Cancel Subscription');

    expect(mockCancelMutateAsync).toHaveBeenCalledWith({ organizationId: 'org_test' });
    expect(toast.success).toHaveBeenCalledWith('Subscription canceled');
    expect(dom.container.querySelector('[role="dialog"]')).toBeNull();
    expect(opener.isConnected).toBe(true);
    expect(mockClosePrevented).toBe(true);
    expect(dom.focused.at(-1)).toBe(card);
    expect(dom.document.activeElement).toBe(card);
  });

  it('returns focus to the opener after a failed cancellation is dismissed', async () => {
    mockCancelMutateAsync.mockRejectedValue(new Error('cancel failed'));
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    renderQuickActions(root);

    const opener = findButton(dom.container, 'Cancel Subscription');
    opener.focus();
    act(() => opener.click());

    await clickAsync(dom.container, 'Yes, Cancel Subscription');

    expect(toast.error).toHaveBeenCalledWith('cancel failed');
    expect(toast.success).not.toHaveBeenCalled();
    expect(dom.container.querySelector('[role="dialog"]')).not.toBeNull();

    act(() => findButton(dom.container, 'Keep Subscription').click());

    expect(dom.container.querySelector('[role="dialog"]')).toBeNull();
    expect(mockClosePrevented).toBe(true);
    expect(dom.focused.at(-1)).toBe(opener);
    expect(dom.document.activeElement).toBe(opener);
  });

  it('returns focus to the opener when reopened after a successful cancellation', async () => {
    mockCancelMutateAsync.mockResolvedValue({ message: 'Subscription canceled' });
    const dom = installDomWithFocus();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    renderQuickActions(root);

    const card = findQuickActionsCard(dom.container);
    const opener = findButton(dom.container, 'Cancel Subscription');
    opener.focus();
    act(() => opener.click());
    await clickAsync(dom.container, 'Yes, Cancel Subscription');
    expect(dom.document.activeElement).toBe(card);

    opener.focus();
    act(() => opener.click());
    expect(dom.container.querySelector('[role="dialog"]')).not.toBeNull();

    act(() => findButton(dom.container, 'Keep Subscription').click());

    expect(dom.container.querySelector('[role="dialog"]')).toBeNull();
    expect(dom.focused.at(-1)).toBe(opener);
    expect(dom.document.activeElement).toBe(opener);
  });
});
