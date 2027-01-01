import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root, createRoot as CreateRoot } from 'react-dom/client';
import type { OrganizationAdminCreditTransactions as CreditTransactionsComponent } from './OrganizationAdminCreditTransactions';

(globalThis as typeof globalThis & { React?: typeof React }).React = React;

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const requireFromHere = createRequire(__filename);
const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));

function installDom() {
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
  );
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return {
    window,
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

type MutationOptions = { onSuccess?: (...args: unknown[]) => unknown };

const mockInvalidateOrganizationCredits = jest.fn();
const mockUpdateCreditExpiryMutateAsync =
  jest.fn<(input: Record<string, unknown>) => Promise<unknown>>();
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
  Input: ({
    onChange,
    ...props
  }: React.InputHTMLAttributes<HTMLInputElement> & {
    onChange?: (event: React.ChangeEvent<HTMLInputElement>) => void;
  }) => createElement('input', { ...props, onInput: onChange }),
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
let dom: ReturnType<typeof installDom>;
let activeRoot: Root | null = null;

const organizationId = 'org-1';
const originalExpiryDate = '2099-12-31T00:00:00.000Z';
const changedExpiryDate = '2099-12-30';
const alternateExpiryDate = '2099-12-29';
const promoTransactionId = '11111111-1111-4111-8111-111111111111';

const promotionalTransaction = {
  id: promoTransactionId,
  amount_microdollars: 2_450_000_000,
  expiration_baseline_microdollars_used: 0,
  is_free: true,
  paid_credit_policy: null,
  credit_source: 'promotion',
  description: 'Promo bonus',
  stripe_payment_id: null,
  credit_category: 'organization_custom',
  expiry_date: originalExpiryDate,
  is_closed: false,
  can_edit_expiry: true,
  created_at: '2026-12-31T16:48:16.000Z',
  created_by_kilo_user_id: 'admin-1',
  created_by_user_name: 'Admin',
  created_by_user_email: null,
};

function trpcError(code: string, message: string): Error & { data: { code: string } } {
  return Object.assign(new Error(message), { data: { code } });
}

async function settle(action: () => void = () => {}) {
  await act(async () => {
    action();
    await Promise.resolve();
    await Promise.resolve();
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  });
}

beforeAll(async () => {
  dom = installDom();
  ({ createRoot } = await import('react-dom/client'));
  ({ OrganizationAdminCreditTransactions } = await import('./OrganizationAdminCreditTransactions'));
});

afterAll(() => {
  dom.cleanup();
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

afterEach(async () => {
  if (activeRoot) {
    const root = activeRoot;
    activeRoot = null;
    await act(async () => {
      root.unmount();
    });
  }
  dom.container.innerHTML = '';
});

function setInput(id: string, value: string) {
  const input = dom.container.querySelector(`#${id}`) as HTMLInputElement | null;
  if (!input) throw new Error(`Input missing: ${id}`);
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
  if (!setter) throw new Error(`value setter missing: ${id}`);
  setter.call(input, value);
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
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

function neverExpireCheckbox() {
  const found = Array.from(dom.container.querySelectorAll('input[type="checkbox"]')).find(element =>
    element.parentElement?.textContent?.includes('Never expire')
  );
  if (!found) throw new Error('Never expire checkbox missing');
  return found as HTMLInputElement;
}

function setNeverExpire(checked: boolean) {
  const checkbox = neverExpireCheckbox();
  checkbox.checked = checked;
  checkbox.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
}

function submitButton() {
  const button = dom.container.querySelector(
    'form button[type="submit"]'
  ) as HTMLButtonElement | null;
  if (!button) throw new Error('Submit button missing');
  return button;
}

function findButton(text: string) {
  const button = Array.from(dom.container.querySelectorAll('button')).find(candidate =>
    candidate.textContent?.includes(text)
  );
  if (!button) throw new Error(`Missing button: ${text}`);
  return button;
}

function alertText() {
  return dom.container.querySelector('[role="alert"]')?.textContent ?? null;
}

async function renderDialog(transaction: Record<string, unknown> = promotionalTransaction) {
  mockTransactions = [transaction];
  const root = createRoot(dom.container);
  activeRoot = root;
  await settle(() => {
    root.render(createElement(OrganizationAdminCreditTransactions, { organizationId }));
  });
  const editButton = dom.container.querySelector(
    `[data-testid="edit-expiry-${String(transaction.id)}"]`
  ) as HTMLButtonElement | null;
  if (!editButton) throw new Error('Edit expiry button missing');
  await settle(() => {
    editButton.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  });
  if (!dom.container.querySelector('form')) throw new Error('Edit expiry form missing');
}

async function submitExpiryForm() {
  const form = dom.container.querySelector('form');
  if (!form) throw new Error('Edit expiry form missing');
  await settle(() => {
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  });
}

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

describe('OrganizationAdminCreditTransactions expiry dialog', () => {
  it('prefills the existing date and disables saving until the form changes', async () => {
    await renderDialog();

    const dateInput = getDateInput();
    expect(dateInput.value).toBe('2099-12-31');
    expect(findButton('Save expiration')).toHaveProperty('disabled', true);

    await settle(() => setInput('edit-credit-expiry-date', ''));
    expect(findButton('Save expiration')).toHaveProperty('disabled', true);
  });

  it('prefills Never expire for a transaction without an expiry date and keeps saving disabled', async () => {
    await renderDialog({ ...promotionalTransaction, expiry_date: null });

    expect(neverExpireCheckbox().checked).toBe(true);
    expect(getDateInput().disabled).toBe(true);
    expect(findButton('Save expiration')).toHaveProperty('disabled', true);
  });

  it('submits an ISO expiry date, trims the reason, shows the server message, and closes', async () => {
    mockUpdateCreditExpiryMutateAsync.mockResolvedValue({ message: 'Expiration updated' });
    await renderDialog();
    await settle(() => setInput('edit-credit-expiry-date', alternateExpiryDate));
    await settle(() => setInput('edit-credit-expiry-reason', '  correcting promo date  '));

    const saveButton = findButton('Save expiration');
    expect(saveButton).toHaveProperty('disabled', false);

    await submitExpiryForm();

    expect(mockUpdateCreditExpiryMutateAsync).toHaveBeenCalledWith({
      organizationId,
      transactionId: promoTransactionId,
      expiry_date: new Date(alternateExpiryDate).toISOString(),
      reason: 'correcting promo date',
    });
    expect(mockToastSuccess).toHaveBeenCalledWith('Expiration updated');
    expect(dom.container.querySelector('[data-dialog="open"]')).toBeNull();
  });

  it('sends undefined when the reason is empty or whitespace-only', async () => {
    mockUpdateCreditExpiryMutateAsync.mockResolvedValue({ message: 'Expiration updated' });
    await renderDialog();
    await settle(() => setInput('edit-credit-expiry-date', alternateExpiryDate));
    await settle(() => setInput('edit-credit-expiry-reason', '   '));

    await submitExpiryForm();

    expect(mockUpdateCreditExpiryMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ reason: undefined })
    );
  });

  it('toggling Never expire clears the date and submits a null expiry date', async () => {
    mockUpdateCreditExpiryMutateAsync.mockResolvedValue({ message: 'Expiration updated' });
    await renderDialog();
    await settle(() => setNeverExpire(true));
    expect(getDateInput().value).toBe('');
    expect(getDateInput().disabled).toBe(true);

    await submitExpiryForm();

    expect(mockUpdateCreditExpiryMutateAsync).toHaveBeenCalledWith({
      organizationId,
      transactionId: promoTransactionId,
      expiry_date: null,
      reason: undefined,
    });
  });

  it('preserves the form and enables Try again after a retryable failure', async () => {
    mockUpdateCreditExpiryMutateAsync.mockRejectedValue(new Error('Temporary outage'));
    await renderDialog();
    await settle(() => setInput('edit-credit-expiry-date', alternateExpiryDate));
    await settle(() => setInput('edit-credit-expiry-reason', 'promo correction'));
    await submitExpiryForm();

    expect(getDateInput().value).toBe(alternateExpiryDate);
    expect(getReasonInput().value).toBe('promo correction');
    expect(dom.container.textContent).toContain('Temporary outage');
    expect(dom.container.textContent).toContain('Temporary error — you can safely try again.');
    const retryButton = findButton('Try again');
    expect(retryButton).toHaveProperty('disabled', false);
  });

  it('disables submission after a non-retryable failure until the date changes', async () => {
    mockUpdateCreditExpiryMutateAsync.mockRejectedValue(
      trpcError('BAD_REQUEST', 'Invalid expiration date')
    );
    await renderDialog();
    await settle(() => setInput('edit-credit-expiry-date', alternateExpiryDate));
    await submitExpiryForm();

    expect(dom.container.textContent).toContain('Invalid expiration date');
    expect(dom.container.textContent).toContain(
      'Fix the date or close this dialog and refresh transactions.'
    );
    expect(findButton('Save expiration')).toHaveProperty('disabled', true);

    await settle(() => setInput('edit-credit-expiry-date', changedExpiryDate));
    expect(dom.container.querySelector('[role="alert"]')).toBeNull();
    expect(findButton('Save expiration')).toHaveProperty('disabled', false);
  });

  it('disables all controls and shows Saving while the mutation is in flight', async () => {
    let resolveMutation: (value: { message: string }) => void = () => {};
    mockUpdateCreditExpiryMutateAsync.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveMutation = resolve;
        })
    );
    await renderDialog();
    await settle(() => setInput('edit-credit-expiry-date', alternateExpiryDate));
    await settle(() => setInput('edit-credit-expiry-reason', 'promo correction'));
    await submitExpiryForm();

    expect(getDateInput().disabled).toBe(true);
    expect(neverExpireCheckbox().disabled).toBe(true);
    expect(getReasonInput().disabled).toBe(true);
    expect(findButton('Cancel')).toHaveProperty('disabled', true);
    const savingButton = findButton('Saving...');
    expect(savingButton).toHaveProperty('disabled', true);

    await settle(() => resolveMutation({ message: 'Expiration updated' }));
  });
});

describe('OrganizationAdminCreditTransactions expiry edit errors', () => {
  it.each(['BAD_REQUEST', 'FORBIDDEN', 'NOT_FOUND', 'UNAUTHORIZED', 'UNPROCESSABLE_CONTENT'])(
    'disables submission with non-retryable guidance for %s',
    async code => {
      mockUpdateCreditExpiryMutateAsync.mockRejectedValueOnce(
        trpcError(code, `Update rejected: ${code}`)
      );
      await renderDialog();
      await settle(() => setInput('edit-credit-expiry-date', changedExpiryDate));
      await submitExpiryForm();

      expect(mockUpdateCreditExpiryMutateAsync).toHaveBeenCalledTimes(1);
      const text = alertText();
      expect(text).toContain(`Update rejected: ${code}`);
      expect(text).toContain('Fix the date or close this dialog and refresh transactions.');
      expect(text).not.toContain('Temporary error');
      const button = submitButton();
      expect(button.textContent).toBe('Save expiration');
      expect(button.disabled).toBe(true);
    }
  );

  it.each([
    ['INTERNAL_SERVER_ERROR', () => trpcError('INTERNAL_SERVER_ERROR', 'Temporary outage')],
    ['missing data.code', () => new Error('Network down')],
    ['prototype property name code', () => trpcError('toString', 'Unknown code')],
  ] as const)(
    'allows retry with retryable guidance for %s and closes on success',
    async (_label, makeError) => {
      mockUpdateCreditExpiryMutateAsync
        .mockRejectedValueOnce(makeError())
        .mockResolvedValueOnce({ message: 'Expiration updated' });
      await renderDialog();
      await settle(() => setInput('edit-credit-expiry-date', changedExpiryDate));
      await settle(() => setInput('edit-credit-expiry-reason', 'Fixing typo'));
      await submitExpiryForm();

      expect(mockUpdateCreditExpiryMutateAsync).toHaveBeenCalledTimes(1);
      expect(mockUpdateCreditExpiryMutateAsync).toHaveBeenCalledWith({
        organizationId,
        transactionId: promoTransactionId,
        expiry_date: new Date(changedExpiryDate).toISOString(),
        reason: 'Fixing typo',
      });
      const text = alertText();
      expect(text).toContain('Temporary error — you can safely try again.');
      expect(text).not.toContain('Fix the date or close this dialog');
      const button = submitButton();
      expect(button.textContent).toBe('Try again');
      expect(button.disabled).toBe(false);

      await submitExpiryForm();

      expect(mockUpdateCreditExpiryMutateAsync).toHaveBeenCalledTimes(2);
      expect(mockToastSuccess).toHaveBeenCalledWith('Expiration updated');
      expect(dom.container.querySelector('form')).toBeNull();
    }
  );

  it('falls back to a generic message for non-Error rejections while remaining retryable', async () => {
    mockUpdateCreditExpiryMutateAsync.mockRejectedValueOnce('network failure');
    await renderDialog();
    await settle(() => setInput('edit-credit-expiry-date', changedExpiryDate));
    await submitExpiryForm();

    const text = alertText();
    expect(text).toContain('Failed to update expiration date');
    expect(text).toContain('Temporary error — you can safely try again.');
    const button = submitButton();
    expect(button.textContent).toBe('Try again');
    expect(button.disabled).toBe(false);
  });

  it('falls back to a generic message for whitespace-only Error messages and preserves non-retryable codes', async () => {
    mockUpdateCreditExpiryMutateAsync.mockRejectedValueOnce(
      Object.assign(new Error('   '), { data: { code: 'NOT_FOUND' } })
    );
    await renderDialog();
    await settle(() => setInput('edit-credit-expiry-date', changedExpiryDate));
    await submitExpiryForm();

    const text = alertText();
    expect(text).toContain('Failed to update expiration date');
    expect(text).not.toContain('   ');
    expect(text).toContain('Fix the date or close this dialog and refresh transactions.');
    const button = submitButton();
    expect(button.textContent).toBe('Save expiration');
    expect(button.disabled).toBe(true);
  });

  it('preserves non-retryable errors when editing the reason and clears them when the date changes', async () => {
    mockUpdateCreditExpiryMutateAsync.mockRejectedValueOnce(
      trpcError('BAD_REQUEST', 'Invalid expiration date')
    );
    await renderDialog();
    await settle(() => setInput('edit-credit-expiry-date', changedExpiryDate));
    await submitExpiryForm();

    expect(alertText()).toContain('Invalid expiration date');
    expect(submitButton().disabled).toBe(true);

    await settle(() => setInput('edit-credit-expiry-reason', 'Correcting date'));
    expect(alertText()).toContain('Invalid expiration date');
    expect(submitButton().disabled).toBe(true);
    expect(submitButton().textContent).toBe('Save expiration');

    await settle(() => setInput('edit-credit-expiry-date', alternateExpiryDate));
    expect(alertText()).toBeNull();
    expect(submitButton().disabled).toBe(false);
    expect(submitButton().textContent).toBe('Save expiration');
  });

  it('clears non-retryable errors when Never expire is toggled', async () => {
    mockUpdateCreditExpiryMutateAsync.mockRejectedValueOnce(
      trpcError('FORBIDDEN', 'Expiration change forbidden')
    );
    await renderDialog();
    await settle(() => setInput('edit-credit-expiry-date', changedExpiryDate));
    await submitExpiryForm();

    expect(alertText()).toContain('Expiration change forbidden');
    expect(submitButton().disabled).toBe(true);

    await settle(() => setNeverExpire(true));

    expect(alertText()).toBeNull();
    expect(neverExpireCheckbox().checked).toBe(true);
    expect(submitButton().disabled).toBe(false);
    expect(submitButton().textContent).toBe('Save expiration');
  });
});
