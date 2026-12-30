import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, beforeEach, expect, it } from '@jest/globals';
import { SeatsGroup } from './SeatsGroup';

type CheckoutOrganization = { id: string; name: string; plan: 'teams' | 'enterprise' };
type TrialQueryResult = {
  isSuccess: boolean;
  data?: {
    isParentManaged: boolean;
    status: string;
    plan: 'teams' | 'enterprise';
    checkoutOrganization?: CheckoutOrganization;
  };
};

const parentCheckout: CheckoutOrganization = {
  id: 'parent',
  name: 'Billing Parent',
  plan: 'enterprise',
};
const selfCheckout: CheckoutOrganization = {
  id: 'child',
  name: 'Self Org',
  plan: 'teams',
};
let mockCheckoutOrganization: CheckoutOrganization | null = parentCheckout;
let mockTrialQueryResult: TrialQueryResult;
let mockSubscriptionQueryResult: { data: unknown };
const mockSubscriptionQueryOptions = jest.fn(
  (_input: unknown, _options?: { enabled?: boolean }) => ({
    queryKey: ['subscription'],
    queryFn: () => null,
  })
);
const mockSeatUsageCalls: Array<{ organizationId: string; options?: { enabled?: boolean } }> = [];

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => mockSubscriptionQueryResult,
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      subscription: {
        get: {
          queryOptions: (input: unknown, options?: { enabled?: boolean }) =>
            mockSubscriptionQueryOptions(input, options),
        },
      },
    },
  }),
}));
jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationTrial: () => mockTrialQueryResult,
  useOrganizationSeatUsage: (organizationId: string, options?: { enabled?: boolean }) => {
    mockSeatUsageCalls.push({ organizationId, options });
    return {
      data: { usedSeats: organizationId === 'parent' ? 12 : 2 },
    };
  },
  useOrganizationSubscriptionLink: () => ({ isPending: false }),
  useResubscribeDefaults: () => ({}),
}));
jest.mock('posthog-js/react', () => ({ usePostHog: () => undefined }));

const previousReact = Reflect.get(globalThis, 'React');
beforeAll(() => {
  Object.assign(globalThis, { React });
});
afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

beforeEach(() => {
  jest.clearAllMocks();
  mockSeatUsageCalls.length = 0;
  mockCheckoutOrganization = parentCheckout;
  mockSubscriptionQueryResult = { data: null };
  mockTrialQueryResult = {
    isSuccess: true,
    data: {
      isParentManaged: true,
      status: 'trial_expired_hard',
      plan: 'enterprise',
      checkoutOrganization: mockCheckoutOrganization,
    },
  };
});

function render() {
  return renderToStaticMarkup(
    createElement(SeatsGroup, {
      organizationId: 'child',
      organizationPlan: 'teams',
      showTerminal: false,
      addOn: null,
    })
  );
}

it('offers the parent plan and seat count when the parent can be billed', () => {
  const html = render();
  expect(html).toContain('Billing Parent');
  expect(html).toContain('Purchase Enterprise Plan');
  expect(html).toContain('(12 currently in use)');
  expect(mockSubscriptionQueryOptions).toHaveBeenCalledWith(
    { organizationId: 'child' },
    { enabled: false }
  );
  expect(mockSeatUsageCalls).toEqual([{ organizationId: 'parent', options: { enabled: true } }]);
});

it('replaces the purchase form with parent billing guidance for a child-only owner', () => {
  mockCheckoutOrganization = null;
  mockTrialQueryResult = {
    isSuccess: true,
    data: {
      isParentManaged: true,
      status: 'trial_expired_hard',
      plan: 'enterprise',
      checkoutOrganization: undefined,
    },
  };

  const html = render();
  expect(html).toContain('Contact your parent organization');
  expect(html).not.toContain('Choose plan and billing cadence');
});

it('starts subscription.get in parallel while trial status is pending', () => {
  mockTrialQueryResult = { isSuccess: false, data: undefined };

  render();

  expect(mockSubscriptionQueryOptions).toHaveBeenCalledWith(
    { organizationId: 'child' },
    { enabled: true }
  );
});

it('skips the unbatched seat usage query when subscription.get already returned seatsUsed', () => {
  mockTrialQueryResult = {
    isSuccess: true,
    data: {
      isParentManaged: false,
      status: 'trial_expired_hard',
      plan: 'enterprise',
      checkoutOrganization: selfCheckout,
    },
  };
  mockSubscriptionQueryResult = { data: { subscription: null, seatsUsed: 0 } };

  const html = render();
  const purchaseLabelIndex = html.indexOf('Purchase Teams Plan');
  const purchaseButtonStart = html.lastIndexOf('<button', purchaseLabelIndex);
  const purchaseButtonOpeningTag = html.slice(
    purchaseButtonStart,
    html.indexOf('>', purchaseButtonStart) + 1
  );

  expect(html).toContain('(0 currently in use)');
  expect(purchaseLabelIndex).toBeGreaterThanOrEqual(0);
  expect(purchaseButtonOpeningTag).not.toMatch(/\sdisabled(?:=""|\s|>)/);
  expect(mockSeatUsageCalls).toEqual([{ organizationId: 'child', options: { enabled: false } }]);
});

it('keeps querying seat usage when subscription.get has no seatsUsed yet', () => {
  mockTrialQueryResult = {
    isSuccess: true,
    data: {
      isParentManaged: false,
      status: 'trial_expired_hard',
      plan: 'enterprise',
      checkoutOrganization: selfCheckout,
    },
  };
  mockSubscriptionQueryResult = { data: null };

  const html = render();

  expect(html).toContain('(2 currently in use)');
  expect(mockSeatUsageCalls).toEqual([{ organizationId: 'child', options: { enabled: true } }]);
});
