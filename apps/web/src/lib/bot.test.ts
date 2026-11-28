declare global {
  var __botTestMentionHandler: ((thread: unknown, message: unknown) => Promise<void> | void) | null;
}

globalThis.__botTestMentionHandler ??= null;

function getMockState() {
  return { kind: 'state' };
}

function getMockSlackAdapter() {
  return {
    name: 'slack',
    botUserId: 'U_BOT',
    deleteInstallation: jest.fn(),
    deleteMessage: jest.fn(),
    handleWebhook: jest.fn(),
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

jest.mock(
  'chat',
  () => ({
    Chat: jest.fn().mockImplementation(() => ({
      webhooks: {},
      getState: () => getMockState(),
      getAdapter: jest.fn(),
      initialize: jest.fn(),
      onAction: jest.fn(),
      onAppHomeOpened: jest.fn(),
      onAssistantThreadStarted: jest.fn(),
      onMemberJoinedChannel: jest.fn(),
      onNewMention: jest.fn(handler => {
        globalThis.__botTestMentionHandler = handler;
      }),
      registerSingleton: jest.fn(),
    })),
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

// The secret readers go through the real `readServerSecret`, so a test can install a read.
jest.mock('@/lib/integrations/platforms/github/app-selector', () => {
  const { readServerSecret } = jest.requireActual<typeof ServerSecretModule>(
    '@kilocode/web-shared/lib/server-secret'
  );
  return {
    getGitHubAppCredentials: jest.fn(() => ({
      appId: 'github-app-id',
      clientId: 'github-client-id',
      appName: 'KiloConnect',
    })),
    readGitHubAppPrivateKey: () => readServerSecret('GITHUB_APP_PRIVATE_KEY'),
    readGitHubAppWebhookSecret: () => readServerSecret('GITHUB_APP_WEBHOOK_SECRET'),
  };
});

jest.mock('@/lib/bot-identity', () => ({
  resolveKiloUserId: jest.fn(),
  unlinkKiloUser: jest.fn(async () => undefined),
}));

jest.mock('@/lib/bot/platform-helpers', () => ({
  canKiloUserAccessPlatformIntegration: jest.fn(),
  getPlatformIntegration: jest.fn(),
  getPlatformIntegrationByBotUserId: jest.fn(),
}));

jest.mock('@/lib/bot/platforms', () => ({
  botPlatforms: {
    get: jest.fn(() => mockSlackBotPlatform),
    getByAdapter: jest.fn(() => mockSlackBotPlatform),
    require: jest.fn(() => mockSlackBotPlatform),
    requireByAdapter: jest.fn(() => mockSlackBotPlatform),
  },
}));

jest.mock('@/lib/bot/platforms/slack-webhook', () => ({
  createSlackWebhookHandler: jest.fn(() => async () => new Response('ok')),
}));

jest.mock('@/lib/bot/platforms/linear-webhook', () => ({
  createLinearWebhookHandler: jest.fn(() => async () => new Response('ok')),
}));

jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: jest.fn(),
}));

jest.mock('@/lib/bot/run', () => ({
  processLinkedMessage: jest.fn(async () => undefined),
}));

jest.mock('@/lib/bot/state', () => {
  // One instance, as the real getter returns while REDIS_URL stays the same.
  const state = getMockState();
  return { getChatState: jest.fn(async () => state) };
});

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

import { Chat } from 'chat';
import { createGitHubAdapter } from '@chat-adapter/github';
import { createLinearAdapter } from '@chat-adapter/linear';
import { createSlackAdapter } from '@chat-adapter/slack';
import {
  installServerSecretRead,
  type ServerSecretRead,
} from '@kilocode/web-shared/lib/server-secret';
import type * as ServerSecretModule from '@kilocode/web-shared/lib/server-secret';
import { resolveKiloUserId, unlinkKiloUser } from '@/lib/bot-identity';
import {
  canKiloUserAccessPlatformIntegration,
  getPlatformIntegration,
} from '@/lib/bot/platform-helpers';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { processLinkedMessage } from '@/lib/bot/run';
import { getBot } from './bot';

const mockedResolveKiloUserId = jest.mocked(resolveKiloUserId);
const mockedUnlinkKiloUser = jest.mocked(unlinkKiloUser);
const mockedCanKiloUserAccessPlatformIntegration = jest.mocked(
  canKiloUserAccessPlatformIntegration
);
const mockedGetPlatformIntegration = jest.mocked(getPlatformIntegration);
const mockedFindUserById = jest.mocked(findUserById);
const mockedProcessLinkedMessage = jest.mocked(processLinkedMessage);
const mockState = getMockState();

function makeThread() {
  return { id: 'thread-1', adapter: { name: 'slack' } };
}

function makeMessage() {
  return { author: { userId: 'U123' }, raw: { team_id: 'T123' } };
}

function getMentionHandler() {
  const handler = globalThis.__botTestMentionHandler;
  if (!handler) throw new Error('mention handler not registered');
  return handler;
}

describe('bot mention authorization', () => {
  beforeAll(async () => {
    // Building the bot registers the mention handler.
    await getBot();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockSlackBotPlatform.getIdentity.mockReset();
    mockSlackBotPlatform.isEnabledForBot.mockReturnValue(true);
    mockSlackBotPlatform.canHandleMessage.mockReturnValue(true);
    mockSlackBotPlatform.promptLinkAccount.mockResolvedValue(undefined as never);
  });

  it('unlinks and prompts again when the linked user no longer has integration access', async () => {
    const identity = { platform: 'slack', teamId: 'T123', userId: 'U123' };
    const integration = { id: 'pi-slack', owned_by_organization_id: 'org-1' };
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
    const integration = { id: 'pi-slack', owned_by_organization_id: 'org-1' };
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

describe('getBot secrets', () => {
  const ADAPTER_SECRET_NAMES = [
    'SLACK_CLIENT_SECRET',
    'SLACK_SIGNING_SECRET',
    'SLACK_ENCRYPTION_KEY',
    'LINEAR_CLIENT_SECRET',
    'LINEAR_WEBHOOK_SECRET',
    'GITHUB_APP_PRIVATE_KEY',
    'GITHUB_APP_WEBHOOK_SECRET',
  ] as const;
  const ENV_SENTINEL = 'env-sentinel-must-not-be-used';
  const savedEnv = new Map<string, string | undefined>();

  const mockedChat = jest.mocked(Chat);
  const mockedCreateSlackAdapter = jest.mocked(createSlackAdapter);
  const mockedCreateLinearAdapter = jest.mocked(createLinearAdapter);
  const mockedCreateGitHubAdapter = jest.mocked(createGitHubAdapter);

  function buildCounts() {
    return {
      slack: mockedCreateSlackAdapter.mock.calls.length,
      linear: mockedCreateLinearAdapter.mock.calls.length,
      github: mockedCreateGitHubAdapter.mock.calls.length,
      chat: mockedChat.mock.calls.length,
    };
  }

  function stsRead(suffix: string) {
    return jest.fn<Promise<string>, Parameters<ServerSecretRead>>(
      async name => `sts-${name}-${suffix}`
    );
  }

  beforeEach(() => {
    for (const name of ADAPTER_SECRET_NAMES) {
      savedEnv.set(name, process.env[name]);
      process.env[name] = ENV_SENTINEL;
    }
  });

  afterEach(() => {
    globalThis.__kilocodeServerSecretRead = undefined;
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    savedEnv.clear();
  });

  it('reads no secret when the module loads, only when the bot is first requested', async () => {
    const read = stsRead('load');
    installServerSecretRead(read);

    await jest.isolateModulesAsync(async () => {
      // A fresh module registry, so this import is the module's first load.
      const isolated = await import('./bot');
      expect(read).not.toHaveBeenCalled();

      await isolated.getBot();
    });

    expect(read.mock.calls.map(([name]) => name).sort()).toEqual([...ADAPTER_SECRET_NAMES].sort());
    // Only the Slack encryption key is optional; every other adapter secret is required.
    expect(read.mock.calls.filter(([, optional]) => optional).map(([name]) => name)).toEqual([
      'SLACK_ENCRYPTION_KEY',
    ]);
  });

  it('passes every adapter the installed read value as a string, never the environment value', async () => {
    installServerSecretRead(stsRead('strings'));

    await getBot();

    expect(mockedCreateSlackAdapter).toHaveBeenLastCalledWith({
      clientId: 'slack-client-id',
      clientSecret: 'sts-SLACK_CLIENT_SECRET-strings',
      signingSecret: 'sts-SLACK_SIGNING_SECRET-strings',
      encryptionKey: 'sts-SLACK_ENCRYPTION_KEY-strings',
    });
    expect(mockedCreateLinearAdapter).toHaveBeenLastCalledWith(
      expect.objectContaining({
        clientId: 'linear-client-id',
        clientSecret: 'sts-LINEAR_CLIENT_SECRET-strings',
        webhookSecret: 'sts-LINEAR_WEBHOOK_SECRET-strings',
      })
    );
    expect(mockedCreateGitHubAdapter).toHaveBeenLastCalledWith(
      expect.objectContaining({
        appId: 'github-app-id',
        privateKey: 'sts-GITHUB_APP_PRIVATE_KEY-strings',
        webhookSecret: 'sts-GITHUB_APP_WEBHOOK_SECRET-strings',
      })
    );
    const lastOptions = [
      mockedCreateSlackAdapter.mock.lastCall,
      mockedCreateLinearAdapter.mock.lastCall,
      mockedCreateGitHubAdapter.mock.lastCall,
    ];
    expect(JSON.stringify(lastOptions)).not.toContain(ENV_SENTINEL);
  });

  it('passes an empty string, not undefined, for an unset secret so the SDK cannot read process.env', async () => {
    // `env` source with the variables unset: each read returns ''. The Chat SDK adapters fall
    // back to their own process.env names only for a nullish option.
    for (const name of ADAPTER_SECRET_NAMES) delete process.env[name];

    await getBot();

    expect(mockedCreateSlackAdapter).toHaveBeenLastCalledWith({
      clientId: 'slack-client-id',
      clientSecret: '',
      signingSecret: '',
      encryptionKey: '',
    });
    expect(mockedCreateLinearAdapter.mock.lastCall?.[0]).toMatchObject({
      clientSecret: '',
      webhookSecret: '',
    });
    expect(mockedCreateGitHubAdapter.mock.lastCall?.[0]).toMatchObject({
      privateKey: '',
      webhookSecret: '',
    });
  });

  it('builds the adapters and the bot once while the secrets stay the same, and rebuilds only the rotated adapter', async () => {
    const read = stsRead('memo');
    installServerSecretRead(read);

    const first = await getBot();
    const afterFirst = buildCounts();

    expect(await getBot()).toBe(first);
    expect(buildCounts()).toEqual(afterFirst);

    read.mockImplementation(async name =>
      name === 'SLACK_SIGNING_SECRET' ? 'sts-rotated-signing-secret' : `sts-${name}-memo`
    );
    const second = await getBot();

    expect(second).not.toBe(first);
    expect(buildCounts()).toEqual({
      slack: afterFirst.slack + 1,
      linear: afterFirst.linear,
      github: afterFirst.github,
      chat: afterFirst.chat + 1,
    });
    expect(mockedCreateSlackAdapter.mock.lastCall?.[0]).toMatchObject({
      signingSecret: 'sts-rotated-signing-secret',
    });
    expect(jest.mocked(second.registerSingleton)).toHaveBeenCalledTimes(1);
  });

  it('rejects without building the bot when a secret read fails', async () => {
    installServerSecretRead(async name => {
      if (name === 'LINEAR_WEBHOOK_SECRET') throw new Error('STS unavailable');
      return `sts-${name}-failure`;
    });
    const before = buildCounts();

    await expect(getBot()).rejects.toThrow('STS unavailable');

    expect(mockedCreateLinearAdapter.mock.calls.length).toBe(before.linear);
    expect(mockedChat.mock.calls.length).toBe(before.chat);
  });

  it('passes an empty Slack encryption key when STS reports it missing', async () => {
    // The selected reader answers an optional read of a missing name with '' and rejects a
    // required one, like `sts-secret-reader.ts`.
    installServerSecretRead(async (name, optional) => {
      if (name !== 'SLACK_ENCRYPTION_KEY') return `sts-${name}-missing-key`;
      if (optional) return '';
      throw new Error('SLACK_ENCRYPTION_KEY missing');
    });

    await getBot();

    expect(mockedCreateSlackAdapter).toHaveBeenLastCalledWith({
      clientId: 'slack-client-id',
      clientSecret: 'sts-SLACK_CLIENT_SECRET-missing-key',
      signingSecret: 'sts-SLACK_SIGNING_SECRET-missing-key',
      encryptionKey: '',
    });
    expect(JSON.stringify(mockedCreateSlackAdapter.mock.lastCall)).not.toContain(ENV_SENTINEL);
  });

  it('rejects without building the Slack adapter when the encryption key read fails', async () => {
    installServerSecretRead(async name => {
      if (name === 'SLACK_ENCRYPTION_KEY') throw new Error('STS unavailable');
      return `sts-${name}-key-failure`;
    });
    const before = buildCounts();

    await expect(getBot()).rejects.toThrow('STS unavailable');

    expect(mockedCreateSlackAdapter.mock.calls.length).toBe(before.slack);
    expect(mockedChat.mock.calls.length).toBe(before.chat);
  });
});
