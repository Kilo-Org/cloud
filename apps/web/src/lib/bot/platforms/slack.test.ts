import type { PlatformIntegration } from '@kilocode/db';
import type { Message } from 'chat';
import type { SlackAdapter } from '@chat-adapter/slack';
import { getSlackBotToken } from '@/lib/integrations/slack-service';
import { getSlackMessagePermalink } from '@/lib/slack-bot/slack-utils';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { WebClient } from '@slack/web-api';
import type * as SlackWebApi from '@slack/web-api';
import { createSlackBotPlatform } from './slack';

jest.mock('@/lib/integrations/slack-service', () => ({
  getSlackBotToken: jest.fn(),
}));

jest.mock('@/lib/slack-bot/slack-utils', () => ({
  getSlackMessagePermalink: jest.fn(async () => 'https://slack.example/permalink'),
}));

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

jest.mock(
  'chat',
  () => ({
    Actions: {},
    Card: {},
    CardText: {},
    LinkButton: {},
  }),
  { virtual: true }
);

jest.mock(
  '@chat-adapter/slack',
  () => ({
    SlackAdapter: class SlackAdapter {},
  }),
  { virtual: true }
);

jest.mock('@slack/web-api', () => ({
  ...jest.requireActual<typeof SlackWebApi>('@slack/web-api'),
  WebClient: jest.fn().mockImplementation((token: string) => ({ token })),
}));

function createMessage(overrides: { id?: string; channel?: string } = {}): Message {
  return {
    id: overrides.id ?? '1700000000.000100',
    raw: { channel: overrides.channel ?? 'C123' },
  } as unknown as Message;
}

function createPlatformIntegration(
  overrides: Partial<PlatformIntegration> = {}
): PlatformIntegration {
  return {
    id: 'bot-integration-1',
    platform: PLATFORM.SLACK,
    platform_account_id: 'T123',
    ...overrides,
  } as PlatformIntegration;
}

const installationValue = ['fixture', 'installation'].join('-');

function createPlatform(installation: { botToken?: string } | null) {
  const getInstallation = jest.fn(async () => installation);
  const platform = createSlackBotPlatform({
    getInstallation,
  } as unknown as SlackAdapter);
  return { platform, getInstallation };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('createSlackBotPlatform.getRequesterInfo', () => {
  it('reuses the adapter installation token without reading stored Slack credentials', async () => {
    const { platform, getInstallation } = createPlatform({ botToken: installationValue });

    const result = await platform.getRequesterInfo({
      message: createMessage(),
      platformIntegration: createPlatformIntegration(),
      displayName: 'Requester',
    });

    expect(getSlackBotToken).not.toHaveBeenCalled();
    expect(getInstallation).toHaveBeenCalledWith('T123');
    const logger = jest.mocked(WebClient).mock.calls[0]?.[1]?.logger;
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    logger?.error('response metadata', { secret: 'raw provider value' });
    expect(consoleError.mock.calls).toEqual([['Slack Web API: error']]);
    consoleError.mockRestore();
    expect(getSlackMessagePermalink).toHaveBeenCalledWith(
      expect.objectContaining({ token: installationValue }),
      'C123',
      '1700000000.000100'
    );
    expect(result).toEqual({
      displayName: 'Requester',
      messageLink: 'https://slack.example/permalink',
      platform: PLATFORM.SLACK,
    });
  });

  it('returns without credential lookup when the message has no channel', async () => {
    const { platform, getInstallation } = createPlatform({ botToken: installationValue });
    const message = createMessage();
    (message as unknown as { raw: Record<string, unknown> }).raw = {};

    const result = await platform.getRequesterInfo({
      message,
      platformIntegration: createPlatformIntegration(),
      displayName: 'Requester',
    });

    expect(getInstallation).not.toHaveBeenCalled();
    expect(getSlackBotToken).not.toHaveBeenCalled();
    expect(getSlackMessagePermalink).not.toHaveBeenCalled();
    expect(result).toEqual({ displayName: 'Requester', platform: PLATFORM.SLACK });
  });

  it('returns without credential lookup when the message has no id', async () => {
    const { platform, getInstallation } = createPlatform({ botToken: installationValue });

    const result = await platform.getRequesterInfo({
      message: createMessage({ id: '' }),
      platformIntegration: createPlatformIntegration(),
      displayName: 'Requester',
    });

    expect(getInstallation).not.toHaveBeenCalled();
    expect(getSlackBotToken).not.toHaveBeenCalled();
    expect(getSlackMessagePermalink).not.toHaveBeenCalled();
    expect(result).toEqual({ displayName: 'Requester', platform: PLATFORM.SLACK });
  });

  it('returns without throwing when the platform account id is missing', async () => {
    const { platform, getInstallation } = createPlatform({ botToken: installationValue });

    const result = await platform.getRequesterInfo({
      message: createMessage(),
      platformIntegration: createPlatformIntegration({ platform_account_id: null }),
      displayName: 'Requester',
    });

    expect(getInstallation).not.toHaveBeenCalled();
    expect(result).toEqual({ displayName: 'Requester', platform: PLATFORM.SLACK });
  });

  it.each([
    ['no installation', null],
    ['an installation without a bot token', {}],
  ])('returns without throwing for %s', async (_label, installation) => {
    const { platform } = createPlatform(installation);

    const result = await platform.getRequesterInfo({
      message: createMessage(),
      platformIntegration: createPlatformIntegration(),
      displayName: 'Requester',
    });

    expect(getSlackMessagePermalink).not.toHaveBeenCalled();
    expect(result).toEqual({ displayName: 'Requester', platform: PLATFORM.SLACK });
  });
});
