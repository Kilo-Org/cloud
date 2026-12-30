import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { PlatformIntegration } from '@kilocode/db';
import type { Message } from 'chat';
import type { SlackAdapter } from '@chat-adapter/slack';
import { getSlackBotToken } from '@/lib/integrations/slack-service';
import { createSlackAttachmentUrlFetcher } from '@/lib/bot/platforms/slack-attachment-fetcher';
import { getSlackMessagePermalink } from '@/lib/slack-bot/slack-utils';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { WebClient } from '@slack/web-api';
import type * as SlackWebApi from '@slack/web-api';
import { createSlackBotPlatform } from './slack';

jest.mock('@/lib/integrations/slack-service', () => ({
  getSlackBotToken: jest.fn(),
}));

jest.mock('@/lib/bot/platforms/slack-attachment-fetcher', () => ({
  createSlackAttachmentUrlFetcher: jest.fn((token: string) => `fetcher:${token}`),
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

function createPlatform() {
  const getInstallation = jest.fn();
  const withBotToken = jest.fn(
    async (token: string, fn: (client: unknown) => Promise<unknown>, options: unknown) =>
      await fn({ token, options })
  );
  const platform = createSlackBotPlatform({
    getInstallation,
    withBotToken,
  } as unknown as SlackAdapter);
  return { platform, getInstallation, withBotToken };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('createSlackBotPlatform.getRequesterInfo', () => {
  it('resolves the requester permalink token from the credential store', async () => {
    const { platform, getInstallation } = createPlatform();
    const integration = createPlatformIntegration();
    jest.mocked(getSlackBotToken).mockResolvedValue(installationValue);

    const result = await platform.getRequesterInfo({
      message: createMessage(),
      platformIntegration: integration,
      displayName: 'Requester',
    });

    expect(getSlackBotToken).toHaveBeenCalledWith(integration);
    expect(getInstallation).not.toHaveBeenCalled();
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
    const { platform } = createPlatform();
    const message = createMessage();
    (message as unknown as { raw: Record<string, unknown> }).raw = {};

    const result = await platform.getRequesterInfo({
      message,
      platformIntegration: createPlatformIntegration(),
      displayName: 'Requester',
    });

    expect(getSlackBotToken).not.toHaveBeenCalled();
    expect(getSlackMessagePermalink).not.toHaveBeenCalled();
    expect(result).toEqual({ displayName: 'Requester', platform: PLATFORM.SLACK });
  });

  it('returns without credential lookup when the message has no id', async () => {
    const { platform } = createPlatform();

    const result = await platform.getRequesterInfo({
      message: createMessage({ id: '' }),
      platformIntegration: createPlatformIntegration(),
      displayName: 'Requester',
    });

    expect(getSlackBotToken).not.toHaveBeenCalled();
    expect(getSlackMessagePermalink).not.toHaveBeenCalled();
    expect(result).toEqual({ displayName: 'Requester', platform: PLATFORM.SLACK });
  });

  it('returns without throwing when the platform account id is missing', async () => {
    const { platform } = createPlatform();

    const result = await platform.getRequesterInfo({
      message: createMessage(),
      platformIntegration: createPlatformIntegration({ platform_account_id: null }),
      displayName: 'Requester',
    });

    expect(getSlackBotToken).not.toHaveBeenCalled();
    expect(result).toEqual({ displayName: 'Requester', platform: PLATFORM.SLACK });
  });

  it('returns without throwing when no bot token is stored', async () => {
    const { platform } = createPlatform();
    jest.mocked(getSlackBotToken).mockResolvedValue(null);

    const result = await platform.getRequesterInfo({
      message: createMessage(),
      platformIntegration: createPlatformIntegration(),
      displayName: 'Requester',
    });

    expect(getSlackMessagePermalink).not.toHaveBeenCalled();
    expect(result).toEqual({ displayName: 'Requester', platform: PLATFORM.SLACK });
  });
});

describe('createSlackBotPlatform.withAuthContext', () => {
  it('authorizes with the stored token and preserves installation cache scoping', async () => {
    const { platform, getInstallation, withBotToken } = createPlatform();
    const integration = createPlatformIntegration();
    jest.mocked(getSlackBotToken).mockResolvedValue(installationValue);
    const fn = jest.fn(async () => 'handled');

    const result = await platform.withAuthContext({
      platformIntegration: integration,
      fn,
    } as never);

    expect(result).toBe('handled');
    expect(getSlackBotToken).toHaveBeenCalledWith(integration);
    expect(getInstallation).not.toHaveBeenCalled();
    expect(withBotToken).toHaveBeenCalledWith(installationValue, fn, {
      installationId: 'T123',
    });
  });

  it('throws when no bot token is stored without reading the adapter installation', async () => {
    const { platform, getInstallation, withBotToken } = createPlatform();
    jest.mocked(getSlackBotToken).mockResolvedValue(null);
    const fn = jest.fn(async () => 'handled');

    await expect(
      platform.withAuthContext({
        platformIntegration: createPlatformIntegration(),
        fn,
      } as never)
    ).rejects.toThrow('No Slack installation for platform integration bot-integration-1');

    expect(getInstallation).not.toHaveBeenCalled();
    expect(withBotToken).not.toHaveBeenCalled();
  });
});

describe('createSlackBotPlatform.createAttachmentUrlFetcher', () => {
  it('builds the attachment fetcher from the stored token', async () => {
    const { platform, getInstallation } = createPlatform();
    const integration = createPlatformIntegration();
    jest.mocked(getSlackBotToken).mockResolvedValue(installationValue);

    const createAttachment = platform.createAttachmentUrlFetcher;
    if (!createAttachment) {
      throw new Error('Expected createAttachmentUrlFetcher to be defined');
    }
    const fetcher = await createAttachment({
      platformIntegration: integration,
    } as never);

    expect(getSlackBotToken).toHaveBeenCalledWith(integration);
    expect(getInstallation).not.toHaveBeenCalled();
    expect(createSlackAttachmentUrlFetcher).toHaveBeenCalledWith(installationValue);
    expect(fetcher).toBe(`fetcher:${installationValue}`);
  });

  it('returns undefined when no bot token is stored', async () => {
    const { platform, getInstallation } = createPlatform();
    jest.mocked(getSlackBotToken).mockResolvedValue(null);

    const createAttachment = platform.createAttachmentUrlFetcher;
    if (!createAttachment) {
      throw new Error('Expected createAttachmentUrlFetcher to be defined');
    }
    const fetcher = await createAttachment({
      platformIntegration: createPlatformIntegration(),
    } as never);

    expect(getInstallation).not.toHaveBeenCalled();
    expect(createSlackAttachmentUrlFetcher).not.toHaveBeenCalled();
    expect(fetcher).toBeUndefined();
  });
});

describe('Slack SDK dependency alignment', () => {
  const repoRoot = path.resolve(__dirname, '../../../../../..');
  const readJson = (relativePath: string) =>
    JSON.parse(readFileSync(path.join(repoRoot, relativePath), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
  const readText = (relativePath: string) =>
    readFileSync(path.join(repoRoot, relativePath), 'utf8');

  const getLockfileVersions = (lockfile: string, packageName: string) => {
    const escaped = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`^  '${escaped}@([^']+)':`, 'gm');
    return new Set([...lockfile.matchAll(pattern)].map(match => match[1]));
  };

  it('aligns @slack/types and @slack/web-api across workspaces, overrides, and the lockfile', () => {
    const web = readJson('apps/web/package.json');
    const webShared = readJson('packages/web-shared/package.json');
    const workspace = readText('pnpm-workspace.yaml');
    const lockfile = readText('pnpm-lock.yaml');

    const webTypes = web.dependencies?.['@slack/types'];
    const webApi = web.dependencies?.['@slack/web-api'];
    const sharedTypes = webShared.dependencies?.['@slack/types'];
    const overrideMatch = workspace.match(/^\s+'@slack\/web-api':\s*(\S+)$/m);

    expect(webTypes).toBeTruthy();
    expect(webApi).toBeTruthy();
    expect(sharedTypes).toBe(webTypes);
    expect(overrideMatch?.[1]).toBe(webApi);

    const lockfileTypes = getLockfileVersions(lockfile, '@slack/types');
    const lockfileWebApi = getLockfileVersions(lockfile, '@slack/web-api');

    expect([...lockfileTypes]).toEqual([webTypes]);
    expect([...lockfileWebApi]).toEqual([webApi]);
  });
});
