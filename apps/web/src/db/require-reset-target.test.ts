import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

function dbUrl(database: string): string {
  return `postgres://localhost:5432/${database}`;
}

const APP_DB = dbUrl('postgres');
const PRODUCTION_DB = dbUrl('production');
const OTHER_DB = dbUrl('other');

const ENV_KEYS = [
  'USE_PRODUCTION_DB',
  'POSTGRES_URL',
  'POSTGRES_URL_PRODUCTION',
  'POSTGRES_SCRIPT_URL',
] as const;

const initialEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));

class ExitSignal extends Error {}

async function loadResetGuard(): Promise<{
  exitSpy: jest.SpiedFunction<typeof process.exit>;
  error: jest.SpiedFunction<typeof console.error>;
}> {
  const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {
    throw new ExitSignal();
  }) as never);
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  await jest.isolateModulesAsync(async () => {
    try {
      await import('./require-reset-target');
    } catch (err) {
      if (!(err instanceof ExitSignal)) throw err;
    }
  });
  return { exitSpy, error };
}

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  jest.restoreAllMocks();
});

afterEach(() => {
  jest.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (initialEnv[key] === undefined) delete process.env[key];
    else process.env[key] = initialEnv[key];
  }
});

describe('require-reset-target', () => {
  it('validates against POSTGRES_URL_PRODUCTION when USE_PRODUCTION_DB=true', async () => {
    process.env.USE_PRODUCTION_DB = 'true';
    process.env.POSTGRES_URL = APP_DB;
    process.env.POSTGRES_URL_PRODUCTION = PRODUCTION_DB;
    process.env.POSTGRES_SCRIPT_URL = PRODUCTION_DB;

    const { exitSpy } = await loadResetGuard();

    expect(exitSpy).not.toHaveBeenCalled();
    expect(process.env.POSTGRES_SCRIPT_URL).toBe(PRODUCTION_DB);
  });

  it('refuses a script URL that matches POSTGRES_URL but not POSTGRES_URL_PRODUCTION', async () => {
    process.env.USE_PRODUCTION_DB = 'true';
    process.env.POSTGRES_URL = APP_DB;
    process.env.POSTGRES_URL_PRODUCTION = PRODUCTION_DB;
    process.env.POSTGRES_SCRIPT_URL = APP_DB;

    const { exitSpy, error } = await loadResetGuard();

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining(
        'POSTGRES_URL_PRODUCTION and POSTGRES_SCRIPT_URL name different databases'
      )
    );
  });

  it('inherits POSTGRES_URL_PRODUCTION when POSTGRES_SCRIPT_URL is unset', async () => {
    process.env.USE_PRODUCTION_DB = 'true';
    process.env.POSTGRES_URL = APP_DB;
    process.env.POSTGRES_URL_PRODUCTION = PRODUCTION_DB;

    const { exitSpy } = await loadResetGuard();

    expect(exitSpy).not.toHaveBeenCalled();
    expect(process.env.POSTGRES_SCRIPT_URL).toBe(PRODUCTION_DB);
  });

  it('refuses when only POSTGRES_URL is set under USE_PRODUCTION_DB=true', async () => {
    process.env.USE_PRODUCTION_DB = 'true';
    process.env.POSTGRES_URL = APP_DB;

    const { exitSpy, error } = await loadResetGuard();

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('neither POSTGRES_URL_PRODUCTION nor POSTGRES_SCRIPT_URL is set')
    );
    expect(process.env.POSTGRES_SCRIPT_URL).toBeUndefined();
  });

  it('uses POSTGRES_URL when USE_PRODUCTION_DB is not true', async () => {
    process.env.POSTGRES_URL = APP_DB;

    const { exitSpy } = await loadResetGuard();

    expect(exitSpy).not.toHaveBeenCalled();
    expect(process.env.POSTGRES_SCRIPT_URL).toBe(APP_DB);
  });

  it('reports a mismatch against POSTGRES_URL by default', async () => {
    process.env.POSTGRES_URL = APP_DB;
    process.env.POSTGRES_SCRIPT_URL = OTHER_DB;

    const { exitSpy, error } = await loadResetGuard();

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('POSTGRES_URL and POSTGRES_SCRIPT_URL name different databases')
    );
  });
});
