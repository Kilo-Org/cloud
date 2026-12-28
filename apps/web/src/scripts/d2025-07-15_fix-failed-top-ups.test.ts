import { beforeEach, describe, expect, jest, test } from '@jest/globals';

const findAdminUserMock = jest.fn<() => Promise<unknown>>();
const closeAllDrizzleConnectionsMock = jest.fn<() => Promise<void>>();
const getStripeClientMock = jest.fn<() => Promise<unknown>>();
const eventsRetrieveMock = jest.fn<(eventId: string) => Promise<unknown>>();
const refundsCreateMock = jest.fn<(params: unknown) => Promise<unknown>>();
const findUserByStripeCustomerIdMock = jest.fn<(customerId: string) => Promise<unknown>>();

jest.mock('@kilocode/db/schema', () => ({
  kilocode_users: { google_user_email: 'kilocode_users.google_user_email' },
  user_admin_notes: {},
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    query: {
      kilocode_users: { findFirst: () => findAdminUserMock() },
    },
    insert: jest.fn(),
  },
  closeAllDrizzleConnections: () => closeAllDrizzleConnectionsMock(),
}));

jest.mock('@kilocode/web-shared/lib/promotionalCredits', () => ({
  grantCreditForCategory: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/stripe-client', () => ({
  getStripeClient: () => getStripeClientMock(),
}));

jest.mock('@/lib/user', () => ({
  findUserByStripeCustomerId: (customerId: string) => findUserByStripeCustomerIdMock(customerId),
}));

jest.mock('drizzle-orm', () => ({
  eq: jest.fn(),
}));

async function waitFor(condition: () => boolean, timeoutMs = 200) {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return condition();
}

async function loadScript() {
  await import('./d2025-07-15_fix-failed-top-ups');
}

function mockStripeClient() {
  getStripeClientMock.mockResolvedValue({
    events: { retrieve: (eventId: string) => eventsRetrieveMock(eventId) },
    refunds: { create: (params: unknown) => refundsCreateMock(params) },
  });
}

describe('fix failed top ups script entrypoint', () => {
  beforeEach(() => {
    jest.resetModules();
    findAdminUserMock.mockReset();
    closeAllDrizzleConnectionsMock.mockReset().mockResolvedValue(undefined);
    getStripeClientMock.mockReset();
    eventsRetrieveMock.mockReset();
    refundsCreateMock.mockReset();
    findUserByStripeCustomerIdMock.mockReset();
    process.exitCode = undefined;
  });

  test('closes database connections after the script completes', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    findAdminUserMock.mockResolvedValue(undefined);

    await loadScript();

    expect(await waitFor(() => closeAllDrizzleConnectionsMock.mock.calls.length > 0)).toBe(true);
    expect(closeAllDrizzleConnectionsMock).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBeUndefined();
  });

  test('sets a failing exit code when closing connections rejects after success', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const closeFailure = new Error('close failed');
    findAdminUserMock.mockResolvedValue(undefined);
    closeAllDrizzleConnectionsMock.mockRejectedValue(closeFailure);

    await loadScript();

    expect(await waitFor(() => closeAllDrizzleConnectionsMock.mock.calls.length > 0)).toBe(true);
    expect(await waitFor(() => process.exitCode === 1)).toBe(true);
    expect(errorSpy).toHaveBeenCalledWith('Error closing database connections:', closeFailure);
  });

  test('logs rejections, sets a failing exit code, and still closes connections', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new Error('database unavailable');
    findAdminUserMock.mockRejectedValue(failure);

    await loadScript();

    expect(await waitFor(() => closeAllDrizzleConnectionsMock.mock.calls.length > 0)).toBe(true);
    expect(closeAllDrizzleConnectionsMock).toHaveBeenCalledTimes(1);
    expect(await waitFor(() => process.exitCode === 1)).toBe(true);
    expect(errorSpy).toHaveBeenCalledWith('Script failed:', failure);
  });

  test('preserves the script failure when closing connections also rejects', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new Error('database unavailable');
    const closeFailure = new Error('close failed');
    findAdminUserMock.mockRejectedValue(failure);
    closeAllDrizzleConnectionsMock.mockRejectedValue(closeFailure);

    await loadScript();

    expect(await waitFor(() => closeAllDrizzleConnectionsMock.mock.calls.length > 0)).toBe(true);
    expect(await waitFor(() => process.exitCode === 1)).toBe(true);
    expect(errorSpy).toHaveBeenCalledWith('Error closing database connections:', closeFailure);
    expect(errorSpy).toHaveBeenCalledWith('Script failed:', failure);
  });

  test('skips refunding when a succeeded charge has no payment intent ID', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const infoSpy = jest.spyOn(console, 'info').mockImplementation(() => {});
    findAdminUserMock.mockResolvedValue({ id: 'admin_user' });
    mockStripeClient();
    eventsRetrieveMock.mockResolvedValue({
      data: {
        object: {
          status: 'succeeded',
          payment_intent: null,
          customer: 'cus_test_001',
        },
      },
    });
    refundsCreateMock.mockResolvedValue({ id: 're_test_001' });
    findUserByStripeCustomerIdMock.mockResolvedValue(undefined);

    await loadScript();

    expect(await waitFor(() => closeAllDrizzleConnectionsMock.mock.calls.length > 0, 1000)).toBe(
      true
    );
    expect(refundsCreateMock).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('missing a payment intent ID'));

    warnSpy.mockRestore();
    infoSpy.mockRestore();
  });

  test('skips customer tracking when a succeeded charge has no customer ID', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const infoSpy = jest.spyOn(console, 'info').mockImplementation(() => {});
    findAdminUserMock.mockResolvedValue({ id: 'admin_user' });
    mockStripeClient();
    eventsRetrieveMock.mockResolvedValue({
      data: {
        object: {
          status: 'succeeded',
          payment_intent: 'pi_test_123',
          customer: null,
        },
      },
    });
    refundsCreateMock.mockResolvedValue({ id: 're_test_123' });
    findUserByStripeCustomerIdMock.mockResolvedValue(undefined);

    await loadScript();

    expect(await waitFor(() => closeAllDrizzleConnectionsMock.mock.calls.length > 0, 1000)).toBe(
      true
    );
    expect(refundsCreateMock).toHaveBeenCalledWith({ payment_intent: 'pi_test_123' });
    expect(findUserByStripeCustomerIdMock).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('missing a customer ID'));

    warnSpy.mockRestore();
    infoSpy.mockRestore();
  });

  test('refunds and tracks customers when charge IDs are strings', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const infoSpy = jest.spyOn(console, 'info').mockImplementation(() => {});
    const customerId = 'cus_test_123';
    findAdminUserMock.mockResolvedValue({ id: 'admin_user' });
    mockStripeClient();
    eventsRetrieveMock.mockResolvedValue({
      data: {
        object: {
          status: 'succeeded',
          payment_intent: 'pi_test_123',
          customer: customerId,
        },
      },
    });
    refundsCreateMock.mockResolvedValue({ id: 're_test_123' });
    findUserByStripeCustomerIdMock.mockResolvedValue(undefined);

    await loadScript();

    expect(await waitFor(() => closeAllDrizzleConnectionsMock.mock.calls.length > 0, 1000)).toBe(
      true
    );
    expect(refundsCreateMock).toHaveBeenCalledWith({ payment_intent: 'pi_test_123' });
    expect(refundsCreateMock.mock.calls.length).toBeGreaterThan(0);
    expect(findUserByStripeCustomerIdMock).toHaveBeenCalledTimes(1);
    expect(findUserByStripeCustomerIdMock).toHaveBeenCalledWith(customerId);

    warnSpy.mockRestore();
    infoSpy.mockRestore();
  });

  test('resolves expanded charge objects to their IDs', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const infoSpy = jest.spyOn(console, 'info').mockImplementation(() => {});
    const customerId = 'cus_test_456';
    findAdminUserMock.mockResolvedValue({ id: 'admin_user' });
    mockStripeClient();
    eventsRetrieveMock.mockResolvedValue({
      data: {
        object: {
          status: 'succeeded',
          payment_intent: { id: 'pi_test_456' },
          customer: { id: customerId },
        },
      },
    });
    refundsCreateMock.mockResolvedValue({ id: 're_test_456' });
    findUserByStripeCustomerIdMock.mockResolvedValue(undefined);

    await loadScript();

    expect(await waitFor(() => closeAllDrizzleConnectionsMock.mock.calls.length > 0, 1000)).toBe(
      true
    );
    expect(refundsCreateMock).toHaveBeenCalledWith({ payment_intent: 'pi_test_456' });
    expect(findUserByStripeCustomerIdMock).toHaveBeenCalledTimes(1);
    expect(findUserByStripeCustomerIdMock).toHaveBeenCalledWith(customerId);

    warnSpy.mockRestore();
    infoSpy.mockRestore();
  });
});
