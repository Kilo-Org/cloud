import { beforeEach, describe, expect, jest, test } from '@jest/globals';

const findAdminUserMock = jest.fn<() => Promise<unknown>>();
const closeAllDrizzleConnectionsMock = jest.fn<() => Promise<void>>();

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
  getStripeClient: jest.fn(),
}));

jest.mock('@/lib/user', () => ({
  findUserByStripeCustomerId: jest.fn(),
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

describe('fix failed top ups script entrypoint', () => {
  beforeEach(() => {
    jest.resetModules();
    findAdminUserMock.mockReset();
    closeAllDrizzleConnectionsMock.mockReset().mockResolvedValue(undefined);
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
});
