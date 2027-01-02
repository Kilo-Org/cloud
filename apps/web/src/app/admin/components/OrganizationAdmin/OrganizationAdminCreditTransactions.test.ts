import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { OrganizationAdminCreditTransactions as CreditTransactionsComponent } from './OrganizationAdminCreditTransactions';
import type { createRoot as CreateRoot } from 'react-dom/client';

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const requireFromHere = createRequire(__filename);
const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));

function installDom() {
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<html><body><div id="root"></div></body></html>'
  );
  // linkedom does not expose `oninput` as a document property, so React's input-event
  // sniffing falls back to the legacy propertychange polyfill. Declaring the property
  // lets React register native input event listeners.
  document.oninput = null;
  const globals = globalThis as unknown as Record<string, unknown>;
  Object.assign(globals, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return { container: container as HTMLElement, window };
}

const dom = installDom();

(globalThis as typeof globalThis & { React?: typeof React }).React = React;

type MutationOptions = { onSuccess?: (...args: unknown[]) => unknown };

const mockInvalidateOrganizationCredits = jest.fn();
const mockUpdateCreditExpiryMutateAsync =
  jest.fn<
    (input: {
      organizationId: string;
      transactionId: string;
      expiry_date: string | null;
      reason?: string;
    }) => Promise<{ message: string }>
  >();
const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();
let mockTransactions: Array<Record<string, unknown>> = [];
const mockUseMutation = jest.fn((options: MutationOptions) => ({
  ...options,
  isPending: false,
  mutate: jest.fn(),
}));

jest.mock('@tanstack/react-query', () => ({
  useMutation: (options: MutationOptions) => mockUseMutation(options),
}));

jest.mock('@/lib/trpc/utils', () => {
  const queryKey = (path: string[], input?: unknown) =>
    input === undefined ? [path, { type: 'query' }] : [path, { input, type: 'query' }];
  const proc = (path: string[]) => ({
    pathKey: () => [path],
    queryKey: (input?: unknown) => queryKey(path, input),
  });

  return {
    useTRPC: () => ({
      organizations: {
        withMembers: proc(['organizations', 'withMembers']),
        getSummary: proc(['organizations', 'getSummary']),
        getPaymentSummary: proc(['organizations', 'getPaymentSummary']),
        getExpiringCredits: proc(['organizations', 'getExpiringCredits']),
        getCreditBlocks: proc(['organizations', 'getCreditBlocks']),
        admin: {
          creditTransactions: proc(['organizations', 'admin', 'creditTransactions']),
          nextCreditExpiration: proc(['organizations', 'admin', 'nextCreditExpiration']),
        },
      },
    }),
  };
});

jest.mock('@/app/admin/api/organizations/hooks', () => ({
  useAdminOrganizationCreditTransactions: () => ({
    data: { transactions: mockTransactions, total_count: mockTransactions.length },
    isLoading: false,
    error: null,
    refetch: jest.fn(),
  }),
  useAdminOrganizationNextCreditExpiration: () => ({
    data: undefined,
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: jest.fn(),
  }),
  useInvalidateOrganizationCredits: () => mockInvalidateOrganizationCredits,
  useUpdateOrganizationCreditExpiry: () => ({
    mutateAsync: mockUpdateCreditExpiryMutateAsync,
    isPending: false,
  }),
}));

jest.mock('@/app/admin/useAdminCreditManagementPermission', () => ({
  useAdminCreditManagementPermission: () => ({ canManageCredits: true }),
}));

const mockContainer = ({ children }: { children?: React.ReactNode }) =>
  createElement('div', null, children);
jest.mock('@/components/ui/card', () => ({
  Card: mockContainer,
  CardContent: mockContainer,
  CardDescription: mockContainer,
  CardHeader: mockContainer,
  CardTitle: mockContainer,
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    onClick,
    disabled,
    ...rest
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
    [key: string]: unknown;
  }) => createElement('button', { onClick, disabled, ...rest }, children),
}));
jest.mock('@/components/ui/input', () => ({
  Input: (props: Record<string, unknown>) => createElement('input', props),
}));
jest.mock('@/components/ui/label', () => ({
  Label: ({ children, ...rest }: { children?: React.ReactNode; [key: string]: unknown }) =>
    createElement('label', rest, children),
}));
jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children, open }: { children?: React.ReactNode; open?: boolean }) =>
    open ? createElement('div', { 'data-dialog': 'open' }, children) : null,
  DialogContent: mockContainer,
  DialogDescription: mockContainer,
  DialogFooter: mockContainer,
  DialogHeader: mockContainer,
  DialogTitle: mockContainer,
}));
jest.mock('@/components/ui/badge', () => ({ Badge: mockContainer }));
jest.mock('@/components/ui/boolean-badge', () => ({ BooleanBadge: mockContainer }));
jest.mock('@/components/ui/tooltip', () => ({
  Tooltip: mockContainer,
  TooltipContent: mockContainer,
  TooltipTrigger: mockContainer,
}));
jest.mock('@/components/ErrorCard', () => ({ ErrorCard: () => null }));
jest.mock('@/components/LoadingCard', () => ({ LoadingCard: () => null }));
jest.mock('@/components/organizations/FormattedMicrodollars', () => ({
  FormattedMicrodollars: () => null,
}));
jest.mock('lucide-react', () => ({
  CalendarClock: () => null,
  Loader2: () => null,
  Receipt: () => null,
}));
jest.mock('sonner', () => ({
  toast: { success: mockToastSuccess, error: mockToastError },
}));

let OrganizationAdminCreditTransactions: typeof CreditTransactionsComponent;
let createRoot: typeof CreateRoot;

beforeAll(async () => {
  ({ OrganizationAdminCreditTransactions } = await import('./OrganizationAdminCreditTransactions'));
  ({ createRoot } = await import('react-dom/client'));
});

beforeEach(() => {
  mockTransactions = [];
  mockUseMutation.mockClear();
  mockInvalidateOrganizationCredits.mockClear();
  mockUpdateCreditExpiryMutateAsync.mockReset();
  mockToastSuccess.mockClear();
  mockToastError.mockClear();
  dom.container.innerHTML = '';
});

describe('OrganizationAdminCreditTransactions cache invalidation', () => {
  it('invalidates all organization credit caches after admin credit mutations', () => {
    renderToStaticMarkup(
      createElement(OrganizationAdminCreditTransactions, { organizationId: 'org-1' })
    );
    const mutations = mockUseMutation.mock.calls.map(call => call[0]);
    expect(mutations).toHaveLength(2);

    for (const mutation of mutations) {
      mockInvalidateOrganizationCredits.mockClear();
      mutation.onSuccess?.();

      expect(mockInvalidateOrganizationCredits).toHaveBeenCalledTimes(1);
      expect(mockInvalidateOrganizationCredits).toHaveBeenCalledWith({
        organizationId: 'org-1',
      });
    }
  });

  it('renders Edit expiry only for server-eligible promotional grants', () => {
    mockTransactions = [
      {
        id: '11111111-1111-4111-8111-111111111111',
        amount_microdollars: 2_450_000_000,
        expiration_baseline_microdollars_used: 0,
        is_free: true,
        paid_credit_policy: null,
        credit_source: 'promotion',
        description: 'Promo bonus',
        stripe_payment_id: null,
        credit_category: 'organization_custom',
        expiry_date: '2027-12-31T00:00:00.000Z',
        is_closed: false,
        can_edit_expiry: true,
        created_at: '2026-12-31T16:48:16.000Z',
        created_by_kilo_user_id: 'admin-1',
        created_by_user_name: 'Admin',
        created_by_user_email: 'admin@example.com',
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        amount_microdollars: 1_000_000_000,
        expiration_baseline_microdollars_used: 0,
        is_free: false,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        description: 'Paid top-up',
        stripe_payment_id: 'pi_123',
        credit_category: null,
        expiry_date: '2027-12-28T00:00:00.000Z',
        is_closed: false,
        can_edit_expiry: false,
        created_at: '2026-12-28T09:54:37.000Z',
        created_by_kilo_user_id: null,
        created_by_user_name: null,
        created_by_user_email: null,
      },
    ];

    const html = renderToStaticMarkup(
      createElement(OrganizationAdminCreditTransactions, { organizationId: 'org-1' })
    );
    expect(html).toContain('edit-expiry-11111111-1111-4111-8111-111111111111');
    expect(html).not.toContain('edit-expiry-22222222-2222-4222-8222-222222222222');
  });
});

function makeTransaction(overrides: Record<string, unknown> = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    amount_microdollars: 2_450_000_000,
    expiration_baseline_microdollars_used: 0,
    is_free: true,
    paid_credit_policy: null,
    credit_source: 'promotion',
    description: 'Promo bonus',
    stripe_payment_id: null,
    credit_category: 'organization_custom',
    expiry_date: '2027-12-31T00:00:00.000Z',
    is_closed: false,
    can_edit_expiry: true,
    created_at: '2026-12-31T16:48:16.000Z',
    created_by_kilo_user_id: 'admin-1',
    created_by_user_name: 'Admin',
    created_by_user_email: 'admin@example.com',
    ...overrides,
  };
}

function findButton(text: string) {
  const button = Array.from(dom.container.querySelectorAll('button')).find(candidate =>
    candidate.textContent?.includes(text)
  );
  if (!button) throw new Error(`Missing button: ${text}`);
  return button;
}

function getDateInput() {
  const input = dom.container.querySelector('#edit-credit-expiry-date');
  if (!input) throw new Error('Missing date input');
  return input as HTMLInputElement;
}

function getReasonInput() {
  const input = dom.container.querySelector('#edit-credit-expiry-reason');
  if (!input) throw new Error('Missing reason input');
  return input as HTMLInputElement;
}

function getNeverExpireCheckbox() {
  const input = dom.container.querySelector('input[type="checkbox"]');
  if (!input) throw new Error('Missing Never expire checkbox');
  return input as HTMLInputElement;
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    dom.window.HTMLInputElement.prototype,
    'value'
  )?.set;
  if (setter) {
    setter.call(input, value);
  } else {
    input.value = value;
  }
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
}

function setCheckboxChecked(input: HTMLInputElement, checked: boolean) {
  input.checked = checked;
  input.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
}

async function openExpiryDialog(transaction = makeTransaction()) {
  mockTransactions = [transaction];
  const root = createRoot(dom.container);
  await act(async () => {
    root.render(createElement(OrganizationAdminCreditTransactions, { organizationId: 'org-1' }));
  });
  const editButton = dom.container.querySelector(
    `[data-testid="edit-expiry-${String(transaction.id)}"]`
  );
  if (!editButton) throw new Error('Missing Edit expiry button');
  await act(async () => {
    editButton.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  });
  return root;
}

async function submitDialog() {
  const form = dom.container.querySelector('form');
  if (!form) throw new Error('Missing expiry form');
  await act(async () => {
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
}

describe('OrganizationAdminCreditTransactions expiry dialog', () => {
  it('prefills the existing date and disables saving until the form changes', async () => {
    const root = await openExpiryDialog();
    try {
      const dateInput = getDateInput();
      expect(dateInput.value).toBe('2027-12-31');
      expect(findButton('Save expiration')).toHaveProperty('disabled', true);

      await act(async () => {
        setInputValue(dateInput, '');
      });
      expect(findButton('Save expiration')).toHaveProperty('disabled', true);
    } finally {
      act(() => root.unmount());
    }
  });

  it('prefills Never expire for a transaction without an expiry date and keeps saving disabled', async () => {
    const root = await openExpiryDialog(makeTransaction({ expiry_date: null }));
    try {
      expect(getNeverExpireCheckbox().checked).toBe(true);
      expect(getDateInput().disabled).toBe(true);
      expect(findButton('Save expiration')).toHaveProperty('disabled', true);
    } finally {
      act(() => root.unmount());
    }
  });

  it('submits an ISO expiry date, trims the reason, shows the server message, and closes', async () => {
    mockUpdateCreditExpiryMutateAsync.mockResolvedValue({ message: 'Expiration updated' });
    const root = await openExpiryDialog();
    try {
      await act(async () => {
        setInputValue(getDateInput(), '2028-01-15');
        setInputValue(getReasonInput(), '  correcting promo date  ');
      });

      const saveButton = findButton('Save expiration');
      expect(saveButton).toHaveProperty('disabled', false);

      await submitDialog();

      expect(mockUpdateCreditExpiryMutateAsync).toHaveBeenCalledWith({
        organizationId: 'org-1',
        transactionId: '11111111-1111-4111-8111-111111111111',
        expiry_date: '2028-01-15T00:00:00.000Z',
        reason: 'correcting promo date',
      });
      expect(mockToastSuccess).toHaveBeenCalledWith('Expiration updated');
      expect(dom.container.querySelector('[data-dialog="open"]')).toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  it('sends undefined when the reason is empty or whitespace-only', async () => {
    mockUpdateCreditExpiryMutateAsync.mockResolvedValue({ message: 'Expiration updated' });
    const root = await openExpiryDialog();
    try {
      await act(async () => {
        setInputValue(getDateInput(), '2028-01-15');
        setInputValue(getReasonInput(), '   ');
      });

      await submitDialog();

      expect(mockUpdateCreditExpiryMutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({ reason: undefined })
      );
    } finally {
      act(() => root.unmount());
    }
  });

  it('toggling Never expire clears the date and submits a null expiry date', async () => {
    mockUpdateCreditExpiryMutateAsync.mockResolvedValue({ message: 'Expiration updated' });
    const root = await openExpiryDialog();
    try {
      await act(async () => {
        setCheckboxChecked(getNeverExpireCheckbox(), true);
      });
      expect(getDateInput().value).toBe('');
      expect(getDateInput().disabled).toBe(true);

      await submitDialog();

      expect(mockUpdateCreditExpiryMutateAsync).toHaveBeenCalledWith({
        organizationId: 'org-1',
        transactionId: '11111111-1111-4111-8111-111111111111',
        expiry_date: null,
        reason: undefined,
      });
    } finally {
      act(() => root.unmount());
    }
  });

  it('preserves the form and enables Try again after a retryable failure', async () => {
    mockUpdateCreditExpiryMutateAsync.mockRejectedValue(new Error('Temporary outage'));
    const root = await openExpiryDialog();
    try {
      await act(async () => {
        setInputValue(getDateInput(), '2028-01-15');
        setInputValue(getReasonInput(), 'promo correction');
      });
      await submitDialog();

      expect(getDateInput().value).toBe('2028-01-15');
      expect(getReasonInput().value).toBe('promo correction');
      expect(dom.container.textContent).toContain('Temporary outage');
      expect(dom.container.textContent).toContain('Temporary error — you can safely try again.');
      const retryButton = findButton('Try again');
      expect(retryButton).toHaveProperty('disabled', false);
    } finally {
      act(() => root.unmount());
    }
  });

  it('disables submission after a non-retryable failure until the date changes', async () => {
    const nonRetryable = Object.assign(new Error('Invalid expiration date'), {
      data: { code: 'BAD_REQUEST' },
    });
    mockUpdateCreditExpiryMutateAsync.mockRejectedValue(nonRetryable);
    const root = await openExpiryDialog();
    try {
      await act(async () => {
        setInputValue(getDateInput(), '2028-01-15');
      });
      await submitDialog();

      expect(dom.container.textContent).toContain('Invalid expiration date');
      expect(dom.container.textContent).toContain(
        'Fix the date or close this dialog and refresh transactions.'
      );
      expect(findButton('Save expiration')).toHaveProperty('disabled', true);

      await act(async () => {
        setInputValue(getDateInput(), '2028-02-20');
      });
      expect(dom.container.querySelector('[role="alert"]')).toBeNull();
      expect(findButton('Save expiration')).toHaveProperty('disabled', false);
    } finally {
      act(() => root.unmount());
    }
  });

  it('disables all controls and shows Saving while the mutation is in flight', async () => {
    let resolveMutation: (value: { message: string }) => void = () => {};
    mockUpdateCreditExpiryMutateAsync.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveMutation = resolve;
        })
    );
    const root = await openExpiryDialog();
    try {
      await act(async () => {
        setInputValue(getDateInput(), '2028-01-15');
        setInputValue(getReasonInput(), 'promo correction');
      });
      await submitDialog();

      expect(getDateInput().disabled).toBe(true);
      expect(getNeverExpireCheckbox().disabled).toBe(true);
      expect(getReasonInput().disabled).toBe(true);
      expect(findButton('Cancel')).toHaveProperty('disabled', true);
      const savingButton = findButton('Saving...');
      expect(savingButton).toHaveProperty('disabled', true);

      await act(async () => {
        resolveMutation({ message: 'Expiration updated' });
        await Promise.resolve();
      });
    } finally {
      act(() => root.unmount());
    }
  });

  it.each(['FORBIDDEN', 'NOT_FOUND', 'UNAUTHORIZED', 'UNPROCESSABLE_CONTENT'])(
    'disables submission and shows non-retryable guidance for %s',
    async code => {
      const error = Object.assign(new Error(`Rejected: ${code}`), { data: { code } });
      mockUpdateCreditExpiryMutateAsync.mockRejectedValue(error);
      const root = await openExpiryDialog();
      try {
        await act(async () => {
          setInputValue(getDateInput(), '2028-01-15');
        });
        await submitDialog();

        const alert = dom.container.querySelector('[role="alert"]');
        expect(alert?.textContent).toContain(`Rejected: ${code}`);
        expect(alert?.textContent).toContain(
          'Fix the date or close this dialog and refresh transactions.'
        );
        expect(alert?.textContent).not.toContain('Temporary error');
        expect(findButton('Save expiration')).toHaveProperty('disabled', true);
      } finally {
        act(() => root.unmount());
      }
    }
  );

  it.each(['INTERNAL_SERVER_ERROR', 'TOO_MANY_REQUESTS', 'toString'])(
    'enables Try again and shows retryable guidance for %s',
    async code => {
      const error = Object.assign(new Error(`Rejected: ${code}`), { data: { code } });
      mockUpdateCreditExpiryMutateAsync.mockRejectedValue(error);
      const root = await openExpiryDialog();
      try {
        await act(async () => {
          setInputValue(getDateInput(), '2028-01-15');
        });
        await submitDialog();

        const alert = dom.container.querySelector('[role="alert"]');
        expect(alert?.textContent).toContain(`Rejected: ${code}`);
        expect(alert?.textContent).toContain('Temporary error — you can safely try again.');
        expect(findButton('Try again')).toHaveProperty('disabled', false);
      } finally {
        act(() => root.unmount());
      }
    }
  );

  it('falls back to the default message for blank-message errors while preserving non-retryable classification', async () => {
    const error = Object.assign(new Error('   '), { data: { code: 'BAD_REQUEST' } });
    mockUpdateCreditExpiryMutateAsync.mockRejectedValue(error);
    const root = await openExpiryDialog();
    try {
      await act(async () => {
        setInputValue(getDateInput(), '2028-01-15');
      });
      await submitDialog();

      const alert = dom.container.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain('Failed to update expiration date');
      expect(alert?.textContent).toContain(
        'Fix the date or close this dialog and refresh transactions.'
      );
      expect(findButton('Save expiration')).toHaveProperty('disabled', true);
    } finally {
      act(() => root.unmount());
    }
  });

  it('falls back to the default message for non-Error rejections while preserving retryable classification', async () => {
    mockUpdateCreditExpiryMutateAsync.mockRejectedValue({
      data: { code: 'INTERNAL_SERVER_ERROR' },
    });
    const root = await openExpiryDialog();
    try {
      await act(async () => {
        setInputValue(getDateInput(), '2028-01-15');
      });
      await submitDialog();

      const alert = dom.container.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain('Failed to update expiration date');
      expect(alert?.textContent).toContain('Temporary error — you can safely try again.');
      expect(findButton('Try again')).toHaveProperty('disabled', false);
    } finally {
      act(() => root.unmount());
    }
  });

  it('clears a non-retryable error when toggling Never expire but keeps it when editing only the reason', async () => {
    const nonRetryable = Object.assign(new Error('Invalid expiration date'), {
      data: { code: 'BAD_REQUEST' },
    });
    mockUpdateCreditExpiryMutateAsync.mockRejectedValue(nonRetryable);
    const root = await openExpiryDialog();
    try {
      await act(async () => {
        setInputValue(getDateInput(), '2028-01-15');
      });
      await submitDialog();

      expect(dom.container.querySelector('[role="alert"]')).not.toBeNull();
      expect(findButton('Save expiration')).toHaveProperty('disabled', true);

      await act(async () => {
        setInputValue(getReasonInput(), 'corrected promo date');
      });
      expect(dom.container.querySelector('[role="alert"]')?.textContent).toContain(
        'Invalid expiration date'
      );
      expect(findButton('Save expiration')).toHaveProperty('disabled', true);

      await act(async () => {
        setCheckboxChecked(getNeverExpireCheckbox(), true);
      });
      expect(dom.container.querySelector('[role="alert"]')).toBeNull();
      expect(findButton('Save expiration')).toHaveProperty('disabled', false);
    } finally {
      act(() => root.unmount());
    }
  });
});
