import crypto from 'node:crypto';
import type { Adapter, SerializedThread, StateAdapter } from 'chat';

let slackMentionHandler: ((thread: unknown, message: unknown) => Promise<void> | void) | undefined;
let linearMentionHandler: ((thread: unknown, message: unknown) => Promise<void> | void) | undefined;

function getMockState() {
  return { kind: 'state' };
}

const mockAssertLinearBotLinkAuthorized = jest.fn<Promise<void>, unknown[]>(async () => undefined);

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

type MockGithubAdapter = {
  name: string;
  getInstallationId: jest.Mock;
  handleWebhook: jest.Mock;
};

function getMockGithubAdapter(): MockGithubAdapter {
  return {
    name: 'github',
    getInstallationId: jest.fn(),
    handleWebhook: jest.fn(async () => new Response('github-ok', { status: 200 })),
  };
}

const mockSlackBotPlatform = {
  platform: 'slack',
  documentationUrl: 'https://kilo.ai/docs/code-with-ai/platforms/slack',
  usesGenericLinkAccountRoute: true,
  getIdentity: jest.fn(),
  isEnabledForBot: jest.fn(() => true),
  canHandleMessage: jest.fn(() => true),
  authorizeBotActions: jest.fn(
    async (): Promise<{ allowed: true } | { allowed: false; markdown: string }> => ({
      allowed: true,
    })
  ),
  promptLinkAccount: jest.fn(async () => undefined),
  withAuthContext: jest.fn(async ({ fn }: { fn: () => Promise<unknown> }) => await fn()),
  getConversationContext: jest.fn(async () => ''),
  getRequesterInfo: jest.fn(),
};

const mockLinearBotPlatform = {
  platform: 'linear',
  documentationUrl: 'https://kilo.ai/docs/code-with-ai/platforms/linear',
  usesGenericLinkAccountRoute: true,
  getIdentity: jest.fn(),
  isEnabledForBot: jest.fn(() => true),
  canHandleMessage: jest.fn(() => true),
  authorizeBotActions: jest.fn(
    async (): Promise<{ allowed: true } | { allowed: false; markdown: string }> => ({
      allowed: true,
    })
  ),
  promptLinkAccount: jest.fn(async () => undefined),
  withAuthContext: jest.fn(async ({ fn }: { fn: () => Promise<unknown> }) => await fn()),
  getConversationContext: jest.fn(async () => ''),
  getRequesterInfo: jest.fn(),
};

const mockRegisterSingleton = jest.fn();

type MockChatInstance = {
  webhooks: Record<string, (request: Request, options?: unknown) => Promise<Response>>;
  getState: () => unknown;
  getAdapter: (name: string) => unknown;
  handleWebhook: jest.Mock;
  initialize: jest.Mock;
  shutdown: jest.Mock;
  onAction: jest.Mock;
  onAppHomeOpened: jest.Mock;
  onAssistantThreadStarted: jest.Mock;
  onMemberJoinedChannel: jest.Mock;
  onNewMention: jest.Mock;
  registerSingleton: jest.Mock;
};

const mockChatInstances: MockChatInstance[] = [];
const mockChatInitializers: jest.Mock[] = [];
const mockLinearAdapterRefreshMocks: jest.Mock[] = [];

jest.mock(
  'chat',
  () => ({
    Chat: jest
      .fn()
      .mockImplementation(
        ({ adapters, state }: { adapters: Record<string, Adapter>; state: StateAdapter }) => {
          const initialize = jest.fn(async () => undefined);
          mockChatInitializers.push(initialize);
          const instance: MockChatInstance = {
            webhooks: {},
            getState: () => state,
            getAdapter: (name: string) => adapters[name],
            handleWebhook: jest.fn(async (name: string, request: Request, options?: unknown) => {
              const adapter = adapters[name] as
                | {
                    handleWebhook?: (request: Request, options?: unknown) => Promise<Response>;
                  }
                | undefined;
              if (!adapter?.handleWebhook) return new Response('ok', { status: 200 });
              return await adapter.handleWebhook(request, options);
            }),
            initialize,
            shutdown: jest.fn(async () => undefined),
            onAction: jest.fn(),
            onAppHomeOpened: jest.fn(),
            onAssistantThreadStarted: jest.fn(),
            onMemberJoinedChannel: jest.fn(),
            onNewMention: jest.fn(handler => {
              if ('slack' in adapters) slackMentionHandler = handler;
              if ('linear' in adapters) linearMentionHandler = handler;
            }),
            registerSingleton: mockRegisterSingleton,
          };
          for (const name of Object.keys(adapters)) {
            instance.webhooks[name] = (request, options) =>
              instance.handleWebhook(name, request, options);
          }
          mockChatInstances.push(instance);
          return instance;
        }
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

type MockLinearAdapter = {
  name: string;
  botUserId: string;
  deleteInstallation: jest.Mock;
  getInstallation: jest.Mock;
  getUser: jest.Mock;
  handleOAuthCallback: jest.Mock;
  handleWebhook: jest.Mock;
  refreshInstallation: jest.Mock;
  withInstallation: jest.Mock;
};

function getMockLinearAdapter(): MockLinearAdapter {
  const refreshInstallation = jest.fn(async (installation: unknown) => installation);
  mockLinearAdapterRefreshMocks.push(refreshInstallation);
  return {
    name: 'linear',
    botUserId: 'bot-linear',
    deleteInstallation: jest.fn(),
    getInstallation: jest.fn(),
    getUser: jest.fn(),
    handleOAuthCallback: jest.fn(),
    handleWebhook: jest.fn(async () => new Response('linear-ok', { status: 200 })),
    refreshInstallation,
    withInstallation: jest.fn(),
  };
}

jest.mock(
  '@chat-adapter/linear',
  () => ({
    createLinearAdapter: jest.fn(() => getMockLinearAdapter()),
    LinearAdapter: class LinearAdapter {
      constructor() {
        Object.assign(this, getMockLinearAdapter());
      }
    },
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

jest.mock('@/lib/bot/linear-link-authorization', () => ({
  assertLinearBotLinkAuthorized: (...args: unknown[]) => mockAssertLinearBotLinkAuthorized(...args),
  LinearBotLinkReconnectRequired: class LinearBotLinkReconnectRequired extends Error {
    linkUnlinked = true;
    constructor() {
      super('Reconnect your Kilo account for this Linear workspace, then mention Kilo again.');
    }
  },
}));

jest.mock('@/lib/bot/platform-helpers', () => ({
  canKiloUserAccessPlatformIntegration: jest.fn(),
  getPlatformIntegration: jest.fn(),
  getPlatformIntegrationByBotUserId: jest.fn(),
  isBotUserAccountAvailable: jest.fn(() => true),
  startBotAccessOrganizationRoleLookup: jest.fn(),
}));

jest.mock('@/lib/bot/platforms/github', () => ({
  createGitHubBotPlatform: jest.fn(() => ({ platform: 'github' })),
}));

jest.mock('@/lib/bot/platforms/linear', () => ({
  createLinearBotPlatform: jest.fn(() => mockLinearBotPlatform),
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

jest.mock('@/lib/bot/inference-authorization', () => ({
  evictBotInferenceTokens: jest.fn(),
}));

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

import { captureException } from '@sentry/nextjs';
import { resolveKiloUserId, unlinkKiloUser } from '@/lib/bot-identity';
import { retireBotActorLink } from '@/lib/bot-grants';
import { evictBotInferenceTokens } from '@/lib/bot/inference-authorization';
import { createGitHubAdapter } from '@chat-adapter/github';
import { createLinearAdapter } from '@chat-adapter/linear';
import { createSlackAdapter } from '@chat-adapter/slack';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  canKiloUserAccessPlatformIntegration,
  getPlatformIntegration,
  isBotUserAccountAvailable,
  startBotAccessOrganizationRoleLookup,
} from '@/lib/bot/platform-helpers';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { processLinkedMessage } from '@/lib/bot/run';
import { getBotPlatform } from '@/lib/bot/platforms';
import { handleWebhook } from '@/lib/bot/webhook-handler';
import { MAX_GITHUB_WEBHOOK_BODY_BYTES } from '@/lib/webhook-body';
import { getBot, handleVerifiedGitHubWebhook, restoreBotThread } from './bot';
import { verifyStandardAppDelivery } from '@/lib/bot/github-adapter';
import { LinearBotLinkReconnectRequired } from '@/lib/bot/linear-link-authorization';

const mockedResolveKiloUserId = jest.mocked(resolveKiloUserId);
const mockedUnlinkKiloUser = jest.mocked(unlinkKiloUser);
const mockedCanKiloUserAccessPlatformIntegration = jest.mocked(
  canKiloUserAccessPlatformIntegration
);
const mockedGetPlatformIntegration = jest.mocked(getPlatformIntegration);
const mockedIsBotUserAccountAvailable = jest.mocked(isBotUserAccountAvailable);
const mockedStartBotAccessOrganizationRoleLookup = jest.mocked(
  startBotAccessOrganizationRoleLookup
);
const mockedFindUserById = jest.mocked(findUserById);
const mockedRetireBotActorLink = jest.mocked(retireBotActorLink);
const mockedEvictBotInferenceTokens = jest.mocked(evictBotInferenceTokens);
const mockedProcessLinkedMessage = jest.mocked(processLinkedMessage);
const mockState = getMockState();

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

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

function getLinearMentionHandler() {
  if (!linearMentionHandler) throw new Error('linear mention handler not registered');
  return linearMentionHandler;
}

function makeSignedLinearRequest(
  webhookSecret: string,
  payload: Record<string, unknown> = { type: 'Comment', action: 'create' }
): Request {
  const body = JSON.stringify({ ...payload, webhookTimestamp: Date.now() });
  const signature = crypto.createHmac('sha256', webhookSecret).update(body).digest('hex');
  return new Request('https://example.test/api/chat/webhooks/linear', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'linear-signature': signature },
    body,
  });
}

function makeSignedSlackRequest(body: string, signingSecret: string): Request {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = crypto
    .createHmac('sha256', signingSecret)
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
          webhookVerifier: expect.any(Function),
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
    mockSlackBotPlatform.authorizeBotActions.mockResolvedValue({ allowed: true });
    mockSlackBotPlatform.promptLinkAccount.mockResolvedValue(undefined as never);
    await getBot('slack');
  });

  it('retires actor links, unlinks, and prompts when the linked user is missing', async () => {
    const identity = { platform: 'slack', teamId: 'T123', userId: 'U123' };
    const integration = { id: slackIntegrationId, owned_by_organization_id: 'org-1' };
    mockSlackBotPlatform.getIdentity.mockResolvedValue(identity as never);
    mockedGetPlatformIntegration.mockResolvedValue(integration as never);
    mockedResolveKiloUserId.mockResolvedValue('kilo-user-1');
    mockedFindUserById.mockResolvedValue(null as never);

    await getMentionHandler()(makeThread(), makeMessage());

    expect(mockedRetireBotActorLink).toHaveBeenCalledWith({
      integrationId: slackIntegrationId,
      providerAccountId: 'U123',
      subject: 'kilo-user-1',
    });
    expect(mockedEvictBotInferenceTokens).toHaveBeenCalledWith({
      platform: 'slack',
      integrationId: slackIntegrationId,
      providerAccountId: 'U123',
      subject: 'kilo-user-1',
    });
    expect(mockedIsBotUserAccountAvailable).not.toHaveBeenCalled();
    expect(mockedCanKiloUserAccessPlatformIntegration).not.toHaveBeenCalled();
    expect(mockedUnlinkKiloUser).toHaveBeenCalledWith(mockState, identity);
    expect(mockSlackBotPlatform.promptLinkAccount).toHaveBeenCalledWith(
      expect.objectContaining({ identity, platformIntegration: integration })
    );
    expect(mockedProcessLinkedMessage).not.toHaveBeenCalled();
  });

  it('unlinks and prompts again when the linked user account is blocked or disabled', async () => {
    const identity = { platform: 'slack', teamId: 'T123', userId: 'U123' };
    const integration = { id: slackIntegrationId, owned_by_organization_id: 'org-1' };
    const user = { id: 'kilo-user-1' };
    mockSlackBotPlatform.getIdentity.mockResolvedValue(identity as never);
    mockedGetPlatformIntegration.mockResolvedValue(integration as never);
    mockedResolveKiloUserId.mockResolvedValue('kilo-user-1');
    mockedFindUserById.mockResolvedValue(user as never);
    mockedIsBotUserAccountAvailable.mockReturnValueOnce(false);

    await getMentionHandler()(makeThread(), makeMessage());

    expect(mockedCanKiloUserAccessPlatformIntegration).not.toHaveBeenCalled();
    expect(mockedEvictBotInferenceTokens).toHaveBeenCalledWith({
      platform: 'slack',
      integrationId: slackIntegrationId,
      providerAccountId: 'U123',
      subject: 'kilo-user-1',
    });
    expect(mockedUnlinkKiloUser).toHaveBeenCalledWith(mockState, identity);
    expect(mockSlackBotPlatform.promptLinkAccount).toHaveBeenCalledWith(
      expect.objectContaining({ identity, platformIntegration: integration })
    );
    expect(mockedProcessLinkedMessage).not.toHaveBeenCalled();
    expect(JSON.stringify(mockSlackBotPlatform.promptLinkAccount.mock.calls)).not.toMatch(
      /blocked|disabled/i
    );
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
    expect(mockedCanKiloUserAccessPlatformIntegration).toHaveBeenCalledWith(
      integration,
      'kilo-user-1',
      user
    );
  });

  it('suppresses link prompts for unlinked actors without repository write access', async () => {
    const identity = { platform: 'slack', teamId: 'T123', userId: 'U123' };
    const integration = { id: slackIntegrationId, owned_by_organization_id: 'org-1' };
    const thread = makeThread();
    const message = makeMessage();
    mockSlackBotPlatform.getIdentity.mockResolvedValue(identity as never);
    mockedGetPlatformIntegration.mockResolvedValue(integration as never);
    mockedResolveKiloUserId.mockResolvedValue(null);
    mockSlackBotPlatform.authorizeBotActions.mockResolvedValue({
      allowed: false,
      markdown: 'You need write access to this repository.',
    });

    await getMentionHandler()(thread, message);

    expect(mockSlackBotPlatform.authorizeBotActions).toHaveBeenCalledWith({
      thread,
      message,
      platformIntegration: integration,
      requireActorWriteAccess: true,
    });
    expect(mockSlackBotPlatform.promptLinkAccount).not.toHaveBeenCalled();
    expect(mockedProcessLinkedMessage).not.toHaveBeenCalled();
  });

  it('still unlinks deauthorized actors when repository write access suppresses the link prompt', async () => {
    const identity = { platform: 'slack', teamId: 'T123', userId: 'U123' };
    const integration = { id: slackIntegrationId, owned_by_organization_id: 'org-1' };
    mockSlackBotPlatform.getIdentity.mockResolvedValue(identity as never);
    mockedGetPlatformIntegration.mockResolvedValue(integration as never);
    mockedResolveKiloUserId.mockResolvedValue('kilo-user-1');
    mockedFindUserById.mockResolvedValue(null as never);
    mockSlackBotPlatform.authorizeBotActions.mockResolvedValue({
      allowed: false,
      markdown: 'You need write access to this repository.',
    });

    await getMentionHandler()(makeThread(), makeMessage());

    expect(mockedRetireBotActorLink).toHaveBeenCalledWith({
      integrationId: slackIntegrationId,
      providerAccountId: 'U123',
      subject: 'kilo-user-1',
    });
    expect(mockedUnlinkKiloUser).toHaveBeenCalledWith(mockState, identity);
    expect(mockSlackBotPlatform.promptLinkAccount).not.toHaveBeenCalled();
    expect(mockedProcessLinkedMessage).not.toHaveBeenCalled();
  });

  it('loads the linked user and organization membership role concurrently', async () => {
    const identity = { platform: 'slack', teamId: 'T123', userId: 'U123' };
    const integration = { id: slackIntegrationId, owned_by_organization_id: 'org-1' };
    const user = { id: 'kilo-user-1' };
    mockSlackBotPlatform.getIdentity.mockResolvedValue(identity as never);
    mockedGetPlatformIntegration.mockResolvedValue(integration as never);
    mockedResolveKiloUserId.mockResolvedValue('kilo-user-1');
    const userLookup = deferred<unknown>();
    const roleLookup = deferred<null>();
    mockedFindUserById.mockReturnValueOnce(userLookup.promise as never);
    mockedStartBotAccessOrganizationRoleLookup.mockReturnValueOnce(roleLookup.promise);
    mockedCanKiloUserAccessPlatformIntegration.mockResolvedValue(true);

    const handlerPromise = getMentionHandler()(makeThread(), makeMessage());
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(mockedFindUserById).toHaveBeenCalledWith('kilo-user-1');
      expect(mockedStartBotAccessOrganizationRoleLookup).toHaveBeenCalledWith(
        integration,
        'kilo-user-1'
      );
    } finally {
      userLookup.resolve(user);
      roleLookup.resolve(null);
      await handlerPromise;
    }
    expect(mockedCanKiloUserAccessPlatformIntegration).toHaveBeenCalledWith(
      integration,
      'kilo-user-1',
      user,
      roleLookup.promise
    );
    expect(mockedProcessLinkedMessage).toHaveBeenCalledWith(expect.objectContaining({ user }));
  });
});

describe('Linear bot mention authorization', () => {
  const identity = { platform: 'linear', teamId: 'linear-org-1', userId: 'linear-user-1' };
  const integration = {
    id: slackIntegrationId,
    platform: 'linear',
    platform_installation_id: 'linear-org-1',
    owned_by_organization_id: 'org-1',
  };
  const user = { id: 'kilo-user-1' };

  beforeEach(async () => {
    jest.clearAllMocks();
    mockedGetPlatformIntegration.mockReset();
    mockedResolveKiloUserId.mockReset();
    mockedFindUserById.mockReset();
    mockedUnlinkKiloUser.mockReset();
    mockedUnlinkKiloUser.mockResolvedValue(undefined as never);
    mockAssertLinearBotLinkAuthorized.mockReset();
    mockAssertLinearBotLinkAuthorized.mockResolvedValue(undefined);
    mockLinearBotPlatform.getIdentity.mockReset();
    mockLinearBotPlatform.getIdentity.mockResolvedValue(identity as never);
    mockLinearBotPlatform.isEnabledForBot.mockReturnValue(true);
    mockLinearBotPlatform.canHandleMessage.mockReturnValue(true);
    mockLinearBotPlatform.authorizeBotActions.mockResolvedValue({ allowed: true });
    mockLinearBotPlatform.promptLinkAccount.mockReset();
    mockLinearBotPlatform.promptLinkAccount.mockResolvedValue(undefined as never);
    mockedGetPlatformIntegration.mockResolvedValue(integration as never);
    mockedResolveKiloUserId.mockResolvedValue('kilo-user-1');
    mockedFindUserById.mockResolvedValue(user as never);
    mockedCanKiloUserAccessPlatformIntegration.mockResolvedValue(true);
    await getBot('linear');
  });

  it('unlinks and prompts when a Linear actor has no stored link', async () => {
    mockedResolveKiloUserId.mockResolvedValue(null);

    await getLinearMentionHandler()(makeThread(), makeMessage());

    expect(mockedUnlinkKiloUser).toHaveBeenCalledWith(mockState, identity);
    expect(mockLinearBotPlatform.promptLinkAccount).toHaveBeenCalledWith(
      expect.objectContaining({ identity, platformIntegration: integration })
    );
    expect(mockedProcessLinkedMessage).not.toHaveBeenCalled();
  });

  it('unlinks a stale Linear link and prompts reconnect instead of running the message', async () => {
    const reconnectError = new LinearBotLinkReconnectRequired();
    (reconnectError as { linkUnlinked: boolean }).linkUnlinked = false;
    mockAssertLinearBotLinkAuthorized.mockRejectedValueOnce(reconnectError);

    await getLinearMentionHandler()(makeThread(), makeMessage());

    expect(mockAssertLinearBotLinkAuthorized).toHaveBeenCalledWith(
      expect.objectContaining({
        state: mockState,
        identity,
        kiloUserId: 'kilo-user-1',
        platformIntegration: integration,
      })
    );
    expect(mockedUnlinkKiloUser).toHaveBeenCalledWith(mockState, identity);
    expect(mockLinearBotPlatform.promptLinkAccount).toHaveBeenCalledWith(
      expect.objectContaining({ identity, platformIntegration: integration })
    );
    expect(mockedProcessLinkedMessage).not.toHaveBeenCalled();
  });

  it('suppresses Linear reconnect prompts for actors without repository write access', async () => {
    const reconnectError = new LinearBotLinkReconnectRequired();
    mockAssertLinearBotLinkAuthorized.mockRejectedValueOnce(reconnectError);
    mockLinearBotPlatform.authorizeBotActions.mockResolvedValue({
      allowed: false,
      markdown: 'You need write access to this repository.',
    });

    await getLinearMentionHandler()(makeThread(), makeMessage());

    expect(mockLinearBotPlatform.authorizeBotActions).toHaveBeenCalledWith({
      thread: expect.any(Object),
      message: expect.any(Object),
      platformIntegration: integration,
      requireActorWriteAccess: true,
    });
    expect(mockedUnlinkKiloUser).not.toHaveBeenCalled();
    expect(mockLinearBotPlatform.promptLinkAccount).not.toHaveBeenCalled();
    expect(mockedProcessLinkedMessage).not.toHaveBeenCalled();
  });

  it('fails closed without unlinking or prompting when the Linear SSO policy read is unavailable', async () => {
    const unavailable = new Error('Organization SSO policy is unavailable');
    mockAssertLinearBotLinkAuthorized.mockRejectedValueOnce(unavailable);

    await expect(getLinearMentionHandler()(makeThread(), makeMessage())).rejects.toBe(unavailable);

    expect(mockedUnlinkKiloUser).not.toHaveBeenCalled();
    expect(mockLinearBotPlatform.promptLinkAccount).not.toHaveBeenCalled();
    expect(mockedProcessLinkedMessage).not.toHaveBeenCalled();
  });

  it('processes the Linear mention when the link is live and authorized', async () => {
    const thread = makeThread();
    const message = makeMessage();

    await getLinearMentionHandler()(thread, message);

    expect(mockAssertLinearBotLinkAuthorized).toHaveBeenCalledWith(
      expect.objectContaining({
        state: mockState,
        identity,
        kiloUserId: 'kilo-user-1',
        platformIntegration: integration,
      })
    );
    expect(mockedUnlinkKiloUser).not.toHaveBeenCalled();
    expect(mockLinearBotPlatform.promptLinkAccount).not.toHaveBeenCalled();
    expect(mockedProcessLinkedMessage).toHaveBeenCalledWith({
      thread,
      message,
      platformIntegration: integration,
      user,
    });
  });
});

describe('bot initialization recovery', () => {
  it('evicts a failed bot instance and creates a fresh bot with the same state on retry', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const clientSecret = 'fixture-linear-client-secret-init-recovery';
    const webhookSecret = 'fixture-linear-webhook-secret-init-recovery';
    process.env.LINEAR_CLIENT_SECRET = clientSecret;
    process.env.LINEAR_WEBHOOK_SECRET = webhookSecret;
    const oldBot = await getBot('linear');
    const oldInitialize = mockChatInitializers[mockChatInitializers.length - 1]!;
    oldInitialize.mockRejectedValueOnce(new Error('fixture init failure'));

    const failed = await handleWebhook('linear', makeSignedLinearRequest(webhookSecret));

    expect(failed.status).toBe(503);
    await expect(failed.text()).resolves.toBe('Service unavailable');
    expect(oldBot.shutdown).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toEqual({
      event: 'linear_webhook_failed',
      stage: 'initialize',
      eventType: 'Comment',
      status: 503,
    });

    const newBot = await getBot('linear');
    expect(newBot).not.toBe(oldBot);
    expect(newBot.getState()).toBe(oldBot.getState());
    expect(oldBot.shutdown).not.toHaveBeenCalled();
    const retried = await handleWebhook('linear', makeSignedLinearRequest(webhookSecret));
    expect(retried.status).toBe(200);
    await expect(retried.text()).resolves.toBe('linear-ok');
  });

  it('does not evict a newer replacement when an old instance rejects late', async () => {
    const clientSecret = 'fixture-linear-client-secret-stale-init';
    const webhookSecret = 'fixture-linear-webhook-secret-stale-init';
    process.env.LINEAR_CLIENT_SECRET = clientSecret;
    process.env.LINEAR_WEBHOOK_SECRET = webhookSecret;
    const oldBot = await getBot('linear');
    const oldInitialize = mockChatInitializers[mockChatInitializers.length - 1]!;
    const { promise: pendingInitialize, reject: rejectInitialize } = Promise.withResolvers<void>();
    oldInitialize.mockReturnValue(pendingInitialize);

    const firstCaller = oldBot.initialize();
    const secondCaller = oldBot.initialize();
    rejectInitialize(new Error('fixture shared init failure'));
    await expect(firstCaller).rejects.toThrow('fixture shared init failure');
    await expect(secondCaller).rejects.toThrow('fixture shared init failure');

    const newBot = await getBot('linear');
    expect(newBot).not.toBe(oldBot);
    await expect(newBot.initialize()).resolves.toBeUndefined();

    await expect(oldBot.initialize()).rejects.toThrow('fixture shared init failure');
    await expect(getBot('linear')).resolves.toBe(newBot);
    expect(oldBot.shutdown).not.toHaveBeenCalled();
  });

  it('keeps a successfully initialized bot cached after adapter failures and refresh rejection', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const clientSecret = 'fixture-linear-client-secret-cached';
    const webhookSecret = 'fixture-linear-webhook-secret-cached';
    process.env.LINEAR_CLIENT_SECRET = clientSecret;
    process.env.LINEAR_WEBHOOK_SECRET = webhookSecret;
    const bot = await getBot('linear');
    const adapter = bot.getAdapter('linear') as unknown as MockLinearAdapter;
    const refreshInstallation =
      mockLinearAdapterRefreshMocks[mockLinearAdapterRefreshMocks.length - 1]!;

    const healthy = await handleWebhook('linear', makeSignedLinearRequest(webhookSecret));
    expect(healthy.status).toBe(200);

    adapter.handleWebhook.mockResolvedValueOnce(new Response('adapter failure', { status: 500 }));
    const adapterFailure = await handleWebhook('linear', makeSignedLinearRequest(webhookSecret));
    expect(adapterFailure.status).toBe(500);
    await expect(getBot('linear')).resolves.toBe(bot);

    const invalid = await handleWebhook(
      'linear',
      new Request('https://example.test/api/chat/webhooks/linear', {
        method: 'POST',
        headers: { 'linear-signature': 'a'.repeat(64) },
        body: JSON.stringify({ type: 'Comment', webhookTimestamp: Date.now() }),
      })
    );
    expect(invalid.status).toBe(401);
    await expect(getBot('linear')).resolves.toBe(bot);

    refreshInstallation.mockRejectedValueOnce(
      new Error('Failed to refresh Linear OAuth token: 400 {"error":"invalid_grant"}')
    );
    adapter.handleWebhook.mockImplementationOnce(async () => {
      try {
        await adapter.refreshInstallation({
          accessToken: 'access-token',
          botUserId: 'bot-user',
          expiresAt: null,
          organizationId: 'org-refresh',
          refreshToken: 'refresh-token',
        });
        return new Response('unexpected success', { status: 200 });
      } catch {
        return new Response('adapter failure', { status: 500 });
      }
    });
    const refreshFailure = await handleWebhook(
      'linear',
      makeSignedLinearRequest(webhookSecret, {
        type: 'Comment',
        action: 'create',
        organizationId: 'org-refresh',
      })
    );
    expect(refreshFailure.status).toBe(500);
    await expect(getBot('linear')).resolves.toBe(bot);
    expect(errorSpy).toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();
    expect(bot.shutdown).not.toHaveBeenCalled();
  });

  it('rejects unsigned GitHub webhooks before initializing and recovers after a signed init failure', async () => {
    const githubWebhookSecret = 'fixture-github-webhook-secret';
    process.env.GITHUB_APP_PRIVATE_KEY = 'fixture-github-private-key-recovery';
    process.env.GITHUB_APP_ID = 'fixture-github-app-id-recovery';
    process.env.GITHUB_APP_WEBHOOK_SECRET = githubWebhookSecret;
    const oldBot = await getBot('github');
    const oldInitialize = mockChatInitializers[mockChatInitializers.length - 1]!;
    const oldAdapter = oldBot.getAdapter('github') as unknown as MockGithubAdapter;
    oldAdapter.handleWebhook.mockClear();

    const unsigned = await oldBot.webhooks.github!(
      new Request('https://example.test/api/chat/webhooks/github', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
    );
    expect(unsigned.status).toBe(401);
    expect(oldInitialize).not.toHaveBeenCalled();
    expect(oldAdapter.handleWebhook).not.toHaveBeenCalled();
    await expect(getBot('github')).resolves.toBe(oldBot);

    oldInitialize.mockRejectedValueOnce(new Error('fixture github init failure'));
    const body = '{"action":"created"}';
    const signature = `sha256=${crypto.createHmac('sha256', githubWebhookSecret).update(body).digest('hex')}`;
    const makeSignedGitHubRequest = () =>
      new Request('https://example.test/api/chat/webhooks/github', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': signature,
        },
        body,
      });
    const options = { waitUntil: jest.fn() };

    await expect(oldBot.webhooks.github!(makeSignedGitHubRequest(), options)).rejects.toThrow(
      'fixture github init failure'
    );
    expect(oldAdapter.handleWebhook).not.toHaveBeenCalled();
    expect(oldBot.shutdown).not.toHaveBeenCalled();

    const newBot = await getBot('github');
    expect(newBot).not.toBe(oldBot);
    expect(newBot.getState()).toBe(oldBot.getState());
    const response = await newBot.webhooks.github!(makeSignedGitHubRequest(), options);
    expect(response.status).toBe(200);
    const adapter = newBot.getAdapter('github') as unknown as MockGithubAdapter;
    expect(adapter.handleWebhook).toHaveBeenCalledTimes(1);
    expect(adapter.handleWebhook).toHaveBeenCalledWith(expect.any(Request), options);
    const forwardedRequest = adapter.handleWebhook.mock.calls[0]?.[0] as Request;
    expect(forwardedRequest.headers.get('x-hub-signature-256')).toBe(signature);
    await expect(forwardedRequest.text()).resolves.toBe(body);

    const largeBody = JSON.stringify({ action: 'created', comment: 'x'.repeat(300_000) });
    const largeSignature = `sha256=${crypto.createHmac('sha256', githubWebhookSecret).update(largeBody).digest('hex')}`;
    const largeResponse = await newBot.webhooks.github!(
      new Request('https://example.test/api/chat/webhooks/github', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': largeSignature,
        },
        body: largeBody,
      }),
      options
    );
    expect(largeResponse.status).toBe(200);
    expect(adapter.handleWebhook).toHaveBeenCalledTimes(2);

    const oversized = await newBot.webhooks.github!(
      new Request('https://example.test/api/chat/webhooks/github', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(MAX_GITHUB_WEBHOOK_BODY_BYTES + 1),
        },
        body: '{}',
      }),
      options
    );
    expect(oversized.status).toBe(413);
    expect(adapter.handleWebhook).toHaveBeenCalledTimes(2);
  });

  it('dispatches an already-verified GitHub delivery without re-reading or re-verifying it', async () => {
    process.env.GITHUB_APP_PRIVATE_KEY = 'fixture-github-private-key-verified';
    process.env.GITHUB_APP_ID = 'fixture-github-app-id-verified';
    const bot = await getBot('github');
    const initialize = mockChatInitializers[mockChatInitializers.length - 1]!;
    const adapter = bot.getAdapter('github') as unknown as MockGithubAdapter;
    adapter.handleWebhook.mockClear();
    initialize.mockClear();

    const rawBody = '{"action":"created","comment":{"body":"@kilo fix"}}';
    const request = new Request('https://example.test/api/webhooks/github', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'tampered',
    });
    await request.text();
    const options = { waitUntil: jest.fn() };
    adapter.handleWebhook.mockImplementationOnce(async receivedRequest => {
      const verified = await verifyStandardAppDelivery(receivedRequest, rawBody);
      return new Response(String(verified), { status: 200 });
    });

    const response = await handleVerifiedGitHubWebhook(request, rawBody, options);

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe('true');
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(adapter.handleWebhook).toHaveBeenCalledTimes(1);
    expect(adapter.handleWebhook).toHaveBeenCalledWith(request, options);
  });

  it('initializes the GitHub bot and evicts it when initialization fails', async () => {
    process.env.GITHUB_APP_PRIVATE_KEY = 'fixture-github-private-key-verified-init';
    process.env.GITHUB_APP_ID = 'fixture-github-app-id-verified-init';
    const oldBot = await getBot('github');
    const initialize = mockChatInitializers[mockChatInitializers.length - 1]!;
    const adapter = oldBot.getAdapter('github') as unknown as MockGithubAdapter;
    adapter.handleWebhook.mockClear();
    initialize.mockRejectedValueOnce(new Error('fixture verified github init failure'));

    await expect(
      handleVerifiedGitHubWebhook(
        new Request('https://example.test/api/webhooks/github', {
          method: 'POST',
          body: '{}',
        }),
        '{}'
      )
    ).rejects.toThrow('fixture verified github init failure');
    expect(adapter.handleWebhook).not.toHaveBeenCalled();

    const newBot = await getBot('github');
    expect(newBot).not.toBe(oldBot);
    expect(newBot.getState()).toBe(oldBot.getState());
  });

  it('keeps Slack webhooks working after a Linear initialization failure', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    process.env.SLACK_ENCRYPTION_KEY = 'fixture-slack-encryption-key-recovery';
    process.env.LINEAR_CLIENT_SECRET = 'fixture-linear-client-secret-slack-isolation';
    process.env.LINEAR_WEBHOOK_SECRET = 'fixture-linear-webhook-secret-slack-isolation';
    const slackBody = JSON.stringify({ type: 'event_callback', event: { type: 'message' } });
    const slackWarm = await handleWebhook(
      'slack',
      makeSignedSlackRequest(slackBody, slackSigningSecret)
    );
    expect(slackWarm.status).toBe(200);
    const slackBot = await getBot('slack');
    await getBot('linear');
    const linearInitialize = mockChatInitializers[mockChatInitializers.length - 1]!;
    linearInitialize.mockRejectedValueOnce(new Error('fixture linear init failure'));

    const linearFailed = await handleWebhook(
      'linear',
      makeSignedLinearRequest('fixture-linear-webhook-secret-slack-isolation')
    );
    expect(linearFailed.status).toBe(503);

    const slackAfter = await handleWebhook(
      'slack',
      makeSignedSlackRequest(slackBody, slackSigningSecret)
    );
    expect(slackAfter.status).toBe(200);
    await expect(slackAfter.text()).resolves.toBe(slackBody);
    await expect(getBot('slack')).resolves.toBe(slackBot);
    expect(slackBot.shutdown).not.toHaveBeenCalled();
  });

  it('maps Linear credential loading failures to 503 with a bounded load diagnostic', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const originalReader = globalThis.__kilocodeServerSecretRead;
    installServerSecretRead(
      Object.assign(
        async (name: string, env: string) => {
          if (name === 'LINEAR_CLIENT_SECRET') throw new Error('fixture-secret-sentinel');
          return env;
        },
        { fromSts: (name: string) => name === 'LINEAR_CLIENT_SECRET' }
      )
    );

    try {
      const response = await handleWebhook(
        'linear',
        makeSignedLinearRequest('fixture-linear-webhook-secret')
      );
      expect(response.status).toBe(503);
      await expect(response.text()).resolves.toBe('Service unavailable');
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toEqual({
        event: 'linear_webhook_failed',
        stage: 'load',
        eventType: 'other',
        status: 503,
      });
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('fixture-secret-sentinel');
      expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
        tags: { component: 'kilo-bot', op: 'linear-webhook', stage: 'load' },
      });
    } finally {
      globalThis.__kilocodeServerSecretRead = originalReader;
    }
  });

  it('rethrows non-credential construction failures when loading the Linear bot', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    process.env.LINEAR_CLIENT_SECRET = 'fixture-linear-client-secret-construction-error';
    const { Chat } = jest.requireMock('chat') as { Chat: jest.Mock };
    Chat.mockImplementationOnce(() => {
      throw new Error('fixture-linear-bot-construction-boom');
    });

    await expect(
      handleWebhook('linear', makeSignedLinearRequest('fixture-linear-webhook-secret'))
    ).rejects.toThrow('fixture-linear-bot-construction-boom');
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
