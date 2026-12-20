import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';

const FIXTURE_ACCESS = ['fixture', 'access'].join('-');

const mockGetSlackInstallationByTeamId = jest.fn();
const mockRedisGetInstallation = jest.fn(async () => null);
const mockRedisSetInstallation = jest.fn(async () => undefined);
const mockCreateSlackAdapter = jest.fn((config: unknown) => ({
  config,
  getInstallation: mockRedisGetInstallation,
  setInstallation: mockRedisSetInstallation,
  deleteInstallation: jest.fn(async () => undefined),
}));

jest.mock(
  '@chat-adapter/slack',
  () => ({
    createSlackAdapter: (config: unknown) => mockCreateSlackAdapter(config),
  }),
  { virtual: true }
);

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  SLACK_CLIENT_ID: 'fixture',
}));

jest.mock('@/lib/bot/platforms/shared', () => ({
  createProviderLogger: jest.fn(() => ({})),
}));

jest.mock('@/lib/integrations/platforms/slack/api-logger', () => ({
  createSlackApiLogger: jest.fn(() => ({})),
}));

jest.mock('@/lib/integrations/slack-service', () => ({
  getSlackInstallationByTeamId: (teamId: string) => mockGetSlackInstallationByTeamId(teamId),
}));

import { getSlackAdapter } from './slack-adapter';

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    SLACK_CLIENT_SECRET: FIXTURE_ACCESS,
    SLACK_SIGNING_SECRET: FIXTURE_ACCESS,
    SLACK_ENCRYPTION_KEY: FIXTURE_ACCESS,
  });
  mockGetSlackInstallationByTeamId.mockReset();
  mockRedisGetInstallation.mockClear();
  mockRedisSetInstallation.mockClear();
  mockCreateSlackAdapter.mockClear();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('getSlackAdapter', () => {
  test('resolves installations from Postgres and refuses Redis installation writes', async () => {
    const installation = {
      botToken: FIXTURE_ACCESS,
      botUserId: 'U_BOT',
      teamName: 'Kilo Team',
      enterpriseId: 'E_GRID',
      isEnterpriseInstall: true,
    };
    mockGetSlackInstallationByTeamId.mockResolvedValue(installation);

    const adapter = await getSlackAdapter();

    await expect(adapter.getInstallation('T123')).resolves.toEqual(installation);
    expect(mockGetSlackInstallationByTeamId).toHaveBeenCalledWith('T123');
    expect(mockRedisGetInstallation).not.toHaveBeenCalled();

    await expect(adapter.setInstallation('T123', installation)).rejects.toThrow(
      'Redis installation writes are disabled'
    );
    expect(mockRedisSetInstallation).not.toHaveBeenCalled();
  });
});
