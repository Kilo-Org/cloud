import { setImmediate as nextTurn } from 'node:timers/promises';
import { after, NextRequest } from 'next/server';
import type { PlatformIntegration } from '@kilocode/db';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { processDiscordBotMessage } from '@/lib/discord-bot';
import {
  addDiscordReaction,
  postDiscordMessage,
  removeDiscordReaction,
} from '@/lib/integrations/discord-service';
import { verifyDiscordRequest } from '@/lib/discord/verify-request';
import type { ForwardedGatewayEvent } from '@/lib/discord-bot/forwarded-gateway-event';
import { POST } from './route';

const mockRedisSet = jest.fn<Promise<'OK' | null>, [string, string, { nx: boolean; ex: number }]>();
const mockGetRedisClient = jest.fn<Promise<{ set: typeof mockRedisSet }>, []>();
const mockGetInstallationByGuildId = jest.fn(
  async (_guildId: string): Promise<PlatformIntegration | null> => null
);

jest.mock('next/server', () => ({
  ...jest.requireActual('next/server'),
  after: jest.fn(),
}));
process.env.DISCORD_BOT_TOKEN = 'test-bot-token';
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  DISCORD_PUBLIC_KEY: 'test-public-key',
}));
jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getRedisClient: () => mockGetRedisClient(),
}));
jest.mock('@/lib/discord-bot', () => ({ processDiscordBotMessage: jest.fn() }));
jest.mock('@/lib/integrations/discord-service', () => ({
  getInstallationByGuildId: (guildId: string) => mockGetInstallationByGuildId(guildId),
  addDiscordReaction: jest.fn(),
  postDiscordMessage: jest.fn(),
  removeDiscordReaction: jest.fn(),
}));
jest.mock('@/lib/slack-bot/dev-user-info', () => ({ getDevUserSuffix: () => '' }));
jest.mock('@/lib/discord/verify-request', () => ({ verifyDiscordRequest: jest.fn() }));

const BOT_ID = '111111111111111111';
const MESSAGE_ID = '222222222222222222';
const CHANNEL_ID = '333333333333333333';
const GUILD_ID = '444444444444444444';
const AUTHOR_ID = '555555555555555555';

function makeEvent(
  data: Partial<ForwardedGatewayEvent['data']> = {},
  botUserId: string | null = BOT_ID
): ForwardedGatewayEvent {
  return {
    type: 'GATEWAY_MESSAGE_CREATE',
    timestamp: 1,
    botUserId,
    data: {
      id: MESSAGE_ID,
      content: `<@${BOT_ID}> hello`,
      channel_id: CHANNEL_ID,
      guild_id: GUILD_ID,
      author: { id: AUTHOR_ID, username: 'test-user', bot: false },
      mentions: [{ id: BOT_ID }],
      ...data,
    },
  };
}

function deliver(event: unknown, token = 'test-bot-token', signal?: AbortSignal) {
  return POST(
    new NextRequest('http://localhost/discord/webhook', {
      method: 'POST',
      headers: { 'x-discord-gateway-token': token },
      body: JSON.stringify(event),
      signal,
    })
  );
}

function expectNoEffects() {
  expect(processDiscordBotMessage).not.toHaveBeenCalled();
  expect(addDiscordReaction).not.toHaveBeenCalled();
  expect(removeDiscordReaction).not.toHaveBeenCalled();
  expect(postDiscordMessage).not.toHaveBeenCalled();
}

type CredentialLookup = 'bot token' | 'Redis client';

function pauseCredentialLookup(lookup: CredentialLookup) {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const pause = async () => {
    started.resolve();
    await release.promise;
  };
  if (lookup === 'bot token') {
    installServerSecretRead(async () => {
      await pause();
      return 'test-bot-token';
    });
  } else {
    mockGetRedisClient.mockImplementationOnce(async () => {
      await pause();
      return { set: mockRedisSet };
    });
  }
  return { started: started.promise, release: release.resolve };
}

function expectNoAdmission() {
  expect(mockRedisSet).not.toHaveBeenCalled();
  expect(after).not.toHaveBeenCalled();
  expectNoEffects();
}

function discordInstallation(
  overrides: { integration_status: string; suspended_at?: string | null } = {
    integration_status: 'active',
  }
): PlatformIntegration {
  return {
    platform: 'discord',
    platform_installation_id: GUILD_ID,
    integration_status: overrides.integration_status,
    suspended_at: overrides.suspended_at ?? null,
  } as PlatformIntegration;
}

function expectCompletedMessages(messageIds: string[]) {
  expect(processDiscordBotMessage).toHaveBeenCalledTimes(messageIds.length);
  expect(postDiscordMessage).toHaveBeenCalledTimes(messageIds.length);
  expect(addDiscordReaction).toHaveBeenCalledTimes(messageIds.length * 2);
  expect(removeDiscordReaction).toHaveBeenCalledTimes(messageIds.length);
  for (const messageId of messageIds) {
    expect(processDiscordBotMessage).toHaveBeenCalledWith('hello', GUILD_ID, {
      channelId: CHANNEL_ID,
      guildId: GUILD_ID,
      userId: AUTHOR_ID,
      messageId,
    });
    expect(postDiscordMessage).toHaveBeenCalledWith(CHANNEL_ID, 'Test reply', {
      messageReference: { message_id: messageId },
    });
    expect(addDiscordReaction).toHaveBeenCalledWith(CHANNEL_ID, messageId, '\u23f3');
    expect(addDiscordReaction).toHaveBeenCalledWith(CHANNEL_ID, messageId, '\u2705');
    expect(removeDiscordReaction).toHaveBeenCalledWith(CHANNEL_ID, messageId, '\u23f3');
  }
}

describe('Discord forwarded message admission', () => {
  const acceptedUntil = new Map<string, number>();
  const afterCallbacks: Array<() => unknown> = [];
  const previousSecretRead = globalThis.__kilocodeServerSecretRead;
  let nowMs = 0;

  async function finishBackgroundWork() {
    await Promise.all(afterCallbacks.splice(0).map(callback => callback()));
  }

  beforeEach(() => {
    jest.clearAllMocks();
    acceptedUntil.clear();
    afterCallbacks.length = 0;
    nowMs = 0;
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.mocked(after).mockImplementation(task => {
      afterCallbacks.push(typeof task === 'function' ? task : () => task);
    });
    mockRedisSet.mockReset();
    mockGetRedisClient.mockReset();
    mockGetRedisClient.mockResolvedValue({ set: mockRedisSet });
    mockRedisSet.mockImplementation(async (key, _value, options) => {
      await Promise.resolve();
      const expiresAt = acceptedUntil.get(key);
      if (options.nx && expiresAt !== undefined && expiresAt > nowMs) {
        return null;
      }
      acceptedUntil.set(key, nowMs + options.ex * 1000);
      return 'OK';
    });
    mockGetInstallationByGuildId.mockReset();
    mockGetInstallationByGuildId.mockResolvedValue(discordInstallation());
    jest.mocked(processDiscordBotMessage).mockReset();
    jest.mocked(processDiscordBotMessage).mockResolvedValue({
      response: 'Test reply',
      modelUsed: 'test-model',
      toolCallsMade: [],
      installation: null,
    });
    jest.mocked(addDiscordReaction).mockResolvedValue({ ok: true });
    jest.mocked(removeDiscordReaction).mockResolvedValue({ ok: true });
    jest.mocked(postDiscordMessage).mockResolvedValue({ ok: true, messageId: 'reply' });
    jest.mocked(verifyDiscordRequest).mockResolvedValue(false);
  });

  afterEach(() => {
    globalThis.__kilocodeServerSecretRead = previousSecretRead;
    jest.restoreAllMocks();
  });

  it('processes and replies once for repeated accepted deliveries', async () => {
    const event = makeEvent();
    expect((await deliver(event)).status).toBe(200);
    expect(afterCallbacks).toHaveLength(1);
    expectNoEffects();
    await finishBackgroundWork();

    expect((await deliver(event)).status).toBe(200);
    await finishBackgroundWork();

    expect(after).toHaveBeenCalledTimes(1);
    expectCompletedMessages([MESSAGE_ID]);
    expect(mockRedisSet).toHaveBeenCalledWith(
      `discord:gateway-message:${BOT_ID}:${MESSAGE_ID}`,
      '1',
      { nx: true, ex: 900 }
    );
    expect(verifyDiscordRequest).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'a suspended connection', state: { integration_status: 'suspended' } },
    {
      label: 'a connection carrying a suspension marker',
      state: { integration_status: 'active', suspended_at: new Date().toISOString() },
    },
  ])('leaves $label without a reaction, reply, or session', async ({ state }) => {
    mockGetInstallationByGuildId.mockResolvedValue(discordInstallation(state));

    expect((await deliver(makeEvent())).status).toBe(200);
    await finishBackgroundWork();

    expect(mockGetInstallationByGuildId).toHaveBeenCalledWith(GUILD_ID);
    expectNoEffects();
    expect(console.log).toHaveBeenCalledWith(
      '[DiscordBot:Webhook] Refused gateway message for inactive installation',
      expect.objectContaining({ guildId: GUILD_ID, integrationStatus: state.integration_status })
    );
  });

  it('leaves a message for an unknown installation without effects', async () => {
    mockGetInstallationByGuildId.mockResolvedValue(null);

    expect((await deliver(makeEvent())).status).toBe(200);
    await finishBackgroundWork();

    expectNoEffects();
  });

  it('skips the reply when the bot reports an inactive installation', async () => {
    jest.mocked(processDiscordBotMessage).mockResolvedValueOnce({
      response: '',
      modelUsed: '',
      toolCallsMade: [],
      error: 'installation_not_active',
      installation: discordInstallation(),
    });

    expect((await deliver(makeEvent())).status).toBe(200);
    await finishBackgroundWork();

    expect(addDiscordReaction).toHaveBeenCalledTimes(1);
    expect(addDiscordReaction).toHaveBeenCalledWith(CHANNEL_ID, MESSAGE_ID, '\u23f3');
    expect(postDiscordMessage).not.toHaveBeenCalled();
    // The hourglass is removed, so the message is not left processing forever.
    expect(removeDiscordReaction).toHaveBeenCalledTimes(1);
    expect(removeDiscordReaction).toHaveBeenCalledWith(CHANNEL_ID, MESSAGE_ID, '\u23f3');
  });

  it('retries the hourglass removal once when the bot reports an inactive installation', async () => {
    jest.mocked(processDiscordBotMessage).mockResolvedValueOnce({
      response: '',
      modelUsed: '',
      toolCallsMade: [],
      error: 'installation_not_active',
      installation: discordInstallation(),
    });
    jest
      .mocked(removeDiscordReaction)
      .mockResolvedValueOnce({ ok: false, error: 'rate limited' })
      .mockResolvedValueOnce({ ok: true });

    expect((await deliver(makeEvent())).status).toBe(200);
    await finishBackgroundWork();

    expect(removeDiscordReaction).toHaveBeenCalledTimes(2);
    expect(removeDiscordReaction).toHaveBeenCalledWith(CHANNEL_ID, MESSAGE_ID, '\u23f3');
    expect(console.error).not.toHaveBeenCalled();
  });

  it('reports the hourglass that stayed when the retry also fails', async () => {
    jest.mocked(processDiscordBotMessage).mockResolvedValueOnce({
      response: '',
      modelUsed: '',
      toolCallsMade: [],
      error: 'installation_not_active',
      installation: discordInstallation(),
    });
    jest.mocked(removeDiscordReaction).mockResolvedValue({ ok: false, error: 'rate limited' });

    expect((await deliver(makeEvent())).status).toBe(200);
    await finishBackgroundWork();

    expect(removeDiscordReaction).toHaveBeenCalledTimes(2);
    // Nothing replaces the hourglass, so the failed removal is the operator's
    // only record of it.
    expect(console.error).toHaveBeenCalledWith(
      '[DiscordBot:Webhook] Failed to remove processing reaction',
      { guildId: GUILD_ID, messageId: MESSAGE_ID, error: 'rate limited' }
    );
  });

  it('processes concurrent deliveries of one message only once', async () => {
    const responses = await Promise.all(Array.from({ length: 8 }, () => deliver(makeEvent())));
    expect(responses.map(response => response.status)).toEqual(Array(8).fill(200));
    expect(afterCallbacks).toHaveLength(1);
    expectNoEffects();

    await finishBackgroundWork();

    expectCompletedMessages([MESSAGE_ID]);
  });

  it('processes distinct message ids independently', async () => {
    const secondId = '666666666666666666';
    const responses = await Promise.all([
      deliver(makeEvent()),
      deliver(makeEvent({ id: secondId })),
    ]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    expect(afterCallbacks).toHaveLength(2);

    await finishBackgroundWork();

    expectCompletedMessages([MESSAGE_ID, secondId]);
  });

  it('scopes accepted messages by bot identity', async () => {
    const secondBotId = '777777777777777777';
    const responses = await Promise.all([
      deliver(makeEvent()),
      deliver(
        makeEvent(
          { content: `<@${secondBotId}> hello`, mentions: [{ id: secondBotId }] },
          secondBotId
        )
      ),
    ]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);

    await finishBackgroundWork();

    expectCompletedMessages([MESSAGE_ID, MESSAGE_ID]);
    expect(acceptedUntil.size).toBe(2);
  });

  it('accepts another delivery only after the 900-second window expires', async () => {
    expect((await deliver(makeEvent())).status).toBe(200);
    await finishBackgroundWork();

    nowMs = 899_999;
    expect((await deliver(makeEvent())).status).toBe(200);
    await finishBackgroundWork();
    expectCompletedMessages([MESSAGE_ID]);

    nowMs = 900_000;
    expect((await deliver(makeEvent())).status).toBe(200);
    await finishBackgroundWork();
    expectCompletedMessages([MESSAGE_ID, MESSAGE_ID]);
  });

  it('returns unavailable without scheduling work when admission fails', async () => {
    mockRedisSet.mockRejectedValueOnce(new Error('Store detail must remain private'));

    const response = await deliver(makeEvent());
    await finishBackgroundWork();

    expect(response.status).toBe(503);
    expect(after).not.toHaveBeenCalled();
    expectNoEffects();
    expect(console.error).toHaveBeenCalledWith(
      '[DiscordBot:Webhook] Message admission unavailable'
    );
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it('accepts the selected bot token without falling back to the env token', async () => {
    installServerSecretRead(async () => 'selected-bot-token');

    expect((await deliver(makeEvent())).status).toBe(401);
    expect(mockGetRedisClient).not.toHaveBeenCalled();
    expectNoAdmission();

    expect((await deliver(makeEvent(), 'selected-bot-token')).status).toBe(200);
    await finishBackgroundWork();
    expectCompletedMessages([MESSAGE_ID]);
  });

  it('does not start credential acquisition for an already-disconnected request', async () => {
    const readSecret = jest.fn(async () => 'test-bot-token');
    installServerSecretRead(readSecret);

    expect((await deliver(makeEvent(), 'test-bot-token', AbortSignal.abort())).status).toBe(503);
    expect(readSecret).not.toHaveBeenCalled();
    expect(mockGetRedisClient).not.toHaveBeenCalled();
    expectNoAdmission();
  });

  describe.each(['bot token', 'Redis client'] as const)('%s acquisition', lookup => {
    it('returns a retryable 503 on failure and admits a successful retry once', async () => {
      const failure = new Error('Credential detail must remain private');
      if (lookup === 'bot token') {
        installServerSecretRead(
          jest.fn().mockRejectedValueOnce(failure).mockResolvedValue('test-bot-token')
        );
      } else {
        mockGetRedisClient.mockRejectedValueOnce(failure);
      }

      const response = await deliver(makeEvent());
      expect(response.status).toBe(503);
      await expect(response.text()).resolves.toBe('Service unavailable');
      expect(console.error).toHaveBeenCalledWith(
        '[DiscordBot:Webhook] Message admission unavailable'
      );
      expectNoAdmission();

      expect((await deliver(makeEvent())).status).toBe(200);
      expect((await deliver(makeEvent())).status).toBe(200);
      expect(after).toHaveBeenCalledTimes(1);
      await finishBackgroundWork();
      expectCompletedMessages([MESSAGE_ID]);
    });

    it.each(['credential timeout', 'client disconnect'] as const)(
      'returns 503 on %s without waiting for or admitting a late read',
      async cause => {
        const client = new AbortController();
        const timeout = new AbortController();
        const timer = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
        const { started, release } = pauseCredentialLookup(lookup);

        const response = deliver(makeEvent(), 'test-bot-token', client.signal);
        await started;
        expect(timer.mock.calls).toEqual([[2_000]]);
        (cause === 'credential timeout' ? timeout : client).abort();

        expect((await response).status).toBe(503);
        release();
        await nextTurn();
        if (lookup === 'bot token') expect(mockGetRedisClient).not.toHaveBeenCalled();
        expectNoAdmission();
      }
    );

    it('refuses late credentials before the timeout event is delivered', async () => {
      jest.spyOn(AbortSignal, 'timeout').mockReturnValue(new AbortController().signal);
      const clock = jest.spyOn(performance, 'now').mockReturnValue(1_000);
      const { started, release } = pauseCredentialLookup(lookup);

      const response = deliver(makeEvent());
      await started;
      clock.mockReturnValue(3_000);
      release();

      expect((await response).status).toBe(503);
      if (lookup === 'bot token') expect(mockGetRedisClient).not.toHaveBeenCalled();
      expectNoAdmission();
    });
  });

  it('retains acceptance when background processing fails', async () => {
    jest
      .mocked(processDiscordBotMessage)
      .mockRejectedValueOnce(new Error('Processing unavailable'));
    expect((await deliver(makeEvent())).status).toBe(200);

    await expect(finishBackgroundWork()).rejects.toThrow('Processing unavailable');
    expect((await deliver(makeEvent())).status).toBe(200);
    await finishBackgroundWork();

    expect(after).toHaveBeenCalledTimes(1);
    expect(processDiscordBotMessage).toHaveBeenCalledTimes(1);
    expect(addDiscordReaction).toHaveBeenCalledTimes(1);
    expect(addDiscordReaction).toHaveBeenCalledWith(CHANNEL_ID, MESSAGE_ID, '\u23f3');
    expect(removeDiscordReaction).not.toHaveBeenCalled();
    expect(postDiscordMessage).not.toHaveBeenCalled();
    expect(acceptedUntil.size).toBe(1);
  });

  it.each<[string, ForwardedGatewayEvent]>([
    ['bot author', makeEvent({ author: { id: AUTHOR_ID, username: 'test-bot', bot: true } })],
    ['missing bot identity', makeEvent({}, null)],
    ['absent mentions', makeEvent({ mentions: undefined })],
    ['another mention', makeEvent({ mentions: [{ id: '888888888888888888' }] })],
    ['empty remaining text', makeEvent({ content: ` <@${BOT_ID}>  ` })],
    ['nickname mention only', makeEvent({ content: `<@!${BOT_ID}>` })],
  ])('ignores %s without admission or background work', async (_name, event) => {
    expect((await deliver(event)).status).toBe(200);
    await finishBackgroundWork();

    expect(mockRedisSet).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
    expectNoEffects();
  });

  it.each(['incorrect-token', 'x'.repeat('test-bot-token'.length)])(
    'rejects an incorrect forwarded token before admission',
    async token => {
      expect((await deliver(makeEvent(), token)).status).toBe(401);
      expect(mockRedisSet).not.toHaveBeenCalled();
      expect(after).not.toHaveBeenCalled();
      expect(verifyDiscordRequest).not.toHaveBeenCalled();
      expectNoEffects();
    }
  );

  it.each<[string, unknown]>([
    ['missing guild', makeEvent({ guild_id: '' })],
    ['malformed message id', makeEvent({ id: 'invalid-id' })],
    ['invalid shape', { type: 'GATEWAY_MESSAGE_CREATE' }],
  ])('rejects %s before admission', async (_name, event) => {
    expect((await deliver(event)).status).toBe(400);
    expect(mockRedisSet).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
    expectNoEffects();
  });

  it('rejects malformed forwarded JSON before admission', async () => {
    const response = await POST(
      new NextRequest('http://localhost/discord/webhook', {
        method: 'POST',
        headers: { 'x-discord-gateway-token': 'test-bot-token' },
        body: '{',
      })
    );

    expect(response.status).toBe(400);
    expect(mockRedisSet).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
    expectNoEffects();
  });

  it('uses signature verification when a forwarded token is absent', async () => {
    const body = JSON.stringify({ type: 1 });
    const response = await POST(
      new NextRequest('http://localhost/discord/webhook', { method: 'POST', body })
    );

    expect(response.status).toBe(401);
    expect(verifyDiscordRequest).toHaveBeenCalledWith(body, null, null, 'test-public-key');
    expect(mockRedisSet).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
    expectNoEffects();
  });

  it('responds to a verified interaction without message admission', async () => {
    jest.mocked(verifyDiscordRequest).mockResolvedValueOnce(true);
    const body = JSON.stringify({ type: 1 });
    const response = await POST(
      new NextRequest('http://localhost/discord/webhook', {
        method: 'POST',
        headers: { 'x-signature-ed25519': 'test-signature', 'x-signature-timestamp': '1' },
        body,
      })
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ type: 1 });
    expect(verifyDiscordRequest).toHaveBeenCalledWith(
      body,
      'test-signature',
      '1',
      'test-public-key'
    );
    expect(mockRedisSet).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
    expectNoEffects();
  });
});
