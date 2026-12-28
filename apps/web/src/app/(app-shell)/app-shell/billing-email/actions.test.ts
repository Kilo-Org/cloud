import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as StripeClientModule from '@kilocode/web-shared/lib/stripe-client';
import type * as ActionsModule from './actions';
import { shellUser } from '@/tests/helpers/shell-user.helper';

const mockCaptureException = jest.fn();
const mockRetrieve =
  jest.fn<(customerId: string) => Promise<{ deleted?: boolean; email?: string | null }>>();
const mockUpdate = jest.fn<(customerId: string, params: unknown) => Promise<unknown>>();
const mockGetStripeClient =
  jest.fn<
    () => Promise<{ customers: { retrieve: typeof mockRetrieve; update: typeof mockUpdate } }>
  >();

jest.mock('@sentry/nextjs', () => ({
  captureException: (error: unknown, context?: unknown) => mockCaptureException(error, context),
}));
jest.mock('@/lib/app-shell/session', () => ({
  readActiveAppShellSession: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/stripe-client', () => {
  const actual = jest.requireActual<typeof StripeClientModule>(
    '@kilocode/web-shared/lib/stripe-client'
  );
  return {
    ...actual,
    getStripeClient: () => mockGetStripeClient(),
    isStripeApiSkipped: jest.fn(),
  };
});

const { readActiveAppShellSession } =
  jest.requireMock<typeof SessionModule>('@/lib/app-shell/session');
const { isStripeApiSkipped } = jest.requireMock<typeof StripeClientModule>(
  '@kilocode/web-shared/lib/stripe-client'
);
const { loadBillingEmail, updateBillingEmail } =
  jest.requireActual<typeof ActionsModule>('./actions');

const mockActiveSession = jest.mocked(readActiveAppShellSession);
const mockStripeSkipped = jest.mocked(isStripeApiSkipped);

const USER_ID = '00000000-0000-4000-8000-000000000001';
const USER = shellUser(USER_ID);
const CUSTOMER_ID = USER.stripe_customer_id;

function activeSession(user: typeof USER = USER) {
  return {
    session: { userId: USER_ID, webSessionBinding: null, utsSessionId: 'uts-session' },
    user,
  };
}

function missingCustomerError() {
  return Object.assign(new Error('No such customer'), { code: 'resource_missing' });
}

beforeEach(() => {
  jest.resetAllMocks();
  mockCaptureException.mockReset();
  mockActiveSession.mockResolvedValue(activeSession() as never);
  mockStripeSkipped.mockReturnValue(false);
  mockRetrieve.mockResolvedValue({ deleted: false, email: 'stripe-billing@example.com' });
  mockUpdate.mockResolvedValue({});
  mockGetStripeClient.mockResolvedValue({
    customers: { retrieve: mockRetrieve, update: mockUpdate },
  });
});

describe('loadBillingEmail', () => {
  it('returns the caller Stripe customer email', async () => {
    await expect(loadBillingEmail()).resolves.toEqual({
      status: 'ok',
      email: 'stripe-billing@example.com',
    });
    expect(mockActiveSession).toHaveBeenCalledTimes(1);
    expect(mockRetrieve).toHaveBeenCalledWith(CUSTOMER_ID);
  });

  it('reports an ended session without calling Stripe', async () => {
    mockActiveSession.mockResolvedValue(null);

    await expect(loadBillingEmail()).resolves.toEqual({ status: 'unauthenticated' });
    expect(mockGetStripeClient).not.toHaveBeenCalled();
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it('falls back to the account email when there is no customer or Stripe is skipped', async () => {
    mockActiveSession.mockResolvedValue(
      activeSession({ ...USER, stripe_customer_id: '' }) as never
    );
    await expect(loadBillingEmail()).resolves.toEqual({
      status: 'ok',
      email: USER.google_user_email,
    });
    expect(mockGetStripeClient).not.toHaveBeenCalled();

    mockActiveSession.mockResolvedValue(activeSession() as never);
    mockStripeSkipped.mockReturnValue(true);
    await expect(loadBillingEmail()).resolves.toEqual({
      status: 'ok',
      email: USER.google_user_email,
    });
    expect(mockGetStripeClient).not.toHaveBeenCalled();
  });

  it.each([
    { deleted: true, email: 'stripe-billing@example.com' },
    { deleted: false, email: null },
  ])('falls back when the customer is deleted or has no email', async customer => {
    mockRetrieve.mockResolvedValue(customer);

    await expect(loadBillingEmail()).resolves.toEqual({
      status: 'ok',
      email: USER.google_user_email,
    });
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('handles a missing customer gracefully', async () => {
    mockRetrieve.mockRejectedValue(missingCustomerError());

    await expect(loadBillingEmail()).resolves.toEqual({
      status: 'ok',
      email: USER.google_user_email,
    });
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('reports an unexpected Stripe failure without logging the email', async () => {
    const error = new Error('Stripe unavailable');
    mockRetrieve.mockRejectedValue(error);

    await expect(loadBillingEmail()).resolves.toEqual({
      status: 'ok',
      email: USER.google_user_email,
    });
    expect(mockCaptureException).toHaveBeenCalledWith(error, {
      tags: { action: 'load_billing_email', userId: USER_ID },
    });
    expect(JSON.stringify(mockCaptureException.mock.calls)).not.toContain('@example');
  });
});

describe('updateBillingEmail', () => {
  it('trims the email and updates only the session caller customer', async () => {
    await expect(
      updateBillingEmail({
        email: '  new-billing@example.com  ',
        userId: '00000000-0000-4000-8000-000000000002',
        customerId: 'cus_other',
      } as never)
    ).resolves.toEqual({ ok: true, email: 'new-billing@example.com' });

    expect(mockActiveSession).toHaveBeenCalledTimes(1);
    expect(mockRetrieve).toHaveBeenCalledWith(CUSTOMER_ID);
    expect(mockUpdate).toHaveBeenCalledWith(CUSTOMER_ID, {
      email: 'new-billing@example.com',
      metadata: { send_billing_email: 'true' },
    });
  });

  it('accepts a valid email at the 254 character bound', async () => {
    const email = `${'a'.repeat(242)}@example.com`;

    await expect(updateBillingEmail({ email })).resolves.toEqual({ ok: true, email });
    expect(mockUpdate).toHaveBeenCalledWith(CUSTOMER_ID, {
      email,
      metadata: { send_billing_email: 'true' },
    });
  });

  it.each([
    { email: '' },
    { email: '   ' },
    { email: 'not-an-email' },
    { email: `${'a'.repeat(243)}@example.com` },
  ])('rejects invalid email input without calling Stripe', async input => {
    await expect(updateBillingEmail(input)).resolves.toEqual({
      ok: false,
      error: 'Enter a valid billing email address.',
    });
    expect(mockGetStripeClient).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('returns an ended-session error without calling Stripe', async () => {
    mockActiveSession.mockResolvedValue(null);

    await expect(updateBillingEmail({ email: 'new-billing@example.com' })).resolves.toEqual({
      ok: false,
      error: "This page's session has ended. Close this window and start again from the Kilo App.",
    });
    expect(mockGetStripeClient).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('handles no customer and a skipped Stripe API gracefully', async () => {
    mockActiveSession.mockResolvedValue(
      activeSession({ ...USER, stripe_customer_id: '' }) as never
    );
    await expect(updateBillingEmail({ email: 'new-billing@example.com' })).resolves.toEqual({
      ok: false,
      error: 'Billing email updates are unavailable right now. Try again later.',
    });

    mockActiveSession.mockResolvedValue(activeSession() as never);
    mockStripeSkipped.mockReturnValue(true);
    await expect(updateBillingEmail({ email: 'new-billing@example.com' })).resolves.toEqual({
      ok: false,
      error: 'Billing email updates are unavailable right now. Try again later.',
    });
    expect(mockGetStripeClient).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('handles a deleted Stripe customer without updating it', async () => {
    mockRetrieve.mockResolvedValue({ deleted: true });

    await expect(updateBillingEmail({ email: 'new-billing@example.com' })).resolves.toEqual({
      ok: false,
      error: 'Your billing account is no longer active.',
    });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('handles a missing Stripe customer gracefully', async () => {
    mockRetrieve.mockRejectedValue(missingCustomerError());

    await expect(updateBillingEmail({ email: 'new-billing@example.com' })).resolves.toEqual({
      ok: false,
      error: 'We could not find your billing account. Try again later.',
    });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('reports an unexpected failure with a user-safe message and no email', async () => {
    const error = new Error('Stripe write failed');
    mockUpdate.mockRejectedValue(error);

    await expect(updateBillingEmail({ email: 'secret-billing@example.com' })).resolves.toEqual({
      ok: false,
      error: 'Could not update billing email. Try again.',
    });
    expect(mockCaptureException).toHaveBeenCalledWith(error, {
      tags: { action: 'update_billing_email', userId: USER_ID },
    });
    expect(JSON.stringify(mockCaptureException.mock.calls)).not.toContain(
      'secret-billing@example.com'
    );
  });
});
