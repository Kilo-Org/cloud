import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SeatsGroup } from './SeatsGroup';

const parentCheckout = { id: 'parent', name: 'Billing Parent', plan: 'enterprise' } as const;
let mockCheckoutOrganization: typeof parentCheckout | null;

jest.mock('@tanstack/react-query', () => ({ useQuery: () => ({ data: null }) }));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: { subscription: { get: { queryOptions: () => ({}) } } },
  }),
}));
jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationTrial: () => ({
    isSuccess: true,
    data: {
      isParentManaged: true,
      status: 'trial_expired_hard',
      plan: 'enterprise',
      checkoutOrganization: mockCheckoutOrganization,
    },
  }),
  useOrganizationSeatUsage: (organizationId: string) => ({
    data: { usedSeats: organizationId === 'parent' ? 12 : 2 },
  }),
  useOrganizationSubscriptionLink: () => ({ isPending: false }),
  useResubscribeDefaults: () => ({}),
}));
jest.mock('posthog-js/react', () => ({ usePostHog: () => undefined }));

const previousReact = Reflect.get(globalThis, 'React');
beforeAll(() => Object.assign(globalThis, { React }));
afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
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
  mockCheckoutOrganization = parentCheckout;

  const html = render();
  expect(html).toContain('Billing Parent');
  expect(html).toContain('Purchase Enterprise Plan');
  expect(html).toContain('(12 currently in use)');
});

it('replaces the purchase form with parent billing guidance for a child-only owner', () => {
  mockCheckoutOrganization = null;

  const html = render();
  expect(html).toContain('Contact your parent organization');
  expect(html).not.toContain('Choose plan and billing cadence');
});
