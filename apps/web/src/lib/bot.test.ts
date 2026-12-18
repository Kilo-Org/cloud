import crypto from 'node:crypto';
import type { Adapter, SerializedThread, StateAdapter } from 'chat';

let slackMentionHandler: ((thread: unknown, message: unknown) => Promise<void> | void) | undefined;

function getMockState() {
  return { kind: 'state' };
}

function getMockSlackAdapter() {
  return {
    name: 'slack',
    botUserId: 'U_BOT',
    deleteInstallation: jest.fn(),
    deleteMessage: jest.fn(),
    handleWebhook: jest.fn(async (request: Request) => new Response(await request.text())),
    postMessage: jest.fn(),
    publishHomeView: jest.fn(),
    setSuggestedPrompts: jest.fn(),
  };
}

function getMockGithubAdapter() {
  return {
    name: 'github',
    getInstallationId: jest.fn(),
  };
}

const mockSlackBotPlatform = {
  platform: 'slack',
  documentationUrl: 'https://kilo.ai/docs/code-with-ai/platforms/slack',
  usesGenericLinkAccountRoute: true,
  getIdentity: jest.fn(),
  isEnabledForBot: jest.fn(() => true),
  canHandleMessage: jest.fn(() => true),
  promptLinkAccount: jest.fn(async () => undefined),
  withAuthContext: jest.fn(async ({ fn }: { fn: () => Promise<unknown> }) => await fn()),
  getConversationContext: jest.fn(async () => ''),
  getRequesterInfo: jest.fn(),
};

const mockRegisterSingleton = jest.fn();

jest.mock(
  'chat',
  () => ({
    Chat: jest
      .fn()
      .mockImplementation(
        ({ adapters, state }: { adapters: Record<string, Adapter>; state: StateAdapter }) => ({
          webhooks: {},
          getState: () => state,
          getAdapter: (name: string) => adapters[name],
          initialize: jest.fn(),
          onAction: jest.fn(),
          onAppHomeOpened: jest.fn(),
          onAssistantThreadStarted: jest.fn(),
          onMemberJoinedChannel: jest.fn(),
          onNewMention: jest.fn(handler => {
            if ('slack' in adapters) slackMentionHandler = handler;
          }),
          registerSingleton: mockRegisterSingleton,
        })
      ),
    ThreadImpl: jest.fn().mockImplementation(config => config),
  }),
  { virtual: true }
);

jest.mock(
  '@chat-adapter/slack',
  () => ({
    createSlackAdapter: jest.fn(() => getMockSlackAdapter()),
    SlackAdapter: class SlackAdapter {},
  }),
  { virtual: true }
);

jest.mock(
  '@chat-adapter/github',
  () => ({
    createGitHubAdapter: jest.fn(() => getMockGithubAdapter()),
  }),
  { virtual: true }
);

function getMockLinearAdapter() {
  return {
    name: 'linear',
    botUserId: 'bot-linear',
    deleteInstallation: jest.fn(),
    getInstallation: jest.fn(),
    getUser: jest.fn(),
    handleOAuthCallback: jest.fn(),
    handleWebhook: jest.fn(),
    withInstallation: jest.fn(),
  };
}

jest.mock(
  '@chat-adapter/linear',
  () => ({
    createLinearAdapter: jest.fn(() => getMockLinearAdapter()),
    LinearAdapter: class LinearAdapter {},
  }),
  { virtual: true }
);

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  SLACK_CLIENT_ID: 'slack-client-id',
  LINEAR_CLIENT_ID: 'linear-client-id',
}));

jest.mock('@/lib/bot-identity', () => ({
  resolveKiloUserId: jest.fn(),
  unlinkKiloUser: jest.fn(async () => undefined),
}));

jest.mock('@/lib/bot/platform-helpers', () => ({
  canKiloUserAccessPlatformIntegration: jest.fn(),
  getPlatformIntegration: jest.fn(),
  getPlatformIntegrationByBotUserId: jest.fn(),
}));

jest.mock('@/lib/bot/platforms/github', () => ({
  createGitHubBotPlatform: jest.fn(() => ({ platform: 'github' })),
}));

jest.mock('@/lib/bot/platforms/linear', () => ({
  createLinearBotPlatform: jest.fn(() => ({ platform: 'linear' })),
}));

jest.mock('@/lib/bot/platforms/slack', () => ({
  createSlackBotPlatform: jest.fn(() => mockSlackBotPlatform),
}));

jest.mock('@/lib/integrations/linear-service', () => ({
  deleteInstallationByOrganizationId: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: jest.fn(),
}));

jest.mock('@/lib/bot/run', () => ({
  processLinkedMessage: jest.fn(async () => undefined),
}));

jest.mock('@/lib/bot/state', () => ({
  getBotState: () => mockState,
}));

jest.mock('@/lib/bot-grants', () => ({ retireBotActorLink: jest.fn(async () => undefined) }));

jest.mock('@/lib/bot/helpers', () => ({
  isSlackMissingScopeError: jest.fn(() => false),
  postSlackReinstallInstruction: jest.fn(),
}));

jest.mock('@/lib/integrations/slack-service', () => ({
  deleteInstallationByTeamId: jest.fn(),
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

import { resolveKiloUserId, unlinkKiloUser } from '@/lib/bot-identity';
import { createGitHubAdapter } from '@chat-adapter/github';
import { createLinearAdapter } from '@chat-adapter/linear';
import { createSlackAdapter } from '@chat-adapter/slack';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  canKiloUserAccessPlatformIntegration,
  getPlatformIntegration,
} from '@/lib/bot/platform-helpers';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { processLinkedMessage } from '@/lib/bot/run';
import { getBotPlatform } from '@/lib/bot/platforms';
import { handleWebhook } from '@/lib/bot/webhook-handler';
import { getBot, restoreBotThread } from './bot';

const mockedResolveKiloUserId = jest.mocked(resolveKiloUserId);
const mockedUnlinkKiloUser = jest.mocked(unlinkKiloUser);
const mockedCanKiloUserAccessPlatformIntegration = jest.mocked(
  canKiloUserAccessPlatformIntegration
);
const mockedGetPlatformIntegration = jest.mocked(getPlatformIntegration);
const mockedFindUserById = jest.mocked(findUserById);
const mockedProcessLinkedMessage = jest.mocked(processLinkedMessage);
const mockState = getMockState();

const slackSigningSecret = 'fixture-slack-signing-secret';
/** `platform_integrations.id` is a UUID, so the fixture must be one to reach the grants table. */
const slackIntegrationId = '6d1f8c2a-4b7e-4f0a-9c35-8a2e5b7d1c40';

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    GITHUB_APP_ID: 'fixture-github-app-id',
    GITHUB_APP_PRIVATE_KEY: 'fixture-github-private-key',
    GITHUB_APP_WEBHOOK_SECRET: 'fixture-github-webhook-secret',
    LINEAR_CLIENT_SECRET: 'fixture-linear-client-secret',
    LINEAR_WEBHOOK_SECRET: 'fixture-linear-webhook-secret',
    SLACK_CLIENT_SECRET: 'fixture-slack-client-secret',
    SLACK_SIGNING_SECRET: slackSigningSecret,
    SLACK_ENCRYPTION_KEY: 'fixture-slack-encryption-key',
  });
});

afterEach(() => jest.restoreAllMocks());

function makeThread() {
  return { id: 'thread-1', adapter: { name: 'slack' } };
}

function makeMessage() {
  return { author: { userId: 'U123' }, raw: { team_id: 'T123' } };
}

function getMentionHandler() {
  if (!slackMentionHandler) throw new Error('mention handler not registered');
  return slackMentionHandler;
}

describe('platform isolation', () => {
  it('keeps delivering signed Slack webhooks after Linear credentials become unavailable', async () => {
    const body = JSON.stringify({ type: 'url_verification', challenge: 'fixture-challenge' });
    function signedSlackRequest() {
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const signature = crypto
        .createHmac('sha256', slackSigningSecret)
        .update(`v0:${timestamp}:${body}`)
        .digest('hex');
      return new Request('https://example.test/api/chat/webhooks/slack', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-slack-request-timestamp': timestamp,
          'x-slack-signature': `v0=${signature}`,
        },
        body,
      });
    }

    const warm = await handleWebhook('slack', signedSlackRequest());
    expect(warm.status).toBe(200);
    await expect(warm.text()).resolves.toBe(body);
    const slack = await getBot('slack');
    const linear = await getBot('linear');
    expect(slack.getState()).toBe(linear.getState());
    jest.clearAllMocks();

    const originalReader = globalThis.__kilocodeServerSecretRead;
    const read = jest.fn(async (name: string, env: string) => {
      if (name === 'LINEAR_CLIENT_SECRET') throw new Error('fixture upstream failure');
      return env;
    });
    installServerSecretRead(
      Object.assign(read, { fromSts: (name: string) => name === 'LINEAR_CLIENT_SECRET' })
    );
    try {
      await expect(getBot('linear')).rejects.toThrow('Linear adapter credentials unavailable');
      read.mockClear();
      const delivery = await handleWebhook('slack', signedSlackRequest());
      expect(delivery.status).toBe(200);
      await expect(delivery.text()).resolves.toBe(body);
      expect(read.mock.calls.map(([name]) => name)).toEqual([
        'SLACK_CLIENT_SECRET',
        'SLACK_SIGNING_SECRET',
        'SLACK_ENCRYPTION_KEY',
        'SLACK_SIGNING_SECRET',
      ]);
      await expect(getBot('slack')).resolves.toBe(slack);
      expect(createSlackAdapter).not.toHaveBeenCalled();
      expect(createLinearAdapter).not.toHaveBeenCalled();
    } finally {
      globalThis.__kilocodeServerSecretRead = originalReader;
    }
  });

  it.each([
    ['linear', 'LINEAR_CLIENT_SECRET'],
    ['slack', 'SLACK_CLIENT_SECRET'],
    ['github', 'GITHUB_APP_PRIVATE_KEY'],
  ])(
    'returns retryable 503 when %s adapter credentials are unavailable',
    async (platform, secretName) => {
      const originalReader = globalThis.__kilocodeServerSecretRead;
      installServerSecretRead(
        Object.assign(
          async (name: string, envValue: string) => {
            if (name === secretName) {
              throw Object.assign(new Error('fixture secret unavailable'), {
                name: 'SecretUnavailableError',
              });
            }
            return envValue;
          },
          { fromSts: (name: string) => name === secretName }
        )
      );

      try {
        const response = await handleWebhook(
          platform,
          new Request(`https://example.test/api/chat/webhooks/${platform}`, {
            method: 'POST',
            body: '{}',
          })
        );
        expect(response.status).toBe(503);
        expect(response.headers.get('Cache-Control')).toBe('no-store');
        expect(response.headers.get('Retry-After')).toBe('30');
        await expect(response.json()).resolves.toEqual({ error: 'TEMPORARILY_UNAVAILABLE' });
      } finally {
        globalThis.__kilocodeServerSecretRead = originalReader;
      }
    }
  );

  it('rethrows webhook errors that are not secret unavailability', async () => {
    const originalReader = globalThis.__kilocodeServerSecretRead;
    installServerSecretRead(
      Object.assign(
        async (name: string, envValue: string) => {
          if (name === 'LINEAR_CLIENT_SECRET') throw new Error('fixture upstream failure');
          return envValue;
        },
        { fromSts: (name: string) => name === 'LINEAR_CLIENT_SECRET' }
      )
    );

    try {
      await expect(
        handleWebhook(
          'linear',
          new Request('https://example.test/api/chat/webhooks/linear', {
            method: 'POST',
            body: '{}',
          })
        )
      ).rejects.toThrow('Linear adapter credentials unavailable');
    } finally {
      globalThis.__kilocodeServerSecretRead = originalReader;
    }
  });

  it('restores a thread with the selected bot adapter and shared state without registering a singleton', async () => {
    jest.clearAllMocks();
    process.env.SLACK_SIGNING_SECRET = 'fixture-parallel-slack-signing-secret';
    process.env.LINEAR_WEBHOOK_SECRET = 'fixture-parallel-linear-webhook-secret';
    const [slack, linear] = await Promise.all([getBot('slack'), getBot('linear')]);
    const serialized = {
      _type: 'chat:Thread',
      adapterName: 'slack',
      channelId: 'C123',
      id: 'slack:C123:thread-1',
      isDM: false,
    } satisfies SerializedThread;
    const restored = restoreBotThread(slack, serialized);
    expect(restored).toMatchObject({
      adapter: slack.getAdapter('slack'),
      stateAdapter: linear.getState(),
    });
    await expect(getBotPlatform(restored.adapter)).resolves.toBe(mockSlackBotPlatform);
    expect(() => restoreBotThread(linear, serialized)).toThrow(
      'Thread adapter does not match the selected bot'
    );
    expect(mockRegisterSingleton).not.toHaveBeenCalled();
  });

  it('does not read the GitHub OAuth client secret when building the standard bot adapter', async () => {
    const originalReader = globalThis.__kilocodeServerSecretRead;
    const read = jest.fn(async (name: string, env: string) => {
      if (name === 'GITHUB_APP_CLIENT_SECRET') throw new Error('fixture denied');
      return env;
    });
    installServerSecretRead(
      Object.assign(read, { fromSts: (name: string) => name === 'GITHUB_APP_CLIENT_SECRET' })
    );
    try {
      const github = await getBot('github');
      expect(github.getAdapter('github').name).toBe('github');
      expect(createGitHubAdapter).toHaveBeenCalledWith(
        expect.objectContaining({
          appId: 'fixture-github-app-id',
          privateKey: 'fixture-github-private-key',
          webhookSecret: 'fixture-github-webhook-secret',
        })
      );
      expect(read.mock.calls.map(([name]) => name)).not.toContain('GITHUB_APP_CLIENT_SECRET');
    } finally {
      globalThis.__kilocodeServerSecretRead = originalReader;
    }
  });
});

describe('bot credential rotation', () => {
  it('rebuilds the rotated adapter without creating a new chat state', async () => {
    const envBot = await getBot('slack');
    jest.clearAllMocks();
    const signingSecret = '  fixture-selected-signing-key\r\n';
    const originalReader = globalThis.__kilocodeServerSecretRead;
    installServerSecretRead(
      Object.assign(
        async (name: string, env: string) =>
          name === 'SLACK_SIGNING_SECRET' ? signingSecret : env,
        { fromSts: (name: string) => name === 'SLACK_SIGNING_SECRET' }
      )
    );

    try {
      const selectedBot = await getBot('slack');
      expect(selectedBot).not.toBe(envBot);
      await expect(getBot('slack')).resolves.toBe(selectedBot);
      expect(createSlackAdapter).toHaveBeenCalledTimes(1);
      expect(createSlackAdapter).toHaveBeenCalledWith(expect.objectContaining({ signingSecret }));
      expect(selectedBot.getState()).toBe(envBot.getState());
    } finally {
      globalThis.__kilocodeServerSecretRead = originalReader;
    }
  });

  it('does not use the env adapter when the selected Slack encryption key is empty', async () => {
    await getBot('slack');
    jest.mocked(createSlackAdapter).mockClear();
    const originalReader = globalThis.__kilocodeServerSecretRead;
    installServerSecretRead(
      Object.assign(
        async (name: string, env: string) => (name === 'SLACK_ENCRYPTION_KEY' ? '' : env),
        { fromSts: (name: string) => name === 'SLACK_ENCRYPTION_KEY' }
      )
    );

    try {
      await expect(getBot('slack')).rejects.toThrow('Slack adapter credentials unavailable');
      expect(createSlackAdapter).not.toHaveBeenCalled();
    } finally {
      globalThis.__kilocodeServerSecretRead = originalReader;
    }
  });
});

describe('bot mention authorization', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    mockSlackBotPlatform.getIdentity.mockReset();
    mockSlackBotPlatform.isEnabledForBot.mockReturnValue(true);
    mockSlackBotPlatform.canHandleMessage.mockReturnValue(true);
    mockSlackBotPlatform.promptLinkAccount.mockResolvedValue(undefined as never);
    await getBot('slack');
  });

  it('unlinks and prompts again when the linked user no longer has integration access', async () => {
    const identity = { platform: 'slack', teamId: 'T123', userId: 'U123' };
    const integration = { id: slackIntegrationId, owned_by_organization_id: 'org-1' };
    const user = { id: 'kilo-user-1' };
    mockSlackBotPlatform.getIdentity.mockResolvedValue(identity as never);
    mockedGetPlatformIntegration.mockResolvedValue(integration as never);
    mockedResolveKiloUserId.mockResolvedValue('kilo-user-1');
    mockedFindUserById.mockResolvedValue(user as never);
    mockedCanKiloUserAccessPlatformIntegration.mockResolvedValue(false);

    await getMentionHandler()(makeThread(), makeMessage());

    expect(mockedUnlinkKiloUser).toHaveBeenCalledWith(mockState, identity);
    expect(mockSlackBotPlatform.promptLinkAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        thread: expect.objectContaining({ id: 'thread-1' }),
        message: expect.objectContaining({ author: { userId: 'U123' } }),
        identity,
        platformIntegration: integration,
        state: mockState,
      })
    );
    expect(mockedProcessLinkedMessage).not.toHaveBeenCalled();
  });

  it('processes the linked message when the user still has integration access', async () => {
    const thread = makeThread();
    const message = makeMessage();
    const identity = { platform: 'slack', teamId: 'T123', userId: 'U123' };
    const integration = { id: slackIntegrationId, owned_by_organization_id: 'org-1' };
    const user = { id: 'kilo-user-1' };
    mockSlackBotPlatform.getIdentity.mockResolvedValue(identity as never);
    mockedGetPlatformIntegration.mockResolvedValue(integration as never);
    mockedResolveKiloUserId.mockResolvedValue('kilo-user-1');
    mockedFindUserById.mockResolvedValue(user as never);
    mockedCanKiloUserAccessPlatformIntegration.mockResolvedValue(true);

    await getMentionHandler()(thread, message);

    expect(mockedUnlinkKiloUser).not.toHaveBeenCalled();
    expect(mockSlackBotPlatform.promptLinkAccount).not.toHaveBeenCalled();
    expect(mockedProcessLinkedMessage).toHaveBeenCalledWith({
      thread,
      message,
      platformIntegration: integration,
      user,
    });
  });
});
