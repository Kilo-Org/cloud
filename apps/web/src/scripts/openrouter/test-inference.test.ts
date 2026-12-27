import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

const getAuthTokenMock = jest.fn<(...args: unknown[]) => Promise<string>>();
const generateApiTokenMock = jest.fn<(...args: unknown[]) => Promise<string>>();
const dbLimitMock = jest.fn<(...args: unknown[]) => Promise<unknown[]>>();
const dbWhereMock = jest.fn<(...args: unknown[]) => { limit: typeof dbLimitMock }>(() => ({
  limit: dbLimitMock,
}));
const dbFromMock = jest.fn((..._args: unknown[]) => ({ where: dbWhereMock }));
const dbSelectMock = jest.fn((..._args: unknown[]) => ({ from: dbFromMock }));
const fetchMock = jest.fn<(...args: unknown[]) => Promise<unknown>>();

jest.mock('@/scripts/lib/auth', () => ({
  getAuthToken: (...args: unknown[]) => getAuthTokenMock(...args),
}));

jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateApiToken: (...args: unknown[]) => generateApiTokenMock(...args),
  TOKEN_EXPIRY: { oneHour: '1h' },
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: (...args: unknown[]) => dbSelectMock(...args) },
}));

jest.mock('@kilocode/db/schema', () => ({
  kilocode_users: { google_user_email: 'google_user_email' },
}));

jest.mock('drizzle-orm', () => ({
  eq: jest.fn(() => ({})),
}));

const organizationId = '00000000-0000-4000-8000-000000000001';

async function loadRun() {
  return (await import('./test-inference')).run;
}

const originalFetch = globalThis.fetch;

describe('openrouter test-inference', () => {
  let exitSpy: jest.SpiedFunction<typeof process.exit>;
  let errorSpy: jest.SpiedFunction<typeof console.error>;
  let logSpy: jest.SpiedFunction<typeof console.log>;

  beforeEach(() => {
    jest.clearAllMocks();
    getAuthTokenMock.mockReset();
    generateApiTokenMock.mockReset();
    fetchMock.mockReset();
    dbLimitMock.mockReset().mockResolvedValue([]);
    exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit should not be called');
    }) as never);
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    exitSpy.mockRestore();
    errorSpy.mockRestore();
    logSpy.mockRestore();
  });

  test('empty orgId returns exitCode 1 without auth, database, or fetch calls', async () => {
    const run = await loadRun();

    await expect(run('')).resolves.toEqual({ exitCode: 1 });

    expect(exitSpy).not.toHaveBeenCalled();
    expect(getAuthTokenMock).not.toHaveBeenCalled();
    expect(generateApiTokenMock).not.toHaveBeenCalled();
    expect(dbSelectMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Organization ID or user email is required')
    );
  });

  test('missing user lookup returns exitCode 1 without exiting', async () => {
    const run = await loadRun();

    await expect(run('missing-user')).resolves.toEqual({ exitCode: 1 });

    expect(exitSpy).not.toHaveBeenCalled();
    expect(dbSelectMock).toHaveBeenCalledTimes(1);
    expect(generateApiTokenMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Error:'),
      'User with email missing-user not found'
    );
  });

  test('rejected token generation returns exitCode 1 without exiting', async () => {
    const run = await loadRun();
    getAuthTokenMock.mockRejectedValue(new Error('token service unavailable'));

    await expect(run(organizationId)).resolves.toEqual({ exitCode: 1 });

    expect(exitSpy).not.toHaveBeenCalled();
    expect(getAuthTokenMock).toHaveBeenCalledWith(organizationId);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Error:'),
      'token service unavailable'
    );
  });

  test('non-OK inference response returns exitCode 1 without exiting', async () => {
    const run = await loadRun();
    getAuthTokenMock.mockResolvedValue('test-token');
    const jsonMock = jest.fn<() => Promise<never>>().mockRejectedValue(new Error('invalid json'));
    const textMock = jest.fn<() => Promise<string>>().mockResolvedValue('gateway down');
    fetchMock.mockResolvedValue({
      ok: false,
      status: 502,
      statusText: 'Bad Gateway',
      json: jsonMock,
      text: textMock,
    });

    await expect(run(organizationId)).resolves.toEqual({ exitCode: 1 });

    expect(exitSpy).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/openrouter\/chat\/completions$/),
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer test-token',
          'X-KiloCode-OrganizationId': organizationId,
        }),
      })
    );
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Error:'),
      'API request failed: gateway down'
    );
  });
});
