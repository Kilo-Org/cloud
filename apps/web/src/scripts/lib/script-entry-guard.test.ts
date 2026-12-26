import { beforeEach, describe, expect, jest, test } from '@jest/globals';

const dbExecuteMock = jest.fn<(...args: unknown[]) => Promise<never>>();
const closeAllDrizzleConnectionsMock = jest.fn<(...args: unknown[]) => Promise<void>>();
const shutdownPosthogMock = jest.fn<(...args: unknown[]) => Promise<void>>();
const fetchMock = jest.fn<(...args: unknown[]) => Promise<never>>();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { execute: (...args: unknown[]) => dbExecuteMock(...args) },
  closeAllDrizzleConnections: (...args: unknown[]) => closeAllDrizzleConnectionsMock(...args),
}));

jest.mock('@kilocode/web-shared/lib/posthog', () => ({
  shutdownPosthog: (...args: unknown[]) => shutdownPosthogMock(...args),
}));

jest.mock('@/lib/web-config.server', () => ({
  POSTHOG_API_BASE: 'https://posthog.example.test',
  POSTHOG_PROJECT_ID: '1',
}));

jest.mock('@kilocode/web-shared/lib/dotenvx', () => ({
  getEnvVariable: () => 'test-key',
}));

const pending = () => new Promise<never>(() => {});

describe('script module entry guard', () => {
  beforeEach(() => {
    dbExecuteMock.mockReset().mockImplementation(pending);
    closeAllDrizzleConnectionsMock.mockReset();
    shutdownPosthogMock.mockReset();
    fetchMock.mockReset().mockImplementation(pending);
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  test('importing analyze-usage-metadata does not run it', async () => {
    await import('@/scripts/usage/analyze-usage-metadata');
    await Promise.resolve();

    expect(dbExecuteMock).not.toHaveBeenCalled();
    expect(closeAllDrizzleConnectionsMock).not.toHaveBeenCalled();
    expect(shutdownPosthogMock).not.toHaveBeenCalled();
  });

  test('importing audit-microdollar-usage does not run it', async () => {
    await import('@/scripts/posthog/audit-microdollar-usage');
    await Promise.resolve();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('importing fetch-event-definitions does not run it', async () => {
    await import('@/scripts/posthog/fetch-event-definitions');
    await Promise.resolve();

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
