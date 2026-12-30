import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { MAX_ORGANIZATION_SEATS_MESSAGE } from '@kilocode/web-shared/lib/organizations/constants';

const mockMutateAsync = jest.fn<(input: unknown) => Promise<{ url?: string }>>();
const mockToastError = jest.fn();
const mockCapture = jest.fn();
let mockSeatUsageData: { usedSeats: number } | undefined = { usedSeats: 5 };
let mockResubscribeDefaultsData:
  | { defaultSeatCount: number; billingCycle: 'annual' | 'monthly' }
  | undefined;
// Jest factories cannot close over module imports, so share createElement here.
const mockReact = { createElement: React.createElement };

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationSeatUsage: () => ({ data: mockSeatUsageData }),
  useResubscribeDefaults: () => ({ data: mockResubscribeDefaultsData }),
  useOrganizationSubscriptionLink: () => ({ mutateAsync: mockMutateAsync }),
}));
jest.mock('posthog-js/react', () => ({ usePostHog: () => ({ capture: mockCapture }) }));
jest.mock('sonner', () => ({ toast: { error: mockToastError, success: jest.fn() } }));
jest.mock('@/components/ui/dialog', () => {
  const Box = ({ children }: { children?: React.ReactNode }) =>
    mockReact.createElement('div', null, children);
  return { Dialog: Box, DialogContent: Box, DialogTitle: Box };
});
jest.mock('@/components/Button', () => ({
  Button: (props: {
    children?: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
    type?: 'button' | 'submit';
  }) =>
    mockReact.createElement(
      'button',
      { type: props.type ?? 'button', onClick: props.onClick, disabled: props.disabled },
      props.children
    ),
}));
jest.mock('./subscription/PlanCard', () => ({ PlanCard: () => null }));

const PROPS = {
  open: true,
  onOpenChange: jest.fn(),
  organizationId: 'org-1',
  organizationName: 'Acme',
  currentPlan: 'teams' as const,
};

async function withUpgradeTrialDialog(
  run: (clickPurchase: () => Promise<void>, getButton: () => HTMLButtonElement) => Promise<void>
) {
  const requireHere = createRequire(__filename);
  const requireNext = createRequire(requireHere.resolve('next/package.json'));
  const { parseHTML } = requireNext('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { href: 'https://example.test/' },
  });

  const globals = {
    window,
    document,
    React,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries(globals)) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }

  try {
    // React DOM probes the DOM when it loads, so install the test window first.
    const { createRoot } = await import('react-dom/client');
    const { UpgradeTrialDialog } = await import('./UpgradeTrialDialog');
    const container = document.getElementById('root');
    if (!container) throw new Error('Missing dialog root');

    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(UpgradeTrialDialog, PROPS));
      });
      const button = Array.from(container.querySelectorAll('button')).find(candidate =>
        candidate.textContent?.includes('Purchase Teams Plan')
      );
      if (!button) throw new Error('Purchase button missing');

      await run(
        async () => {
          await act(async () => {
            (button as HTMLButtonElement).click();
            await Promise.resolve();
            await Promise.resolve();
          });
        },
        () => button as HTMLButtonElement
      );
    } finally {
      await act(async () => root.unmount());
    }
  } finally {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

afterEach(() => {
  jest.clearAllMocks();
  mockSeatUsageData = { usedSeats: 5 };
  mockResubscribeDefaultsData = undefined;
});

describe('UpgradeTrialDialog checkout handling', () => {
  test('keeps above-maximum resubscribe defaults visible and requires enterprise support', async () => {
    mockResubscribeDefaultsData = { defaultSeatCount: 150, billingCycle: 'annual' };

    await withUpgradeTrialDialog(async (_clickPurchase, getButton) => {
      const input = getButton().ownerDocument.getElementById(
        'seat-count'
      ) as HTMLInputElement | null;
      expect(input?.value).toBe('150');
      expect(getButton().disabled).toBe(true);
      expect(getButton().ownerDocument.body.textContent).toContain(MAX_ORGANIZATION_SEATS_MESSAGE);
    });

    expect(mockMutateAsync).not.toHaveBeenCalled();
  });

  test('steps an above-maximum resubscribe default down by one seat without clamping', async () => {
    mockResubscribeDefaultsData = { defaultSeatCount: 150, billingCycle: 'annual' };

    await withUpgradeTrialDialog(async (_clickPurchase, getButton) => {
      const decrement = Array.from(getButton().ownerDocument.querySelectorAll('button')).find(
        candidate => candidate.textContent === '−'
      );
      expect(decrement).toBeDefined();

      await act(async () => {
        decrement!.click();
      });

      const input = getButton().ownerDocument.getElementById(
        'seat-count'
      ) as HTMLInputElement | null;
      expect(input?.value).toBe('149');
      expect(getButton().disabled).toBe(true);
      expect(getButton().ownerDocument.body.textContent).toContain(MAX_ORGANIZATION_SEATS_MESSAGE);
    });

    expect(mockMutateAsync).not.toHaveBeenCalled();
  });

  test('keeps above-maximum seat usage visible and blocks self-serve checkout', async () => {
    mockSeatUsageData = { usedSeats: 150 };

    await withUpgradeTrialDialog(async (_clickPurchase, getButton) => {
      const input = getButton().ownerDocument.getElementById(
        'seat-count'
      ) as HTMLInputElement | null;
      expect(input?.value).toBe('150');
      expect(getButton().disabled).toBe(true);
      expect(getButton().ownerDocument.body.textContent).toContain(MAX_ORGANIZATION_SEATS_MESSAGE);
    });

    expect(mockMutateAsync).not.toHaveBeenCalled();
  });
  test('a missing checkout URL resets pending state and reports an error', async () => {
    mockMutateAsync.mockResolvedValue({ url: '' });

    await withUpgradeTrialDialog(async (clickPurchase, getButton) => {
      await clickPurchase();
      expect(getButton().disabled).toBe(false);
      expect(getButton().textContent).toContain('Purchase Teams Plan');
    });

    expect(mockMutateAsync).toHaveBeenCalledTimes(1);
    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(mockToastError).toHaveBeenCalledWith(expect.any(String));
  });

  test('a rejected subscription-link mutation resets pending state and reports an error', async () => {
    mockMutateAsync.mockRejectedValue(new Error('Request failed'));

    await withUpgradeTrialDialog(async (clickPurchase, getButton) => {
      await clickPurchase();
      expect(getButton().disabled).toBe(false);
      expect(getButton().textContent).toContain('Purchase Teams Plan');
    });

    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(mockToastError).toHaveBeenCalledWith('Request failed');
  });
});
