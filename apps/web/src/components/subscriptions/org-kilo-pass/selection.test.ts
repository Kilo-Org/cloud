import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  childAllocationInput,
  clearOrgKiloPassSelection,
  loadOrgKiloPassSelection,
  reconcileOrgKiloPassSelection,
  type OrgKiloPassSelection,
} from './selection';
import type { OrgKiloPassTier } from './types';
import { OrgKiloPassSetup } from './OrgKiloPassSetup';

type MutationOptions = {
  onSuccess?: (result: { kind: string; clientSecret?: string }) => Promise<void> | void;
  onError?: (error: Error) => void;
};

type SetupTerms = {
  tier: OrgKiloPassTier;
  tierName: string;
  pricePerPassUsd: number;
  baseCreditsPerPassUsd: number;
  bonusCreditsPerPassUsd: number;
  unlockSpendPerPassUsd: number;
  bonusMode: 'after_base' | 'upfront';
};

type SetupData = {
  paidSeatCount: number;
  cadence: 'monthly' | 'yearly';
  renewalAt: string;
  planVersion: number;
  children: { id: string; name: string }[];
  terms: SetupTerms[];
};

let mockMutationOptions: MutationOptions | undefined;
let mockSetupViewProps:
  | {
      allocations: OrgKiloPassSelection['allocations'];
      selectedTier: OrgKiloPassTier;
      onContinueToStripe: () => void;
    }
  | undefined;
let mockSetupData: SetupData;
let mockSetupError: unknown = null;
let mockSetupIsError = false;

const mockMutate = jest.fn();
const mockReplace = jest.fn();
const mockReconcilePayment = jest.fn();
const mockHandleNextAction = jest.fn();

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: mockSetupData,
    isError: mockSetupIsError,
    isPending: false,
    error: mockSetupError,
    refetch: jest.fn(),
  }),
  useMutation: (options: MutationOptions) => {
    mockMutationOptions = options;
    return { mutate: mockMutate, isPending: false };
  },
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      kiloPass: {
        setup: { queryOptions: (input: unknown) => ({ fixture: 'setup', input }) },
        createCheckout: {
          mutationOptions: (options: MutationOptions) => {
            mockMutationOptions = options;
            return options;
          },
        },
      },
    },
  }),
  useRawTRPCClient: () => ({
    organizations: {
      kiloPass: {
        reconcilePayment: { mutate: mockReconcilePayment },
      },
    },
  }),
}));

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockReplace }),
}));
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children }: { children?: unknown }) => children ?? null,
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({ children }: { children?: unknown }) => children ?? null,
}));
jest.mock('sonner', () => ({
  toast: { error: jest.fn(), message: jest.fn() },
}));
jest.mock('@stripe/stripe-js', () => ({
  loadStripe: jest.fn(async () => ({ handleNextAction: mockHandleNextAction })),
}));
jest.mock('@kilocode/web-shared/lib/constants', () => ({
  STRIPE_PUBLISHABLE_KEY: 'pk_test_synthetic',
}));
jest.mock('../helpers', () => ({
  formatDateLabel: (date: string) => date,
}));
jest.mock('./OrgKiloPassSetupView', () => ({
  OrgKiloPassSetupView: (props: {
    allocations: OrgKiloPassSelection['allocations'];
    selectedTier: OrgKiloPassTier;
    onContinueToStripe: () => void;
  }) => {
    mockSetupViewProps = props;
    return null;
  },
}));

Object.assign(globalThis, { React });

const pivotTerms: SetupTerms = {
  tier: 'tier_19',
  tierName: 'Starter',
  pricePerPassUsd: 19,
  baseCreditsPerPassUsd: 19,
  bonusCreditsPerPassUsd: 4,
  unlockSpendPerPassUsd: 19,
  bonusMode: 'after_base',
};
const growthTerms: SetupTerms = {
  ...pivotTerms,
  tier: 'tier_49',
  tierName: 'Growth',
  pricePerPassUsd: 49,
  baseCreditsPerPassUsd: 49,
  bonusCreditsPerPassUsd: 10,
  unlockSpendPerPassUsd: 49,
};

beforeEach(() => {
  mockMutationOptions = undefined;
  mockSetupViewProps = undefined;
  mockMutate.mockClear();
  mockReplace.mockClear();
  mockReconcilePayment.mockReset();
  mockHandleNextAction.mockReset();
  mockSetupError = null;
  mockSetupIsError = false;
  mockSetupData = {
    paidSeatCount: 2,
    cadence: 'monthly',
    renewalAt: '2026-08-27T00:00:00.000Z',
    planVersion: 1,
    children: [{ id: '00000000-0000-4000-8000-000000000002', name: 'Child Org' }],
    terms: [pivotTerms],
  };
});

describe('childAllocationInput', () => {
  test('omits the parent remainder and zero-value child assignments', () => {
    expect(
      childAllocationInput([
        { organizationId: 'parent', organizationName: 'Parent', kind: 'parent', passCount: 10 },
        { organizationId: 'child-a', organizationName: 'Child A', kind: 'child', passCount: 4 },
        { organizationId: 'child-b', organizationName: 'Child B', kind: 'child', passCount: 0 },
      ])
    ).toEqual([{ childOrganizationId: 'child-a', passCount: 4 }]);
  });

  test('parses a complete persisted selection', () => {
    const selection = {
      tier: 'tier_49',
      allocations: [
        { organizationId: 'parent', organizationName: 'Parent', kind: 'parent', passCount: 2 },
      ],
    };
    Object.assign(globalThis, {
      sessionStorage: { getItem: () => JSON.stringify(selection) },
    });

    expect(loadOrgKiloPassSelection('org-1')).toEqual(selection);
  });

  test.each([
    '{',
    JSON.stringify({ tier: 'tier_49', allocations: [{ organizationId: 'child' }] }),
    JSON.stringify({ tier: 'unknown', allocations: [] }),
    JSON.stringify({
      tier: 'tier_49',
      allocations: [
        { organizationId: 'child', organizationName: 'Child', kind: 'child', passCount: -1 },
      ],
    }),
  ])('rejects malformed persisted selection %s', raw => {
    Object.assign(globalThis, { sessionStorage: { getItem: () => raw } });

    expect(loadOrgKiloPassSelection('org-1')).toBeNull();
  });

  test('clears the persisted selection for the organization', () => {
    const removeItem = jest.fn();
    Object.assign(globalThis, {
      sessionStorage: { getItem: () => null, removeItem },
    });

    clearOrgKiloPassSelection('org-1');

    expect(removeItem).toHaveBeenCalledWith('org-kilo-pass-selection:org-1');
  });
});

describe('reconcileOrgKiloPassSelection', () => {
  const parent = {
    organizationId: '00000000-0000-4000-8000-000000000001',
    organizationName: 'Parent Org',
  };
  const terms = [{ tier: 'tier_19' as const }, { tier: 'tier_49' as const }];

  function selection(overrides: Partial<OrgKiloPassSelection> = {}): OrgKiloPassSelection {
    return {
      tier: 'tier_49',
      allocations: [
        { ...parent, kind: 'parent', passCount: 0 },
        {
          organizationId: 'child-a',
          organizationName: 'Stale Child A',
          kind: 'child',
          passCount: 3,
        },
        {
          organizationId: 'child-removed',
          organizationName: 'Removed Child',
          kind: 'child',
          passCount: 2,
        },
      ],
      ...overrides,
    };
  }

  test('matches live children names, adds new children, and drops removed ones', () => {
    const result = reconcileOrgKiloPassSelection(selection(), {
      parent,
      terms,
      children: [
        { id: 'child-a', name: 'Renamed Child A' },
        { id: 'child-new', name: 'New Child' },
      ],
      paidSeatCount: 10,
    });

    expect(result).toEqual({
      tier: 'tier_49',
      allocations: [
        { ...parent, kind: 'parent', passCount: 0 },
        {
          organizationId: 'child-a',
          organizationName: 'Renamed Child A',
          kind: 'child',
          passCount: 3,
        },
        {
          organizationId: 'child-new',
          organizationName: 'New Child',
          kind: 'child',
          passCount: 0,
        },
      ],
    });
  });

  test('replaces stale parent identity with the live parent organization', () => {
    const result = reconcileOrgKiloPassSelection(
      selection({
        allocations: [
          {
            organizationId: 'stale-parent-id',
            organizationName: 'Stale Parent',
            kind: 'parent',
            passCount: 7,
          },
        ],
      }),
      {
        parent: { organizationId: 'live-parent-id', organizationName: 'Renamed Parent' },
        terms,
        children: [],
        paidSeatCount: 10,
      }
    );

    expect(result.allocations).toEqual([
      {
        organizationId: 'live-parent-id',
        organizationName: 'Renamed Parent',
        kind: 'parent',
        passCount: 0,
      },
    ]);
  });

  test('adds the live parent allocation when the saved selection omitted it', () => {
    const result = reconcileOrgKiloPassSelection(
      selection({
        allocations: [
          {
            organizationId: 'child-a',
            organizationName: 'Child A',
            kind: 'child',
            passCount: 1,
          },
        ],
      }),
      {
        parent: { organizationId: 'live-parent-id', organizationName: 'Live Parent' },
        terms,
        children: [{ id: 'child-a', name: 'Child A' }],
        paidSeatCount: 10,
      }
    );

    expect(result.allocations).toEqual([
      {
        organizationId: 'live-parent-id',
        organizationName: 'Live Parent',
        kind: 'parent',
        passCount: 0,
      },
      { organizationId: 'child-a', organizationName: 'Child A', kind: 'child', passCount: 1 },
    ]);
  });

  test('falls back to tier_19 when the saved tier is no longer offered', () => {
    const result = reconcileOrgKiloPassSelection(selection({ tier: 'tier_199' }), {
      parent,
      terms: [{ tier: 'tier_49' }, { tier: 'tier_19' }],
      children: [],
      paidSeatCount: 10,
    });

    expect(result.tier).toBe('tier_19');
  });

  test('falls back to the first offered tier when tier_19 is unavailable', () => {
    const result = reconcileOrgKiloPassSelection(selection({ tier: 'tier_19' }), {
      parent,
      terms: [{ tier: 'tier_199' }, { tier: 'tier_49' }],
      children: [],
      paidSeatCount: 10,
    });

    expect(result.tier).toBe('tier_199');
  });

  test('resets carried child allocations when they exceed paid seats', () => {
    const result = reconcileOrgKiloPassSelection(
      selection({
        allocations: [
          { ...parent, kind: 'parent', passCount: 0 },
          {
            organizationId: 'child-a',
            organizationName: 'Child A',
            kind: 'child',
            passCount: 6,
          },
          {
            organizationId: 'child-b',
            organizationName: 'Child B',
            kind: 'child',
            passCount: 6,
          },
        ],
      }),
      {
        parent,
        terms,
        children: [
          { id: 'child-a', name: 'Child A' },
          { id: 'child-b', name: 'Child B' },
        ],
        paidSeatCount: 10,
      }
    );

    expect(result.allocations.filter(allocation => allocation.kind === 'child')).toEqual([
      { organizationId: 'child-a', organizationName: 'Child A', kind: 'child', passCount: 0 },
      { organizationId: 'child-b', organizationName: 'Child B', kind: 'child', passCount: 0 },
    ]);
  });

  test('keeps allocations that fit within paid seats, ignoring removed children', () => {
    const result = reconcileOrgKiloPassSelection(selection(), {
      parent,
      terms,
      children: [{ id: 'child-a', name: 'Child A' }],
      paidSeatCount: 3,
    });

    expect(result.allocations).toContainEqual({
      organizationId: 'child-a',
      organizationName: 'Child A',
      kind: 'child',
      passCount: 3,
    });
  });
});

describe('OrgKiloPassSetup checkout selection persistence', () => {
  const organizationId = '00000000-0000-4000-8000-000000000001';
  const organizationName = 'Live Parent';
  const selectionKey = `org-kilo-pass-selection:${organizationId}`;

  function renderSetup() {
    renderToStaticMarkup(
      React.createElement(OrgKiloPassSetup, { organizationId, organizationName })
    );
    expect(mockSetupViewProps).toBeDefined();
    expect(mockMutationOptions).toBeDefined();
  }

  test('hydrates the saved selection against the live parent and child setup', () => {
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.assign(globalThis, {
      window: globalThis,
      sessionStorage: {
        getItem: () =>
          JSON.stringify({
            tier: 'tier_49',
            allocations: [
              {
                organizationId: '00000000-0000-4000-8000-000000000099',
                organizationName: 'Stale Parent',
                kind: 'parent',
                passCount: 0,
              },
              {
                organizationId: '00000000-0000-4000-8000-000000000002',
                organizationName: 'Stale Child',
                kind: 'child',
                passCount: 5,
              },
            ],
          }),
        setItem: jest.fn(),
        removeItem: jest.fn(),
      },
    });
    mockSetupData = { ...mockSetupData, terms: [pivotTerms, growthTerms] };

    try {
      renderSetup();

      expect(mockSetupViewProps?.selectedTier).toBe('tier_49');
      expect(mockSetupViewProps?.allocations).toEqual([
        { organizationId, organizationName, kind: 'parent', passCount: 0 },
        {
          organizationId: '00000000-0000-4000-8000-000000000002',
          organizationName: 'Child Org',
          kind: 'child',
          passCount: 0,
        },
      ]);
    } finally {
      if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
      else Reflect.deleteProperty(globalThis, 'window');
    }
  });

  test('clears the saved selection after createCheckout succeeds', async () => {
    const removeItem = jest.fn();
    const setItem = jest.fn();
    Object.assign(globalThis, {
      sessionStorage: { getItem: () => null, setItem, removeItem },
    });
    renderSetup();

    mockSetupViewProps!.onContinueToStripe();
    expect(setItem).toHaveBeenCalledWith(selectionKey, expect.any(String));

    await mockMutationOptions!.onSuccess!({ kind: 'completed' });

    expect(removeItem).toHaveBeenCalledWith(selectionKey);
    expect(mockReplace).toHaveBeenCalledWith(
      `/organizations/${organizationId}/subscriptions/kilo-pass`
    );
  });

  test('keeps the saved selection when payment authentication fails', async () => {
    const removeItem = jest.fn();
    mockHandleNextAction.mockResolvedValue({
      error: { message: 'Payment authentication failed.' },
    });
    Object.assign(globalThis, {
      sessionStorage: { getItem: () => null, setItem: jest.fn(), removeItem },
    });
    renderSetup();

    mockSetupViewProps!.onContinueToStripe();

    await expect(
      mockMutationOptions!.onSuccess!({
        kind: 'payment_action',
        clientSecret: 'synthetic-client-secret',
      })
    ).rejects.toThrow('Payment authentication failed.');
    expect(removeItem).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
  });

  test('keeps the saved selection while payment authentication is pending', async () => {
    const removeItem = jest.fn();
    mockHandleNextAction.mockResolvedValue({
      paymentIntent: { status: 'requires_action' },
    });
    Object.assign(globalThis, {
      sessionStorage: { getItem: () => null, setItem: jest.fn(), removeItem },
    });
    renderSetup();

    mockSetupViewProps!.onContinueToStripe();

    await mockMutationOptions!.onSuccess!({
      kind: 'payment_action',
      clientSecret: 'synthetic-client-secret',
    });
    expect(removeItem).not.toHaveBeenCalled();
    expect(mockReconcilePayment).not.toHaveBeenCalled();
  });

  test('keeps the saved selection when createCheckout is pending', async () => {
    const removeItem = jest.fn();
    Object.assign(globalThis, {
      sessionStorage: { getItem: () => null, setItem: jest.fn(), removeItem },
    });
    renderSetup();

    mockSetupViewProps!.onContinueToStripe();

    await mockMutationOptions!.onSuccess!({ kind: 'pending' });
    expect(removeItem).not.toHaveBeenCalled();
  });
});

describe('OrgKiloPassSetup query error envelope handling', () => {
  const organizationId = '00000000-0000-4000-8000-000000000001';

  function renderSetupError() {
    return renderToStaticMarkup(
      React.createElement(OrgKiloPassSetup, {
        organizationId,
        organizationName: 'Live Parent',
      })
    );
  }

  test.each([
    ['flat error data', { message: 'Seats required', data: { code: 'PRECONDITION_FAILED' } }],
    [
      'serialized shape data',
      { message: 'Seats required', shape: { data: { code: 'PRECONDITION_FAILED' } } },
    ],
  ])('recognizes PRECONDITION_FAILED from %s', (_label, error) => {
    mockSetupIsError = true;
    mockSetupError = error;

    const markup = renderSetupError();

    expect(markup).toContain('Seats required');
    expect(markup).toContain('Subscribe to seats');
  });

  test('falls back to the generic error action for other error codes', () => {
    mockSetupIsError = true;
    mockSetupError = { message: 'Failed', shape: { data: { code: 'INTERNAL_SERVER_ERROR' } } };

    const markup = renderSetupError();

    expect(markup).toContain('Kilo Pass setup could not be loaded.');
    expect(markup).not.toContain('Subscribe to seats');
  });
});
