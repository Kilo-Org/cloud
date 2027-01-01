/* eslint-disable @typescript-eslint/no-require-imports -- @swc/jest does not hoist `jest.mock` above imports when `jest` is imported from `@jest/globals`. */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { installLinkedom } from '@/tests/setup/installLinkedom';
import type * as SubscriptionQuickActionsModule from './SubscriptionQuickActions';
import type { SubscriptionWithPeriod } from './types';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type ModalProps = {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
  isLoading: boolean;
  preferFallbackFocus?: boolean;
};

let mockCancelMutateAsync: (args: { organizationId: string }) => Promise<{ message: string }>;
let mockCancelPending = false;
let mockModalProps: ModalProps | undefined;

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));
jest.mock('@/components/ui/button', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    Button: ({
      children,
      variant: _variant,
      asChild,
      ...props
    }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
      variant?: string;
      asChild?: boolean;
    }) =>
      asChild
        ? ReactActual.createElement('span', null, children)
        : ReactActual.createElement('button', { type: 'button', ...props }, children),
  };
});
jest.mock('@/components/ui/card', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const block = (tag: string) =>
    function Block({
      children,
      ...props
    }: React.HTMLAttributes<HTMLElement> & { children?: React.ReactNode }) {
      return ReactActual.createElement(tag, props, children);
    };
  return {
    Card: ReactActual.forwardRef<
      HTMLDivElement,
      React.HTMLAttributes<HTMLDivElement> & { children?: React.ReactNode }
    >(({ children, ...props }, ref) =>
      ReactActual.createElement('div', { ...props, ref }, children)
    ),
    CardContent: block('div'),
    CardHeader: block('div'),
    CardTitle: block('h2'),
  };
});
jest.mock('next/link', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    __esModule: true,
    default: ({
      children,
      href,
      ...props
    }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
      ReactActual.createElement('a', { href, ...props }, children),
  };
});
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock('@/app/api/organizations/hooks', () => ({
  useCancelOrganizationSubscription: () => ({
    mutateAsync: (args: { organizationId: string }) => mockCancelMutateAsync(args),
    isPending: mockCancelPending,
  }),
  useChangeBillingCycle: () => ({
    mutateAsync: jest.fn(),
    isPending: false,
  }),
  useGetCustomerPortalUrl: () => ({
    mutateAsync: jest.fn(),
    isPending: false,
  }),
  useOrganizationWithMembers: () => ({ data: undefined }),
}));
jest.mock('@/lib/organizations/use-organization-read-only', () => ({
  useOrganizationReadOnly: () => false,
}));
jest.mock('./SeatChangeModal', () => ({ SeatChangeModal: () => null }));
jest.mock('./BillingCycleChangeDialog', () => ({ BillingCycleChangeDialog: () => null }));
jest.mock('./CancelSubscriptionModal', () => ({
  CancelSubscriptionModal: (props: ModalProps) => {
    mockModalProps = props;
    return null;
  },
}));

const { SubscriptionQuickActions } =
  require('./SubscriptionQuickActions') as typeof SubscriptionQuickActionsModule;
const { toast } = require('sonner') as {
  toast: { success: jest.Mock; error: jest.Mock };
};

const subscription = {
  id: 'sub_123',
  status: 'active',
  cancel_at: null,
  cancel_at_period_end: false,
  collection_method: 'charge_automatically',
  created: 1_700_000_000,
  ended_at: null,
  items: {
    data: [
      {
        id: 'si_123',
        price: {
          unit_amount: 2000,
          recurring: { interval: 'month' },
        },
        quantity: 1,
      },
    ],
  },
  schedule: null,
} as unknown as SubscriptionWithPeriod;

describe('SubscriptionQuickActions cancel focus preference', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let container: HTMLElement | undefined;

  beforeEach(() => {
    jest.clearAllMocks();
    mockCancelPending = false;
    mockModalProps = undefined;
    root = undefined;
    cleanup = undefined;
    container = undefined;
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  function renderComponent() {
    const dom = installLinkedom();
    cleanup = dom.cleanup;
    container = dom.container;
    root = createRoot(dom.container);
    act(() =>
      root?.render(
        React.createElement(SubscriptionQuickActions, {
          subscription,
          organizationId: 'org_123',
          userRole: 'owner',
        })
      )
    );
  }

  function findButton(label: string): HTMLElement {
    const button = Array.from(container?.querySelectorAll('button') ?? []).find(candidate =>
      candidate.textContent?.includes(label)
    );
    if (!button) throw new Error(`${label} button missing`);
    return button as HTMLElement;
  }

  it('keeps fallback focus preference false when cancellation rejects and the modal closes', async () => {
    mockCancelMutateAsync = jest.fn(async () => {
      throw new Error('Cancel failed');
    });
    renderComponent();

    act(() => findButton('Cancel Subscription').click());
    expect(mockModalProps?.isOpen).toBe(true);
    expect(mockModalProps?.preferFallbackFocus).toBe(false);

    await act(async () => {
      await mockModalProps?.onConfirm();
    });

    expect(toast.error).toHaveBeenCalledWith('Cancel failed');
    expect(toast.success).not.toHaveBeenCalled();
    expect(mockModalProps?.isOpen).toBe(true);
    expect(mockModalProps?.preferFallbackFocus).toBe(false);

    act(() => mockModalProps?.onClose());

    expect(mockModalProps?.isOpen).toBe(false);
    expect(mockModalProps?.preferFallbackFocus).toBe(false);
  });

  it('prefers fallback focus after a successful cancellation and resets on reopen', async () => {
    mockCancelMutateAsync = jest.fn(async () => ({ message: 'Subscription canceled' }));
    renderComponent();

    act(() => findButton('Cancel Subscription').click());
    expect(mockModalProps?.preferFallbackFocus).toBe(false);

    await act(async () => {
      await mockModalProps?.onConfirm();
    });

    expect(toast.success).toHaveBeenCalledWith('Subscription canceled');
    expect(toast.error).not.toHaveBeenCalled();
    expect(mockModalProps?.isOpen).toBe(false);
    expect(mockModalProps?.preferFallbackFocus).toBe(true);

    act(() => findButton('Cancel Subscription').click());

    expect(mockModalProps?.isOpen).toBe(true);
    expect(mockModalProps?.preferFallbackFocus).toBe(false);
  });
});
