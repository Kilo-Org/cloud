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
  useOrganizationSubscriptionLink: () => ({
    isPending: false,
    mutateAsync: mockMutateAsync,
  }),
}));
jest.mock('posthog-js/react', () => ({ usePostHog: () => ({ capture: mockCapture }) }));
jest.mock('sonner', () => ({ toast: { error: mockToastError, success: jest.fn() } }));
jest.mock('next/link', () => ({
  __esModule: true,
  default: (props: { children?: React.ReactNode; href: string }) =>
    mockReact.createElement('a', { href: props.href }, props.children),
}));
jest.mock('lucide-react', () => ({ Loader2: () => null }));
jest.mock('@/lib/utils', () => ({
  cn: (...values: Array<string | false | undefined>) => values.filter(Boolean).join(' '),
}));
jest.mock('@/components/ui/card', () => {
  const Box = ({ children }: { children?: React.ReactNode }) =>
    mockReact.createElement('div', null, children);
  return { Card: Box, CardContent: Box };
});
jest.mock('@/components/ui/button', () => ({
  Button: (props: {
    children?: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
    type?: 'button' | 'submit';
    'aria-label'?: string;
  }) =>
    mockReact.createElement(
      'button',
      {
        type: props.type ?? 'button',
        onClick: props.onClick,
        disabled: props.disabled,
        'aria-label': props['aria-label'],
      },
      props.children
    ),
}));
jest.mock('@/components/ui/input', () => ({
  Input: (props: {
    id?: string;
    value?: number;
    disabled?: boolean;
    onChange?: (event: { target: { value: string } }) => void;
  }) =>
    mockReact.createElement('input', {
      id: props.id,
      value: props.value,
      disabled: props.disabled,
      onChange: props.onChange,
    }),
}));
jest.mock('@/components/organizations/subscription/PlanCard', () => ({
  PlanCard: () => null,
}));

const PROPS = {
  organizationId: 'org-1',
  currentPlan: 'teams' as const,
};

async function withSeatsSubscribeCard(
  run: (container: HTMLElement, getButton: () => HTMLButtonElement) => Promise<void>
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
    const { SeatsSubscribeCard } = await import('./SeatsSubscribeCard');
    const container = document.getElementById('root');
    if (!container) throw new Error('Missing card root');

    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(SeatsSubscribeCard, PROPS));
      });
      const button = Array.from(container.querySelectorAll('button')).find(candidate =>
        candidate.textContent?.includes('Purchase Teams Plan')
      );
      if (!button) throw new Error('Purchase button missing');

      await run(container as HTMLElement, () => button as HTMLButtonElement);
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

describe('SeatsSubscribeCard above-maximum seats', () => {
  test('keeps an above-maximum resubscribe default visible and blocks checkout', async () => {
    mockResubscribeDefaultsData = { defaultSeatCount: 150, billingCycle: 'annual' };

    await withSeatsSubscribeCard(async (container, getButton) => {
      const input = container.querySelector('input') as HTMLInputElement | null;
      expect(input?.value).toBe('150');
      expect(getButton().disabled).toBe(true);
      expect(getButton().ownerDocument.body.textContent).toContain(MAX_ORGANIZATION_SEATS_MESSAGE);
    });

    expect(mockMutateAsync).not.toHaveBeenCalled();
  });

  test('steps an above-maximum resubscribe default down by one seat without clamping', async () => {
    mockResubscribeDefaultsData = { defaultSeatCount: 150, billingCycle: 'annual' };

    await withSeatsSubscribeCard(async (container, getButton) => {
      const decrement = Array.from(container.querySelectorAll('button')).find(
        candidate => candidate.textContent === '-'
      );
      expect(decrement).toBeDefined();

      await act(async () => {
        decrement!.click();
      });

      const input = container.querySelector('input') as HTMLInputElement | null;
      expect(input?.value).toBe('149');
      expect(getButton().disabled).toBe(true);
      expect(getButton().ownerDocument.body.textContent).toContain(MAX_ORGANIZATION_SEATS_MESSAGE);
    });

    expect(mockMutateAsync).not.toHaveBeenCalled();
  });

  test('keeps above-maximum seat usage visible and blocks checkout', async () => {
    mockSeatUsageData = { usedSeats: 150 };

    await withSeatsSubscribeCard(async (container, getButton) => {
      const input = container.querySelector('input') as HTMLInputElement | null;
      expect(input?.value).toBe('150');
      expect(getButton().disabled).toBe(true);
      expect(getButton().ownerDocument.body.textContent).toContain(MAX_ORGANIZATION_SEATS_MESSAGE);
    });

    expect(mockMutateAsync).not.toHaveBeenCalled();
  });
});

describe('SeatsSubscribeCard accessibility', () => {
  test('associates the visible seat count label with the input and names the stepper buttons', async () => {
    await withSeatsSubscribeCard(async container => {
      const label = Array.from(container.querySelectorAll('label')).find(
        candidate => candidate.textContent?.trim() === 'Number of seats'
      );
      const input = container.querySelector('input');
      expect(label).toBeDefined();
      expect(input).not.toBeNull();
      expect(label?.getAttribute('for')).toBeTruthy();
      expect(input?.id).toBe(label?.getAttribute('for'));

      const decrement = container.querySelector('button[aria-label="Decrease seat count"]');
      const increment = container.querySelector('button[aria-label="Increase seat count"]');
      expect(decrement).not.toBeNull();
      expect(increment).not.toBeNull();
    });
  });
});
