import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import type { SlackAdapter } from '@chat-adapter/slack';
import type { PlatformIntegration } from '@kilocode/db';
import { PLATFORM } from '@/lib/integrations/core/constants';

const FIXTURE_ACCESS = ['fixture', 'access'].join('-');

const mockGetSlackBotToken = jest.fn();
const mockCreateSlackAttachmentUrlFetcher = jest.fn();
const mockSlackAdapterGetInstallation = jest.fn(async () => {
  throw new Error('Redis installation reads must not be used');
});

jest.mock('@/lib/integrations/slack-service', () => ({
  getSlackBotToken: (...args: unknown[]) => mockGetSlackBotToken(...args),
}));
jest.mock('@/lib/bot/platforms/slack-attachment-fetcher', () => ({
  createSlackAttachmentUrlFetcher: (...args: unknown[]) =>
    mockCreateSlackAttachmentUrlFetcher(...args),
}));
jest.mock('@/lib/bot-identity', () => ({ createLinkAccountToken: jest.fn() }));
jest.mock('@/lib/bot/helpers', () => ({
  isSlackMissingScopeError: jest.fn(),
  postSlackReinstallInstruction: jest.fn(),
}));
jest.mock('@/lib/bot/platform-helpers', () => ({ getPlatformIntegrationByBotUserId: jest.fn() }));
jest.mock('@/lib/slack-bot/slack-utils', () => ({ getSlackMessagePermalink: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@slack/web-api', () => ({ WebClient: class WebClient {} }));
jest.mock('@chat-adapter/slack', () => ({ SlackAdapter: class SlackAdapter {} }), {
  virtual: true,
});
jest.mock(
  'chat',
  () => ({
    Actions: jest.fn(),
    Card: jest.fn(),
    CardText: jest.fn(),
    LinkButton: jest.fn(),
  }),
  { virtual: true }
);

import { createSlackBotPlatform } from './slack';

function buildIntegration(overrides: Partial<PlatformIntegration> = {}): PlatformIntegration {
  return {
    id: 'integration-1',
    owned_by_user_id: 'user-1',
    owned_by_organization_id: null,
    platform: PLATFORM.SLACK,
    platform_installation_id: 'T123',
    platform_account_id: 'T123',
    platform_account_login: 'Kilo Team',
    integration_status: 'active',
    suspended_at: null,
    auth_invalid_at: null,
    github_disconnected_at: null,
    metadata: {},
    ...overrides,
  } as unknown as PlatformIntegration;
}

function buildAdapter() {
  return {
    getInstallation: mockSlackAdapterGetInstallation,
    withBotToken: jest.fn(
      async (token: string, fn: () => Promise<unknown>, options: { installationId: string }) => {
        await fn();
        return { token, options };
      }
    ),
  } as unknown as SlackAdapter;
}

beforeEach(() => {
  mockGetSlackBotToken.mockReset();
  mockCreateSlackAttachmentUrlFetcher.mockReset();
  mockSlackAdapterGetInstallation.mockClear();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('createSlackBotPlatform', () => {
  test('reads the bot token from Postgres with installation cache scoping', async () => {
    const adapter = buildAdapter();
    const platform = createSlackBotPlatform(adapter);
    const integration = buildIntegration();
    mockGetSlackBotToken.mockResolvedValue(FIXTURE_ACCESS);

    const result = await platform.withAuthContext({
      platformIntegration: integration,
      fn: async () => 'ok',
    });

    expect(result).toEqual({
      token: FIXTURE_ACCESS,
      options: { installationId: 'T123' },
    });
    expect(mockGetSlackBotToken).toHaveBeenCalledWith(integration);
    expect(mockSlackAdapterGetInstallation).not.toHaveBeenCalled();
  });

  test('refuses an unhealthy integration before reading the bot token', async () => {
    const adapter = buildAdapter();
    const platform = createSlackBotPlatform(adapter);
    const integration = buildIntegration({ integration_status: 'suspended' });

    await expect(
      platform.withAuthContext({ platformIntegration: integration, fn: async () => 'ok' })
    ).rejects.toThrow('Slack integration is not active');
    expect(mockGetSlackBotToken).not.toHaveBeenCalled();
    expect(adapter.withBotToken).not.toHaveBeenCalled();
  });

  test('refuses when no bot token exists in the credential store', async () => {
    const adapter = buildAdapter();
    const platform = createSlackBotPlatform(adapter);
    const integration = buildIntegration();
    mockGetSlackBotToken.mockResolvedValue(null);

    await expect(
      platform.withAuthContext({ platformIntegration: integration, fn: async () => 'ok' })
    ).rejects.toThrow('No Slack access token');
    expect(adapter.withBotToken).not.toHaveBeenCalled();
  });

  test('builds the attachment fetcher from the Postgres bot token', async () => {
    const platform = createSlackBotPlatform(buildAdapter());
    const integration = buildIntegration();
    const fetcher = jest.fn();
    mockGetSlackBotToken.mockResolvedValue(FIXTURE_ACCESS);
    mockCreateSlackAttachmentUrlFetcher.mockReturnValue(fetcher);

    await expect(
      platform.createAttachmentUrlFetcher!({ platformIntegration: integration })
    ).resolves.toBe(fetcher);
    expect(mockCreateSlackAttachmentUrlFetcher).toHaveBeenCalledWith(FIXTURE_ACCESS);
  });

  test('does not build an attachment fetcher for an unhealthy integration', async () => {
    const platform = createSlackBotPlatform(buildAdapter());
    const integration = buildIntegration({ auth_invalid_at: '2026-01-01T00:00:00.000Z' });

    await expect(
      platform.createAttachmentUrlFetcher!({ platformIntegration: integration })
    ).resolves.toBeUndefined();
    expect(mockGetSlackBotToken).not.toHaveBeenCalled();
    expect(mockCreateSlackAttachmentUrlFetcher).not.toHaveBeenCalled();
  });
});
