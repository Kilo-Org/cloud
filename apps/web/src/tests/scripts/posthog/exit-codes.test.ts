import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { spawnSync } from 'child_process';
import { join, resolve } from 'path';

const mockGetEnvVariable = jest.fn<(name: string) => string | undefined>();
const mockReadFileSync = jest.fn<(...args: unknown[]) => string>();
const mockReaddirSync = jest.fn<() => { name: string; isDirectory: () => boolean }[]>();
const mockWriteFile = jest.fn<(...args: unknown[]) => Promise<void>>();
const mockCloseAllDrizzleConnections = jest.fn<() => Promise<void>>();
const mockFetch = jest.fn<(...args: unknown[]) => Promise<Response>>();
const mockPostHogCapture = jest.fn<(...args: unknown[]) => void>();
const mockPostHogFlush = jest.fn<() => Promise<void>>();
const mockPostHogShutdown = jest.fn<() => Promise<void>>();
let mockPostHogErrorHandler: ((err: unknown) => void) | undefined;
const mockPostHogOn = jest.fn((event: string, handler: (err: unknown) => void) => {
  if (event === 'error') {
    mockPostHogErrorHandler = handler;
  }
});

jest.mock('@/lib/load-env', () => ({}));
jest.mock('@kilocode/web-shared/lib/dotenvx', () => ({
  getEnvVariable: (name: string) => mockGetEnvVariable(name),
}));
jest.mock('@/lib/web-config.server', () => ({
  POSTHOG_API_BASE: 'https://posthog.example.test',
  POSTHOG_PROJECT_ID: '1',
}));
jest.mock('fs', () => ({
  readFileSync: (...args: unknown[]) => mockReadFileSync(...args),
  readdirSync: () => mockReaddirSync(),
}));
jest.mock('@kilocode/db', () => ({
  MissingDatabaseConfigError: class MissingDatabaseConfigError extends Error {},
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  closeAllDrizzleConnections: () => mockCloseAllDrizzleConnections(),
}));
jest.mock('fs/promises', () => ({
  writeFile: (...args: unknown[]) => mockWriteFile(...args),
}));
jest.mock('posthog-node', () => ({
  PostHog: jest.fn().mockImplementation(() => ({
    on: (event: string, handler: (err: unknown) => void) => mockPostHogOn(event, handler),
    capture: (...args: unknown[]) => mockPostHogCapture(...args),
    flush: () => mockPostHogFlush(),
    shutdown: () => mockPostHogShutdown(),
  })),
}));

const originalArgv = process.argv;
const originalExitCode = process.exitCode;
const originalFetch = global.fetch;
const webRoot = resolve(__dirname, '../../../..');
const tsxBin = join(webRoot, 'node_modules/.bin/tsx');

function runScript(script: string, envOverrides: Record<string, string>) {
  return spawnSync(tsxBin, ['--tsconfig', 'tsconfig.scripts.json', script], {
    cwd: webRoot,
    encoding: 'utf-8',
    env: { ...process.env, IS_SCRIPT: 'true', ...envOverrides },
  });
}

let exitSpy: jest.SpiedFunction<typeof process.exit>;
let logSpy: jest.SpiedFunction<typeof console.log>;
let errorSpy: jest.SpiedFunction<typeof console.error>;

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function errorResponse(status: number, text: string): Response {
  return {
    ok: false,
    status,
    statusText: 'Error',
    json: async () => ({}),
    text: async () => text,
  } as unknown as Response;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

beforeEach(() => {
  jest.resetModules();
  mockGetEnvVariable.mockReset();
  mockReadFileSync.mockReset();
  mockReaddirSync.mockReset().mockReturnValue([{ name: 'posthog', isDirectory: () => true }]);
  mockWriteFile.mockReset().mockResolvedValue(undefined);
  mockCloseAllDrizzleConnections.mockReset().mockResolvedValue(undefined);
  mockFetch.mockReset();
  mockPostHogCapture.mockReset();
  mockPostHogFlush.mockReset().mockResolvedValue(undefined);
  mockPostHogShutdown.mockReset().mockResolvedValue(undefined);
  mockPostHogOn.mockClear();
  mockPostHogErrorHandler = undefined;
  process.exitCode = undefined;
  process.argv = originalArgv;
  global.fetch = mockFetch as unknown as typeof fetch;

  exitSpy = jest.spyOn(process, 'exit').mockImplementation((code?: number | string | null) => {
    process.exitCode = typeof code === 'number' ? code : undefined;
    return undefined as never;
  });
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  exitSpy.mockRestore();
  logSpy.mockRestore();
  errorSpy.mockRestore();
  process.argv = originalArgv;
  process.exitCode = originalExitCode;
});

afterAll(() => {
  global.fetch = originalFetch;
});

describe('add-posthog-event exit code', () => {
  test('preserves exit code 1 when PostHog reports delivery errors', async () => {
    process.argv = ['node', 'add-posthog-event.ts', 'test-property', 'emails.csv', '--confirm'];
    mockReadFileSync.mockReturnValue('person@example.com\n');
    mockGetEnvVariable.mockReturnValue('test-key');
    mockPostHogShutdown.mockImplementation(async () => {
      mockPostHogErrorHandler?.(new Error('delivery failed'));
    });

    await import('@/scripts/posthog/add-posthog-event');
    await settle();

    expect(process.exitCode).toBe(1);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  test('exits with code 0 on a clean confirmed run', async () => {
    process.argv = ['node', 'add-posthog-event.ts', 'test-property', 'emails.csv', '--confirm'];
    mockReadFileSync.mockReturnValue('person@example.com\n');
    mockGetEnvVariable.mockReturnValue('test-key');

    await import('@/scripts/posthog/add-posthog-event');
    await settle();

    expect(process.exitCode).toBeUndefined();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  test('exits with code 0 on a dry run', async () => {
    process.argv = ['node', 'add-posthog-event.ts', 'test-property', 'emails.csv'];
    mockReadFileSync.mockReturnValue('person@example.com\n');

    await import('@/scripts/posthog/add-posthog-event');
    await settle();

    expect(process.exitCode).toBeUndefined();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  test('logs the fatal error and sets exit code 1 when run rejects', async () => {
    process.argv = ['node', 'add-posthog-event.ts', 'test-property', 'emails.csv', '--confirm'];
    mockReadFileSync.mockReturnValue('person@example.com\n');
    mockGetEnvVariable.mockReturnValue(undefined);

    await import('@/scripts/posthog/add-posthog-event');
    await settle();

    expect(errorSpy).toHaveBeenCalledWith('Fatal error:', expect.any(Error));
    expect(process.exitCode).toBe(1);
    expect(exitSpy).not.toHaveBeenCalled();
  });
});

describe('audit-microdollar-usage exit code', () => {
  test('sets exit code 1 when a patch fails and records the error', async () => {
    mockGetEnvVariable.mockReturnValue('test-key');
    const view = {
      id: 'view-1',
      name: 'Usage view',
      query: { kind: 'HogQLQuery', query: 'select * from microdollar_usage' },
      latest_history_id: 'history-1',
    };
    mockFetch.mockImplementation(async (input: unknown, init?: unknown) => {
      const url = String(input);
      if ((init as RequestInit | undefined)?.method === 'PATCH') {
        return errorResponse(500, 'patch failed');
      }
      if (url.includes('/warehouse_saved_queries/')) {
        return jsonResponse({ count: 1, next: null, previous: null, results: [view] });
      }
      if (url.includes('/insights/')) {
        return jsonResponse({ count: 0, next: null, previous: null, results: [] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { run } = await import('@/scripts/posthog/audit-microdollar-usage');
    const outcome = await run();

    expect(outcome).toEqual({ exitCode: 1 });
    expect(mockWriteFile).toHaveBeenCalledWith(
      'posthog-patch-errors.json',
      expect.stringContaining('Usage view')
    );
    expect(process.exitCode).toBeUndefined();
  });

  test('leaves the exit code unset when all patches succeed', async () => {
    mockGetEnvVariable.mockReturnValue('test-key');
    const view = {
      id: 'view-1',
      name: 'Usage view',
      query: { kind: 'HogQLQuery', query: 'select * from microdollar_usage' },
      latest_history_id: 'history-1',
    };
    mockFetch.mockImplementation(async (input: unknown, init?: unknown) => {
      const url = String(input);
      if ((init as RequestInit | undefined)?.method === 'PATCH') {
        return jsonResponse({ ok: true });
      }
      if (url.includes('/warehouse_saved_queries/')) {
        return jsonResponse({ count: 1, next: null, previous: null, results: [view] });
      }
      if (url.includes('/insights/')) {
        return jsonResponse({ count: 0, next: null, previous: null, results: [] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { run } = await import('@/scripts/posthog/audit-microdollar-usage');
    const outcome = await run();

    expect(outcome).toBeUndefined();
    expect(mockWriteFile).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  test('leaves the exit code unset when no references are flagged', async () => {
    mockGetEnvVariable.mockReturnValue('test-key');
    mockFetch.mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url.includes('/warehouse_saved_queries/') || url.includes('/insights/')) {
        return jsonResponse({ count: 0, next: null, previous: null, results: [] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { run } = await import('@/scripts/posthog/audit-microdollar-usage');
    const outcome = await run();

    expect(outcome).toBeUndefined();
    expect(mockWriteFile).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  test('script runner exits 1 when a patch fails', async () => {
    process.argv = ['node', 'index.ts', 'posthog', 'audit-microdollar-usage'];
    mockGetEnvVariable.mockReturnValue('test-key');
    const view = {
      id: 'view-1',
      name: 'Usage view',
      query: { kind: 'HogQLQuery', query: 'select * from microdollar_usage' },
      latest_history_id: 'history-1',
    };
    mockFetch.mockImplementation(async (input: unknown, init?: unknown) => {
      const url = String(input);
      if ((init as RequestInit | undefined)?.method === 'PATCH') {
        return errorResponse(500, 'patch failed');
      }
      if (url.includes('/warehouse_saved_queries/')) {
        return jsonResponse({ count: 1, next: null, previous: null, results: [view] });
      }
      if (url.includes('/insights/')) {
        return jsonResponse({ count: 0, next: null, previous: null, results: [] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    await import('@/scripts/index');
    for (let i = 0; i < 100 && mockCloseAllDrizzleConnections.mock.calls.length === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await settle();

    expect(mockWriteFile).toHaveBeenCalledWith(
      'posthog-patch-errors.json',
      expect.stringContaining('Usage view')
    );
    expect(mockCloseAllDrizzleConnections).toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  test('logs the fatal error and exits 1 when run rejects as the entry module', () => {
    const result = runScript('src/scripts/posthog/audit-microdollar-usage.ts', {
      POSTHOG_QUERY_WRITER_KEY: '',
    });

    expect(result.signal).toBeNull();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('POSTHOG_QUERY_WRITER_KEY environment variable is required');
  });
});

describe('fetch-event-definitions execution', () => {
  test('writes event definitions without logging undefined', async () => {
    mockGetEnvVariable.mockReturnValue('test-key');
    mockFetch.mockResolvedValue(
      jsonResponse({ count: 0, next: null, previous: null, results: [] })
    );

    const { run } = await import('@/scripts/posthog/fetch-event-definitions');
    await run();

    expect(mockWriteFile).toHaveBeenCalledWith(
      join(process.cwd(), 'posthog-event-definitions.json'),
      '[]',
      'utf-8'
    );
    expect(process.exitCode).toBeUndefined();
    expect(logSpy).not.toHaveBeenCalledWith(undefined);
  });

  test('logs the fatal error and exits 1 when run rejects as the entry module', () => {
    const result = runScript('src/scripts/posthog/fetch-event-definitions.ts', {
      POSTHOG_PERSONAL_API_KEY: '',
    });

    expect(result.signal).toBeNull();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('POSTHOG_PERSONAL_API_KEY environment variable is required');
  });
});
