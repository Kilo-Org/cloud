import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from '@jest/globals';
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
  useResubscribeDefaults: () => ({ data: undefined }),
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

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

type Mounted = { container: HTMLElement; root: Root; cleanup: () => void };
let mounted: Mounted | undefined;

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const requireFromHere = createRequire(__filename);
  let linkedom: LinkedomModule;
  try {
    linkedom = requireFromHere('linkedom') as LinkedomModule;
  } catch {
    linkedom = requireFromHere(
      '../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
    ) as LinkedomModule;
  }

  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const installed = {
    window,
    self: window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  Object.assign(globalThis, installed);
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

function mount() {
  const dom = installDom();
  const entry: Mounted = {
    container: dom.container,
    root: undefined as unknown as Root,
    cleanup: () => {
      act(() => entry.root.unmount());
      dom.cleanup();
    },
  };
  mounted = entry;
  act(() => {
    entry.root = createRoot(dom.container);
    entry.root.render(
      createElement(SeatsGroup, {
        organizationId: 'child',
        organizationPlan: 'teams',
        showTerminal: false,
        addOn: null,
      })
    );
  });
  return entry;
}

function rerender(entry: Mounted) {
  act(() => {
    entry.root.render(
      createElement(SeatsGroup, {
        organizationId: 'child',
        organizationPlan: 'teams',
        showTerminal: false,
        addOn: null,
      })
    );
  });
}

function findPlanButton(container: HTMLElement, name: string) {
  return Array.from(container.querySelectorAll('button')).find(
    button => button.querySelector('h3')?.textContent?.trim() === name
  );
}

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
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

it('derives the selected plan until the user selects one, then preserves it across refetches', () => {
  const trialWithCheckout = (checkoutOrganization: CheckoutOrganization): TrialQueryResult => ({
    isSuccess: true,
    data: {
      isParentManaged: false,
      status: 'trial_expired_hard',
      plan: 'enterprise',
      checkoutOrganization,
    },
  });
  mockTrialQueryResult = trialWithCheckout(selfCheckout);
  mockSubscriptionQueryResult = { data: { subscription: null, seatsUsed: 0 } };
  const { container } = mount();

  expect(container.textContent).toContain('Purchase Teams Plan');

  mockTrialQueryResult = trialWithCheckout({ ...selfCheckout, plan: 'enterprise' });
  rerender(mounted!);
  expect(container.textContent).toContain('Purchase Enterprise Plan');

  mockTrialQueryResult = trialWithCheckout({ ...selfCheckout, plan: 'teams' });
  rerender(mounted!);
  expect(container.textContent).toContain('Purchase Teams Plan');

  const teamsButton = findPlanButton(container, 'Teams');
  if (!teamsButton) throw new Error('Teams plan card missing');
  act(() => teamsButton.click());
  expect(container.textContent).toContain('Purchase Teams Plan');

  mockTrialQueryResult = trialWithCheckout({ ...selfCheckout, plan: 'enterprise' });
  rerender(mounted!);
  expect(container.textContent).toContain('Purchase Teams Plan');

  mockTrialQueryResult = trialWithCheckout({
    id: 'other-child',
    name: 'Other Org',
    plan: 'enterprise',
  });
  rerender(mounted!);
  expect(container.textContent).toContain('Purchase Enterprise Plan');
});
