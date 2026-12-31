import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { LockableContainerProvider } from '@/contexts/LockableContainerContext';
import type { OrganizationPaymentDetails as OrganizationPaymentDetailsComponent } from './OrganizationPaymentDetails';

const mockUseOrganizationPaymentSummary = jest.fn();
const mockUseOrganizationSummary = jest.fn();
const mockUseOrganizationWithMembers = jest.fn();
const mockUseOrganizationInvoicesPage = jest.fn();
const mockUseQuery = jest.fn();
const mockUseMutation = jest.fn();
let mockExpiringCreditGroups: Array<{ expiry_date: string; balance_mUsd: number }> = [];
let mockAssumedRole: OrganizationRole | 'KILO ADMIN' | null = null;
let mockIsKiloAdmin = false;

jest.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/organizations/org_123/payment-details',
  useRouter: () => ({ replace: () => {} }),
}));

jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => ({ isAdmin: mockIsKiloAdmin }),
}));
jest.mock('@/contexts/RoleTestingContext', () => ({
  useRoleTestingSafe: () => ({ assumedRole: mockAssumedRole }),
}));

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationPaymentSummary: (...args: unknown[]) => mockUseOrganizationPaymentSummary(...args),
  useOrganizationSummary: (...args: unknown[]) => mockUseOrganizationSummary(...args),
  useOrganizationWithMembers: (...args: unknown[]) => mockUseOrganizationWithMembers(...args),
  useOrganizationInvoicesPage: (...args: unknown[]) => mockUseOrganizationInvoicesPage(...args),
}));

jest.mock('./useExpiringCredits', () => ({
  useExpiringCredits: () => mockExpiringCreditGroups,
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    user: {
      getCreditPurchaseHistory: {
        queryOptions: (input: unknown) => ({ input }),
      },
      getCreditPurchaseReceipt: {
        mutationOptions: () => ({}),
      },
    },
    organizations: {
      creditTransactionsPage: {
        queryOptions: (input: unknown) => ({ input }),
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
  useMutation: (...args: unknown[]) => mockUseMutation(...args),
}));

jest.mock('sonner', () => ({
  toast: { error: () => {}, success: () => {}, info: () => {} },
}));

jest.mock('@/components/SetPageTitle', () => ({ SetPageTitle: () => null }));

jest.mock('@/components/payment/CreditPurchaseOptions', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const actual = jest.requireActual('@/components/payment/CreditPurchaseOptions') as {
    DEFAULT_ORG_AMOUNTS: number[];
  };
  return {
    __esModule: true,
    DEFAULT_ORG_AMOUNTS: actual.DEFAULT_ORG_AMOUNTS,
    default: ({ amounts }: { amounts?: number[] }) =>
      ReactActual.createElement(
        'div',
        { 'data-amounts': JSON.stringify(amounts) },
        'Credit purchase options'
      ),
  };
});

jest.mock('./OrganizationAutoTopUpToggle', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    OrganizationAutoTopUpToggle: () =>
      ReactActual.createElement('div', null, 'Auto top-up controls'),
  };
});

jest.mock('./OrganizationBillingDetailsCard', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    OrganizationBillingDetailsCard: () =>
      ReactActual.createElement('div', null, 'Billing details form'),
  };
});

jest.mock('./SpendingAlertsModal', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    SpendingAlertsModal: () => ReactActual.createElement('div', null, 'Low balance alert modal'),
  };
});

jest.mock('./LockableContainer', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const { useLockableContainerContext } = jest.requireActual(
    '@/contexts/LockableContainerContext'
  ) as {
    useLockableContainerContext: () => { isLocked: boolean; tooltipWhenLocked?: string };
  };
  return {
    LockableContainer: ({ children }: { children?: React.ReactNode }) => {
      const { isLocked } = useLockableContainerContext();
      return ReactActual.createElement(
        'lockable-boundary',
        { 'data-locked': String(isLocked) },
        children
      );
    },
  };
});

const mockOrganization = {
  id: 'org_123',
  name: 'Acme Org',
  microdollars_used: 2_000_000,
  total_microdollars_acquired: 10_000_000,
  settings: {},
};

const happyHistory = {
  isPending: false,
  isError: false,
  data: {
    entries: [
      {
        id: 'txn_1',
        date: '2026-05-01T00:00:00.000Z',
        amount_mUsd: 5_000_000,
        expiryDate: null,
        created_at: '2026-05-01T00:00:00.000Z',
        description: 'Kilo Pass organization base issuance',
        credit_category: 'kpo:base:test',
        amount_microdollars: 5_000_000,
        expiry_date: null,
      },
    ],
    previousCursor: null,
    nextCursor: 1,
  },
  refetch: jest.fn(),
};

const happyInvoices = {
  isLoading: false,
  error: null,
  data: {
    entries: [
      {
        id: 'in_123456789',
        number: 'INV-1',
        created: 1767225600,
        amount_due: 12345,
        currency: 'usd',
        status: 'paid',
        invoice_type: 'seats',
        description: 'Seats',
        hosted_invoice_url: 'https://stripe.test/invoice',
        invoice_pdf: 'https://stripe.test/invoice.pdf',
      },
    ],
    hasMore: false,
    nextCursor: null,
  },
};

const previousReact = Reflect.get(globalThis, 'React');
let OrganizationPaymentDetails: typeof OrganizationPaymentDetailsComponent;

beforeAll(async () => {
  Object.assign(globalThis, { React });
  ({ OrganizationPaymentDetails } = await import('./OrganizationPaymentDetails'));
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

beforeEach(() => {
  jest.clearAllMocks();
  mockExpiringCreditGroups = [];
  mockAssumedRole = null;
  mockIsKiloAdmin = false;
  mockUseOrganizationPaymentSummary.mockReturnValue({ data: mockOrganization });
  mockUseOrganizationSummary.mockReturnValue({ data: mockOrganization });
  mockUseOrganizationWithMembers.mockReturnValue({ data: mockOrganization });
  mockUseMutation.mockReturnValue({
    mutateAsync: jest.fn(),
    isPending: false,
    variables: undefined,
  });
  mockUseQuery.mockReturnValue({
    isPending: false,
    isError: false,
    data: { entries: [], previousCursor: null, nextCursor: null },
    refetch: jest.fn(),
  });
  mockUseOrganizationInvoicesPage.mockReturnValue({
    data: { entries: [], hasMore: false, nextCursor: null },
    isLoading: false,
    error: null,
  });
});

function renderPaymentDetails({ role = 'owner' as OrganizationRole, isLocked = true } = {}) {
  return renderToStaticMarkup(
    createElement(
      LockableContainerProvider,
      { value: { isLocked, tooltipWhenLocked: 'Upgrade to Use' } },
      createElement(OrganizationPaymentDetails, { organizationId: 'org_123', role })
    )
  );
}

function getLockableContents(html: string, locked: boolean): string[] {
  const pattern = new RegExp(
    `<lockable-boundary data-locked="${String(locked)}">([\\s\\S]*?)</lockable-boundary>`,
    'g'
  );
  return Array.from(html.matchAll(pattern), match => match[1]);
}

describe('OrganizationPaymentDetails narrow queries', () => {
  it('loads balance and settings from the payment summary and skips header lookup for static titles', () => {
    renderPaymentDetails();

    expect(mockUseOrganizationPaymentSummary).toHaveBeenCalledWith('org_123');
    expect(mockUseOrganizationWithMembers).not.toHaveBeenCalled();
    expect(mockUseOrganizationSummary).toHaveBeenCalledWith('org_123', { enabled: false });
  });
});

describe('OrganizationPaymentDetails effective role gates', () => {
  it('shows credit purchase history to a platform admin without an override', () => {
    mockIsKiloAdmin = true;
    const html = renderPaymentDetails({ role: 'member' });

    expect(html).toContain('Credit purchase history');
    expect(html).toContain('Credit activity');
    expect(html).not.toContain('Billing details form');
  });

  it('hides platform-admin credit purchase history while role-testing a member', () => {
    mockIsKiloAdmin = true;
    mockAssumedRole = 'member';
    const html = renderPaymentDetails({ role: 'owner' });

    expect(html).not.toContain('Credit purchase history');
    expect(html).not.toContain('Credit activity');
    expect(html).not.toContain('Billing details form');
  });
});

describe('OrganizationPaymentDetails read-only mode', () => {
  it('locks mutating controls while leaving balances, receipts, and invoices accessible', () => {
    mockExpiringCreditGroups = [
      { expiry_date: '2027-01-01T00:00:00.000Z', balance_mUsd: 5_000_000 },
    ];
    mockUseQuery.mockReturnValue(happyHistory);
    mockUseOrganizationInvoicesPage.mockReturnValue(happyInvoices);

    const html = renderPaymentDetails();
    const lockedContents = getLockableContents(html, true);
    const lockedHtml = lockedContents.join('\n');

    expect(lockedContents).toHaveLength(5);
    expect(lockedHtml).toContain('Credit purchase options');
    expect(lockedHtml).toContain('Auto top-up controls');
    expect(lockedHtml).toContain('Billing details form');
    expect(lockedHtml).toContain('Low balance alert modal');
    expect(
      lockedContents.some(
        content =>
          content.includes('<button') &&
          !content.includes('Credit purchase options') &&
          !content.includes('Auto top-up controls') &&
          !content.includes('Billing details form') &&
          !content.includes('Low balance alert modal')
      )
    ).toBe(true);

    expect(lockedHtml).not.toContain('Current Balance');
    expect(lockedHtml).not.toContain('in credits expiring at');
    expect(lockedHtml).not.toContain('Credit purchase history');
    expect(lockedHtml).not.toContain('Credit activity');
    expect(lockedHtml).not.toContain('View invoice');
    expect(lockedHtml).not.toContain('Payment History');
    expect(lockedHtml).not.toContain('Invoices');
    expect(lockedHtml).not.toContain('Past Year');
    expect(lockedHtml).not.toContain('All Time');

    expect(html).toContain('Current Balance');
    expect(html).toContain('in credits expiring at');
    expect(html).toContain('Credit purchase history');
    expect(html).toContain('Credit activity');
    expect(html).toContain('Kilo Pass organization base issuance');
    expect(html).toContain('href="/organizations/org_123/subscriptions"');
    expect(html).toContain('Manage subscriptions');
    expect(html).toContain('View invoice');
    expect(html).toContain('Previous');
    expect(html).toContain('Next');
    expect(html).toContain('Payment History');
    expect(html).toContain('Past Year');
    expect(html).toContain('All Time');
    expect(html).toContain('href="https://stripe.test/invoice"');
    expect(html).toContain('href="https://stripe.test/invoice.pdf"');
    expect(lockedHtml).toContain('data-amounts="[100,500,1000]"');
  });

  it('renders mutating controls unlocked when the organization is not locked', () => {
    const html = renderPaymentDetails({ isLocked: false });

    expect(getLockableContents(html, true)).toHaveLength(0);
    expect(getLockableContents(html, false)).toHaveLength(5);
    expect(html).toContain('Credit purchase options');
    expect(html).toContain('Auto top-up controls');
    expect(html).toContain('Billing details form');
  });

  it('leaves credit purchase history loading and retryable failure states unlocked', () => {
    mockUseQuery.mockReturnValue({
      isPending: true,
      isError: false,
      data: undefined,
      refetch: jest.fn(),
    });
    let html = renderPaymentDetails();
    expect(html).toContain('Loading credit purchases...');
    expect(getLockableContents(html, true).join('\n')).not.toContain('Loading credit purchases...');

    const refetch = jest.fn();
    mockUseQuery.mockReturnValue({
      isPending: false,
      isError: true,
      data: undefined,
      refetch,
    });
    html = renderPaymentDetails();
    expect(html).toContain('Could not load credit purchases.');
    expect(html).toContain('Try again');
    expect(getLockableContents(html, true).join('\n')).not.toContain(
      'Could not load credit purchases.'
    );
  });

  it('leaves the empty credit purchase history state unlocked', () => {
    const html = renderPaymentDetails();

    expect(html).toContain('No credit purchases yet.');
    expect(getLockableContents(html, true).join('\n')).not.toContain('No credit purchases yet.');
  });

  it.each([
    {
      label: 'loading',
      result: { data: undefined, isLoading: true, error: null },
      expected: 'data-slot="skeleton"',
      absent: 'No invoices found for this organization.',
    },
    {
      label: 'empty',
      result: {
        data: { entries: [], hasMore: false, nextCursor: null },
        isLoading: false,
        error: null,
      },
      expected: 'No invoices found for this organization.',
      absent: 'data-slot="skeleton"',
    },
    {
      label: 'non-retryable error',
      result: { data: undefined, isLoading: false, error: new Error('Stripe is unavailable') },
      expected: 'Failed to load invoices: Stripe is unavailable',
      absent: 'Try again',
    },
  ])('leaves the invoices $label state unlocked', ({ result, expected, absent }) => {
    mockUseOrganizationInvoicesPage.mockReturnValue(result);
    const html = renderPaymentDetails();
    const lockedHtml = getLockableContents(html, true).join('\n');

    expect(html).toContain(expected);
    expect(html).toContain('Past Year');
    expect(html).not.toContain(absent);
    expect(lockedHtml).not.toContain(expected);
  });
});
