import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useQuery } from '@tanstack/react-query';
import type { UseQueryResult } from '@tanstack/react-query';
import { CreditExpiryNotice, usePaidCreditPolicyReady } from './CreditExpiryNotice';
import { useTRPC } from '@/lib/trpc/utils';

jest.mock('@tanstack/react-query', () => ({ useQuery: jest.fn() }));
jest.mock('@/lib/trpc/utils', () => {
  const trpc = {
    user: {
      getPaidCreditPolicy: {
        queryOptions: jest.fn((_input: unknown, options: { enabled?: boolean } = {}) => options),
      },
    },
  };
  return { useTRPC: () => trpc };
});

Object.assign(globalThis, { React });

const mockUseQuery = jest.mocked(useQuery);
const mockGetPaidCreditPolicyOptions = jest.mocked(useTRPC().user.getPaidCreditPolicy.queryOptions);

function setPolicy(creditExpiryPolicy: 'never' | 'one_year') {
  mockUseQuery.mockReturnValue({
    data: { creditExpiryPolicy, passExpiryPolicy: creditExpiryPolicy },
    isSuccess: true,
  } as unknown as UseQueryResult);
}

describe('CreditExpiryNotice', () => {
  it('does not disclose new terms while rollout is disabled', () => {
    setPolicy('never');
    expect(renderToStaticMarkup(<CreditExpiryNotice />)).toBe('');
    expect(renderToStaticMarkup(<CreditExpiryNotice purchase="pass" />)).toBe('');
  });

  it('does not guess terms before the server policy is available', () => {
    mockUseQuery.mockReturnValue({
      data: undefined,
      isSuccess: false,
    } as unknown as UseQueryResult);
    const html = renderToStaticMarkup(<CreditExpiryNotice />);
    expect(html).toContain('data-testid="credit-expiry-loading"');
    expect(html).toContain('data-slot="skeleton"');
    expect(html).toContain('role="status"');
    expect(html).not.toContain('Loading credit expiration terms...');
    expect(html).not.toContain('expire one year');
  });

  it('treats a successful response without policy data as not ready', () => {
    mockUseQuery.mockReturnValue({
      data: undefined,
      isSuccess: true,
    } as unknown as UseQueryResult);
    const html = renderToStaticMarkup(<CreditExpiryNotice />);
    expect(html).toContain('data-testid="credit-expiry-loading"');
    expect(html).toContain('data-slot="skeleton"');
    expect(html).not.toContain('Loading credit expiration terms...');
    expect(html).not.toContain('expire one year');
  });

  it('discloses one-year principal expiration without changing existing credit terms', () => {
    setPolicy('one_year');
    const html = renderToStaticMarkup(<CreditExpiryNotice />);
    expect(html).toContain('Purchased credits expire one year after purchase.');
    expect(html).toContain('Existing credits keep their current terms.');
    expect(html).toContain('Promotional and bonus credits may expire sooner.');
  });

  it('explains monthly issuance and grandfathered annual terms for Pass', () => {
    setPolicy('one_year');
    const html = renderToStaticMarkup(<CreditExpiryNotice purchase="pass" />);
    expect(html).toContain('Each monthly base-credit allotment expires one year after issuance.');
    expect(html).toContain(
      'Annual terms paid before this policy began keep their original terms until renewal.'
    );
  });
});

function DirectPurchaseButton() {
  const policyReady = usePaidCreditPolicyReady();
  return <button disabled={!policyReady}>Purchase</button>;
}

describe('direct purchase policy readiness', () => {
  it.each([
    { label: 'pending', data: undefined, isSuccess: false, isError: false },
    { label: 'failed', data: undefined, isSuccess: false, isError: true },
    {
      label: 'failed refresh with stale data',
      data: { creditExpiryPolicy: 'never', passExpiryPolicy: 'never' },
      isSuccess: false,
      isError: true,
    },
  ])('blocks a direct purchase when policy is $label', state => {
    mockUseQuery.mockReturnValue({ ...state, refetch: jest.fn() } as unknown as UseQueryResult);
    expect(renderToStaticMarkup(<DirectPurchaseButton />)).toContain('disabled=""');
    expect(renderToStaticMarkup(<CreditExpiryNotice />)).not.toContain('expire one year');
  });

  it.each(['never', 'one_year'] as const)(
    'allows a direct purchase after policy %s is confirmed',
    policy => {
      setPolicy(policy);
      expect(renderToStaticMarkup(<DirectPurchaseButton />)).not.toContain('disabled');
    }
  );

  it('forwards enabled gating and defaults to enabled when omitted', () => {
    setPolicy('never');
    renderToStaticMarkup(<DirectPurchaseButton />);
    expect(mockUseQuery).toHaveBeenLastCalledWith({ enabled: true });
    expect(mockGetPaidCreditPolicyOptions).toHaveBeenLastCalledWith(undefined, { enabled: true });
    mockUseQuery.mockClear();
    renderToStaticMarkup(<PolicyGate enabled={false} />);
    expect(mockUseQuery).toHaveBeenLastCalledWith({ enabled: false });
    expect(mockGetPaidCreditPolicyOptions).toHaveBeenLastCalledWith(undefined, { enabled: false });
  });

  it('offers a retry when policy loading fails', () => {
    mockUseQuery.mockReturnValue({
      data: undefined,
      isSuccess: false,
      isError: true,
      refetch: jest.fn(),
    } as unknown as UseQueryResult);
    expect(renderToStaticMarkup(<CreditExpiryNotice />)).toContain('Retry loading terms');
  });
});

function PolicyGate({ enabled }: { enabled: boolean }) {
  usePaidCreditPolicyReady({ enabled });
  return null;
}
