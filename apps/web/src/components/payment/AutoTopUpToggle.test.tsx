import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { UseQueryResult } from '@tanstack/react-query';
import { AutoTopUpToggle } from './AutoTopUpToggle';

jest.mock('@tanstack/react-query', () => ({
  useMutation: jest.fn(() => ({ isPending: false, mutate: jest.fn() })),
  useQuery: jest.fn(),
  useQueryClient: jest.fn(() => ({ invalidateQueries: jest.fn() })),
}));
jest.mock('@/lib/trpc/utils', () => {
  const trpc = {
    user: {
      getPaidCreditPolicy: {
        queryOptions: jest.fn((_input: unknown, options: { enabled?: boolean } = {}) => ({
          type: 'policy',
          ...options,
        })),
      },
      getAutoTopUpPaymentMethod: {
        queryOptions: jest.fn(() => ({ type: 'autoTopUp' })),
        queryKey: jest.fn(() => ['autoTopUp']),
      },
      toggleAutoTopUp: { mutationOptions: jest.fn((options: unknown) => options) },
      changeAutoTopUpPaymentMethod: { mutationOptions: jest.fn((options: unknown) => options) },
      updateAutoTopUpAmount: { mutationOptions: jest.fn((options: unknown) => options) },
      removeAutoTopUpPaymentMethod: { mutationOptions: jest.fn((options: unknown) => options) },
    },
  };
  return { useTRPC: () => trpc };
});
jest.mock('@/components/ui/dialog', () => {
  const Container = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    Dialog: Container,
    DialogContent: Container,
    DialogDescription: Container,
    DialogFooter: Container,
    DialogHeader: Container,
    DialogTitle: Container,
    DialogTrigger: Container,
  };
});

Object.assign(globalThis, { React });

const mockUseQuery = jest.mocked(useQuery);
const mockUseMutation = jest.mocked(useMutation);
const mockUseQueryClient = jest.mocked(useQueryClient);

function setQueries(policy: Record<string, unknown>) {
  const autoTopUp = {
    data: {
      enabled: false,
      amountCents: 2000,
      paymentMethod: {
        type: 'card',
        last4: '4242',
        brand: 'visa',
        linkEmail: null,
        stripePaymentMethodId: 'pm_synthetic_123',
      },
    },
    isSuccess: true,
    isError: false,
    refetch: jest.fn(),
  };
  mockUseQuery.mockImplementation(options =>
    (options as { type?: string }).type === 'policy'
      ? (policy as unknown as UseQueryResult)
      : (autoTopUp as unknown as UseQueryResult)
  );
}

describe('AutoTopUpToggle expired-policy notice', () => {
  beforeEach(() => {
    mockUseMutation.mockReturnValue({
      isPending: false,
      mutate: jest.fn(),
    } as unknown as ReturnType<typeof useMutation>);
    mockUseQueryClient.mockReturnValue({
      invalidateQueries: jest.fn(),
    } as unknown as ReturnType<typeof useQueryClient>);
  });

  it('shows loading status when expiry notices are hidden and policy is pending', () => {
    setQueries({ data: undefined, isSuccess: false, isError: false, refetch: jest.fn() });
    const html = renderToStaticMarkup(<AutoTopUpToggle showExpiryNotice={false} />);
    expect(html).toContain('data-testid="credit-expiry-loading"');
    expect(html).toContain('data-slot="skeleton"');
    expect(html).not.toContain('Loading credit expiration terms...');
    expect(html).not.toContain('Purchased credits expire one year after purchase.');
  });

  it('shows retry status when expiry notices are hidden and policy loading fails', () => {
    setQueries({ data: undefined, isSuccess: false, isError: true, refetch: jest.fn() });
    const html = renderToStaticMarkup(<AutoTopUpToggle showExpiryNotice={false} />);
    expect(html).toContain('Credit expiration terms are unavailable.');
    expect(html).toContain('Retry loading terms');
    expect(html).not.toContain('Purchased credits expire one year after purchase.');
  });

  it('omits the notice when expiry notices are hidden and policy is ready', () => {
    setQueries({
      data: { creditExpiryPolicy: 'one_year', passExpiryPolicy: 'one_year' },
      isSuccess: true,
      isError: false,
      refetch: jest.fn(),
    });
    const html = renderToStaticMarkup(<AutoTopUpToggle showExpiryNotice={false} />);
    expect(html).not.toContain('role="status"');
    expect(html).not.toContain('data-testid="credit-expiry-loading"');
    expect(html).not.toContain('Credit expiration terms are unavailable.');
    expect(html).not.toContain('Purchased credits expire one year after purchase.');
  });

  it('renders the expiry notice once when shown and policy is ready', () => {
    setQueries({
      data: { creditExpiryPolicy: 'one_year', passExpiryPolicy: 'one_year' },
      isSuccess: true,
      isError: false,
      refetch: jest.fn(),
    });
    const html = renderToStaticMarkup(<AutoTopUpToggle />);
    expect(html.match(/Purchased credits expire one year after purchase\./g)).toHaveLength(1);
  });
});
