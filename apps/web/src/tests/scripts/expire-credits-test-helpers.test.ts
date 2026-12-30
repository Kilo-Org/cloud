import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

const mockPrimaryDatabaseHost = jest.fn<() => string>();
const mockExit = jest.fn<(code?: string | number | null) => never>();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {},
  primaryDatabaseHost: () => mockPrimaryDatabaseHost(),
}));

jest.mock('@kilocode/web-shared/tests/helpers/user.helper', () => ({
  defineTestUserInsert: (row: unknown) => row,
}));

async function loadAssertLocalDatabase() {
  const { assertLocalDatabase } = await import('@/scripts/lib/expire-credits-test-helpers');
  return assertLocalDatabase;
}

describe('assertLocalDatabase', () => {
  const originalEnv = { ...process.env };
  let errorSpy: jest.SpiedFunction<typeof console.error>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockPrimaryDatabaseHost.mockReset();
    delete process.env.USE_PRODUCTION_DB;
    delete process.env.POSTGRES_SCRIPT_URL;
    delete process.env.POSTGRES_URL;
    mockExit.mockImplementation(code => {
      throw new Error(`exit:${code}`);
    });
    jest.spyOn(process, 'exit').mockImplementation(mockExit);
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    for (const key of ['USE_PRODUCTION_DB', 'POSTGRES_SCRIPT_URL', 'POSTGRES_URL'] as const) {
      const value = originalEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    jest.restoreAllMocks();
  });

  test('accepts loopback hosts from primaryDatabaseHost regardless of raw env vars', async () => {
    const assertLocalDatabase = await loadAssertLocalDatabase();
    process.env.POSTGRES_SCRIPT_URL = 'postgres://db.example.com:5432/app';
    process.env.POSTGRES_URL = 'postgres://db.example.com:5432/app';
    mockPrimaryDatabaseHost.mockReturnValue('localhost');

    assertLocalDatabase();

    expect(mockPrimaryDatabaseHost).toHaveBeenCalledTimes(1);
    expect(mockExit).not.toHaveBeenCalled();
  });

  test('exits with code 1 for a non-loopback host without logging the raw database URL', async () => {
    const assertLocalDatabase = await loadAssertLocalDatabase();
    process.env.POSTGRES_SCRIPT_URL = 'postgres://localhost:5432/app';
    process.env.POSTGRES_URL = 'postgres://localhost:5432/app';
    mockPrimaryDatabaseHost.mockReturnValue('remote.example.com');

    expect(() => assertLocalDatabase()).toThrow('exit:1');

    expect(mockExit).toHaveBeenCalledWith(1);
    const logged = errorSpy.mock.calls.flat().join(' ');
    expect(logged).toContain('remote.example.com');
    expect(logged).not.toContain('postgres://');
  });

  test('exits with code 1 when USE_PRODUCTION_DB is true without consulting the resolver', async () => {
    const assertLocalDatabase = await loadAssertLocalDatabase();
    process.env.USE_PRODUCTION_DB = 'true';
    mockPrimaryDatabaseHost.mockReturnValue('localhost');

    expect(() => assertLocalDatabase()).toThrow('exit:1');

    expect(mockExit).toHaveBeenCalledWith(1);
    expect(mockPrimaryDatabaseHost).not.toHaveBeenCalled();
  });

  test('propagates errors thrown by primaryDatabaseHost', async () => {
    const assertLocalDatabase = await loadAssertLocalDatabase();
    mockPrimaryDatabaseHost.mockImplementation(() => {
      throw new Error('unavailable when database URLs come from STS');
    });

    expect(() => assertLocalDatabase()).toThrow('unavailable when database URLs come from STS');
    expect(mockExit).not.toHaveBeenCalled();
  });
});
