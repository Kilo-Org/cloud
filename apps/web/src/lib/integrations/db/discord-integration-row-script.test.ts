import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

const closeAllDrizzleConnectionsMock = jest.fn<() => Promise<void>>();
const dbSelectMock = jest.fn<() => unknown>();

jest.mock('@/lib/load-env', () => ({}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: () => dbSelectMock() },
  closeAllDrizzleConnections: () => closeAllDrizzleConnectionsMock(),
}));

jest.mock('@kilocode/db/schema', () => ({
  platform_integrations: {
    id: 'platform_integrations.id',
    platform: 'platform_integrations.platform',
    owned_by_user_id: 'platform_integrations.owned_by_user_id',
    owned_by_organization_id: 'platform_integrations.owned_by_organization_id',
    platform_installation_id: 'platform_integrations.platform_installation_id',
    platform_account_id: 'platform_integrations.platform_account_id',
    integration_status: 'platform_integrations.integration_status',
  },
}));

jest.mock('drizzle-orm', () => ({
  and: jest.fn(),
  eq: jest.fn(),
  ne: jest.fn(),
}));

jest.mock('@/lib/integrations/core/constants', () => ({
  PLATFORM: { DISCORD: 'discord' },
}));

jest.mock('@/lib/integrations/discord-service', () => ({
  getDiscordGuildId: jest.fn(),
  recordsDiscordGuildCondition: jest.fn(),
}));

const INTEGRATION_ID = '00000000-0000-4000-8000-000000000001';
const originalArgv = process.argv;

async function waitFor(condition: () => boolean, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return condition();
}

describe('remove Discord integration row script', () => {
  let exitSpy: jest.SpiedFunction<typeof process.exit>;

  beforeEach(() => {
    jest.resetModules();
    closeAllDrizzleConnectionsMock.mockReset().mockResolvedValue(undefined);
    dbSelectMock.mockReset();
    process.argv = ['node', 'script', `--integration-id=${INTEGRATION_ID}`];
    process.exitCode = undefined;
    exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.argv = originalArgv;
    process.exitCode = undefined;
  });

  test('closes database connections and sets exitCode on fatal error without exiting early', async () => {
    dbSelectMock.mockImplementation(() => {
      throw new Error('database unavailable');
    });

    await import('@/scripts/d2026-11-22_remove-discord-integration-row');

    expect(await waitFor(() => closeAllDrizzleConnectionsMock.mock.calls.length > 0)).toBe(true);
    expect(await waitFor(() => process.exitCode === 1)).toBe(true);
    expect(closeAllDrizzleConnectionsMock).toHaveBeenCalledTimes(1);
    expect(exitSpy).not.toHaveBeenCalled();
  });
});
