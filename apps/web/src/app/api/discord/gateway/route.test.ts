import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { NextRequest } from 'next/server';
import { Client, Events, GatewayIntentBits } from 'discord.js';
import type * as DiscordJS from 'discord.js';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/constants', () => ({ APP_URL: 'http://localhost:3000' }));
jest.mock('discord.js', () => ({
  ...jest.requireActual<typeof DiscordJS>('discord.js'),
  Client: jest.fn(),
}));

let mockListenerId: string | undefined;
const mockOwnerRead = jest.fn(async () =>
  mockListenerId ? [{ listener_id: mockListenerId }] : []
);
const mockClaim = jest.fn(async () => undefined);
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  sql: jest.fn(),
  db: {
    insert: () => ({
      values: (values: { listener_id: string }) => ({
        onConflictDoUpdate: async () => {
          await mockClaim();
          mockListenerId = values.listener_id;
        },
      }),
    }),
    select: () => ({ from: () => ({ where: () => ({ limit: mockOwnerRead }) }) }),
  },
}));

type FixtureClient = EventEmitter & {
  login: jest.Mock<Promise<string>, [string]>;
  destroy: jest.Mock<Promise<void>, []>;
};

const botId = '111111111111111111';
function packet(id = '555555555555555555') {
  return {
    t: 'MESSAGE_CREATE',
    d: {
      id,
      channel_id: '222222222222222222',
      guild_id: '333333333333333333',
      author: { id: '444444444444444444', username: 'fixture' },
      content: `<@${botId}> hello`,
      mentions: [{ id: botId }],
    },
  };
}

async function until(condition: () => boolean) {
  const deadline = performance.now() + 5_000;
  while (!condition()) {
    if (performance.now() >= deadline) throw new Error('Fixture condition did not complete');
    await setImmediate();
  }
}

const clients: FixtureClient[] = [];
const requests: Array<Promise<Response>> = [];
const fetchMock = jest.fn<Promise<Response>, Parameters<typeof fetch>>();
const originalFetch = global.fetch;
const originalSecretReader = globalThis.__kilocodeServerSecretRead;

async function startListener() {
  const previousClientCount = clients.length;
  const previousOwner = mockListenerId;
  const request = GET(
    new NextRequest('http://localhost:3000/api/discord/gateway', {
      headers: { authorization: 'Bearer fixture-cron' },
    })
  );
  requests.push(request);
  await until(() => clients.length > previousClientCount);
  const client = clients[previousClientCount];
  client.emit(Events.ClientReady, { user: { id: botId } });
  await until(() => mockListenerId !== previousOwner);
  await setImmediate();
  return { client, request };
}

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    CRON_SECRET: 'fixture-cron',
    DISCORD_BOT_TOKEN: 'fixture-bot',
  });
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'performance'] });
  mockListenerId = undefined;
  mockOwnerRead.mockImplementation(async () =>
    mockListenerId ? [{ listener_id: mockListenerId }] : []
  );
  mockClaim.mockResolvedValue(undefined);
  clients.length = 0;
  requests.length = 0;
  jest.mocked(Client).mockImplementation(() => {
    const client = Object.assign(new EventEmitter(), {
      login: jest.fn<Promise<string>, [string]>().mockResolvedValue('fixture-bot'),
      destroy: jest.fn(async () => undefined),
    });
    clients.push(client);
    return client as unknown as Client;
  });
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
  global.fetch = fetchMock;
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  globalThis.__kilocodeServerSecretRead = originalSecretReader;
  mockListenerId = undefined;
  mockOwnerRead.mockImplementation(async () => []);
  await jest.advanceTimersByTimeAsync(10_000);
  await jest.advanceTimersByTimeAsync(770_000);
  await Promise.all(requests);
  jest.useRealTimers();
  global.fetch = originalFetch;
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

describe('Discord gateway cron authorization', () => {
  it.each(['fixture-cron', undefined] as const)(
    'rejects invalid authorization with secret %p',
    async secret => {
      if (secret === undefined) delete process.env.CRON_SECRET;
      else process.env.CRON_SECRET = secret;

      const response = await GET(
        new NextRequest('http://localhost:3000/api/discord/gateway', {
          headers: { authorization: 'Bearer fixture-wrong' },
        })
      );

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'Unauthorized' });
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(Client).not.toHaveBeenCalled();
      expect(mockClaim).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it('returns a retryable 503 when CRON_SECRET cannot be read from STS', async () => {
    installServerSecretRead(Object.assign(async () => '', { fromSts: () => true }));

    const response = await GET(
      new NextRequest('http://localhost:3000/api/discord/gateway', {
        headers: { authorization: 'Bearer fixture-cron' },
      })
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('30');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(Client).not.toHaveBeenCalled();
    expect(mockClaim).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('Discord gateway delivery', () => {
  it('subscribes only to guild messages and disables unused manager caches', async () => {
    await startListener();
    const options = jest.mocked(Client).mock.calls[0][0];

    expect(options.intents).toEqual([GatewayIntentBits.GuildMessages]);
    expect(options.makeCache).toEqual(expect.any(Function));

    const managers = [
      'ApplicationCommandManager',
      'ApplicationEmojiManager',
      'AutoModerationRuleManager',
      'BaseGuildEmojiManager',
      'DMMessageManager',
      'EntitlementManager',
      'GuildBanManager',
      'GuildEmojiManager',
      'GuildForumThreadManager',
      'GuildInviteManager',
      'GuildMemberManager',
      'GuildMessageManager',
      'GuildScheduledEventManager',
      'GuildStickerManager',
      'GuildTextThreadManager',
      'MessageManager',
      'PresenceManager',
      'ReactionManager',
      'ReactionUserManager',
      'StageInstanceManager',
      'ThreadManager',
      'ThreadMemberManager',
      'UserManager',
      'VoiceStateManager',
    ];

    for (const name of managers) {
      const Manager = { [name]: class {} }[name]!;
      const cache = (
        options.makeCache as unknown as (
          managerType: unknown,
          holds: unknown,
          manager: unknown
        ) => { maxSize?: number }
      )(Manager, undefined, Manager);
      expect({
        manager: name,
        maxSize: cache.maxSize,
      }).toEqual({
        manager: name,
        maxSize: 0,
      });
    }
  });

  it('skips the guild readiness wait when the guilds intent is disabled', async () => {
    await startListener();
    const options = jest.mocked(Client).mock.calls[0][0];

    expect(options.intents).not.toContain(GatewayIntentBits.Guilds);
    expect(options.waitGuildTimeout).toBe(0);
  });

  it('uses the same selected credential for login and forwarding', async () => {
    const selectedToken = 'fixture-selected-bot';
    installServerSecretRead(
      Object.assign(
        async (name: string, env: string) => (name === 'DISCORD_BOT_TOKEN' ? selectedToken : env),
        { fromSts: (name: string) => name === 'DISCORD_BOT_TOKEN' }
      )
    );

    const { client } = await startListener();
    expect(client.login).toHaveBeenCalledWith(selectedToken);
    client.emit('raw', packet());
    await until(() => fetchMock.mock.calls.length === 1);
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('x-discord-gateway-token')).toBe(
      selectedToken
    );
  });

  it.each(['missing', 'denied', 'malformed'])('refuses a selected %s token', async reason => {
    installServerSecretRead(
      Object.assign(
        async (name: string, env: string) => {
          if (name === 'DISCORD_BOT_TOKEN') {
            if (reason === 'malformed') return 'fixture-selected-bot\r\ninvalid';
            throw new Error(`fixture ${reason}`);
          }
          return env;
        },
        { fromSts: (name: string) => name === 'DISCORD_BOT_TOKEN' }
      )
    );
    const response = await GET(
      new NextRequest('http://localhost:3000/api/discord/gateway', {
        headers: { authorization: 'Bearer fixture-cron' },
      })
    );
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: 'Discord Gateway credentials unavailable',
    });
    expect(Client).not.toHaveBeenCalled();
    expect(mockClaim).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reserves bounded forwarding capacity', async () => {
    const { client } = await startListener();
    const pending: Array<PromiseWithResolvers<Response>> = [];
    fetchMock.mockImplementation((_url, init) => {
      const result = Promise.withResolvers<Response>();
      pending.push(result);
      init?.signal?.addEventListener('abort', () => result.reject(init.signal?.reason), {
        once: true,
      });
      return result.promise;
    });
    for (let i = 0; i < 20; i++)
      client.emit('raw', packet(String(BigInt('555555555555555555') + BigInt(i))));
    await until(() => fetchMock.mock.calls.length === 8);
    expect(mockOwnerRead).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledTimes(1);
    pending[0].resolve(new Response(null));
    await setImmediate();
    client.emit('raw', packet('666666666666666666'));
    await until(() => fetchMock.mock.calls.length === 9);
    for (const result of pending) result.resolve(new Response(null));
    await setImmediate();
    expect(fetchMock).toHaveBeenCalledTimes(9);
  });

  it('forwards multiple messages without additional ownership reads', async () => {
    const { client } = await startListener();
    for (let i = 0; i < 5; i++)
      client.emit('raw', packet(String(BigInt('555555555555555555') + BigInt(i))));
    await until(() => fetchMock.mock.calls.length === 5);
    expect(mockOwnerRead).not.toHaveBeenCalled();
  });

  it('hands off listener ownership on the next heartbeat', async () => {
    const first = await startListener();
    const second = await startListener();
    first.client.emit('raw', packet());
    await until(() => fetchMock.mock.calls.length === 1);
    expect(first.client.destroy).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(10_000);
    await setImmediate();
    expect(first.client.destroy).toHaveBeenCalledTimes(1);
    expect(second.client.destroy).not.toHaveBeenCalled();

    first.client.emit('raw', packet('666666666666666666'));
    await setImmediate();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    second.client.emit('raw', packet('777777777777777777'));
    await until(() => fetchMock.mock.calls.length === 2);
  });

  it('keeps forwarding during a transient heartbeat read failure and recovers', async () => {
    const { client } = await startListener();
    mockOwnerRead.mockRejectedValue(new Error('Fixture unavailable'));
    await jest.advanceTimersByTimeAsync(10_000);
    await until(() => mockOwnerRead.mock.calls.length === 3);
    await setImmediate();
    expect(console.error).toHaveBeenCalledWith('[DiscordGateway] Heartbeat check failed', {
      listenerId: expect.any(String),
      error: {
        name: 'Error',
        message: 'Fixture unavailable',
        stack: expect.any(String),
      },
    });
    expect(mockOwnerRead).toHaveBeenCalledTimes(3);
    expect(client.destroy).not.toHaveBeenCalled();

    client.emit('raw', packet());
    await until(() => fetchMock.mock.calls.length === 1);
    expect(mockOwnerRead).toHaveBeenCalledTimes(3);

    mockOwnerRead.mockImplementation(async () =>
      mockListenerId ? [{ listener_id: mockListenerId }] : []
    );
    await jest.advanceTimersByTimeAsync(10_000);
    await setImmediate();
    expect(mockOwnerRead).toHaveBeenCalledTimes(4);
    expect(client.destroy).not.toHaveBeenCalled();
    client.emit('raw', packet('666666666666666666'));
    await until(() => fetchMock.mock.calls.length === 2);
  });

  it.each([503, 429])('recovers temporary HTTP status %s', async status => {
    const { client } = await startListener();
    fetchMock.mockResolvedValueOnce(new Response(null, { status }));
    client.emit('raw', packet());
    await until(() => fetchMock.mock.calls.length === 2);
    expect(mockOwnerRead).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls[0][1]?.body).toBe(fetchMock.mock.calls[1][1]?.body);
    expect(fetchMock.mock.calls[0][1]?.signal).toBe(fetchMock.mock.calls[1][1]?.signal);
  });

  it('bounds HTTP recovery attempts', async () => {
    const { client } = await startListener();
    fetchMock.mockImplementation(async () => new Response(null, { status: 503 }));
    client.emit('raw', packet());
    await until(() => jest.mocked(console.error).mock.calls.length > 0);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(mockOwnerRead).not.toHaveBeenCalled();
    expect(client.destroy).not.toHaveBeenCalled();
  });

  it('applies the forwarding deadline', async () => {
    const { client } = await startListener();
    const deadline = new AbortController();
    jest.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
    const finished = Promise.withResolvers<void>();
    fetchMock.mockImplementation((_url, init) => {
      const result = Promise.withResolvers<Response>();
      init?.signal?.addEventListener(
        'abort',
        () => {
          result.reject(init.signal?.reason);
          finished.resolve();
        },
        { once: true }
      );
      return result.promise;
    });
    client.emit('raw', packet());
    await until(() => fetchMock.mock.calls.length === 1);
    expect(AbortSignal.timeout).toHaveBeenCalledWith(10_000);
    deadline.abort(new DOMException('Fixture deadline', 'TimeoutError'));
    await finished.promise;
    await setImmediate();
    fetchMock.mockResolvedValue(new Response(null));
    client.emit('raw', packet('666666666666666666'));
    await until(() => fetchMock.mock.calls.length === 2);
  });

  it('aborts in-flight forwarding when heartbeat finds ownership expired', async () => {
    const { client, request } = await startListener();
    let signal: AbortSignal | null | undefined;
    fetchMock.mockImplementation((_url, init) => {
      signal = init?.signal;
      const result = Promise.withResolvers<Response>();
      signal?.addEventListener('abort', () => result.reject(signal?.reason), { once: true });
      return result.promise;
    });
    client.emit('raw', packet());
    await until(() => fetchMock.mock.calls.length === 1);
    mockListenerId = undefined;

    await jest.advanceTimersByTimeAsync(10_000);
    await setImmediate();
    expect(client.destroy).toHaveBeenCalledTimes(1);
    expect(signal?.aborted).toBe(true);
    await request;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('cancels a retry delay when heartbeat finds ownership expired', async () => {
    const { client, request } = await startListener();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    client.emit('raw', packet());
    await until(() => fetchMock.mock.calls.length === 1);
    await setImmediate();
    mockListenerId = undefined;

    await jest.advanceTimersByTimeAsync(10_000);
    await setImmediate();
    expect(client.destroy).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await request;
  });

  it('selects processable messages', async () => {
    const { client } = await startListener();
    client.emit('raw', { ...packet(), t: 'MESSAGE_UPDATE' });
    client.emit('raw', { t: 'MESSAGE_CREATE', d: { ...packet().d, mentions: [] } });
    client.emit('raw', { t: 'MESSAGE_CREATE', d: { ...packet().d, guild_id: undefined } });
    client.emit('raw', { t: 'MESSAGE_CREATE', d: { ...packet().d, content: `<@${botId}>` } });
    client.emit('raw', {
      t: 'MESSAGE_CREATE',
      d: { ...packet().d, author: { ...packet().d.author, bot: true } },
    });
    client.emit('raw', packet());
    await until(() => fetchMock.mock.calls.length === 1);
    expect(mockOwnerRead).not.toHaveBeenCalled();
  });

  it('attributes webhook forwarding failures with event context', async () => {
    const { client } = await startListener();
    fetchMock.mockRejectedValueOnce(new Error('Fixture forward failed'));
    client.emit('raw', packet());
    await until(() => jest.mocked(console.error).mock.calls.length > 0);
    expect(console.error).toHaveBeenCalledWith('[DiscordGateway] Error forwarding event', {
      listenerId: expect.any(String),
      eventId: '555555555555555555',
      error: {
        name: 'Error',
        message: 'Fixture forward failed',
        stack: expect.any(String),
      },
    });
    expect(client.destroy).not.toHaveBeenCalled();
  });

  it('attributes Discord client errors with listener context', async () => {
    const { client } = await startListener();
    client.emit(Events.Error, new Error('Fixture client error'));
    expect(console.error).toHaveBeenCalledWith('[DiscordGateway] Client error', {
      listenerId: expect.any(String),
      error: {
        name: 'Error',
        message: 'Fixture client error',
        stack: expect.any(String),
      },
    });
  });

  it('stops serializing cyclic error causes', async () => {
    const { client } = await startListener();
    const error = new Error('Fixture cyclic error');
    error.cause = error;
    client.emit(Events.Error, error);
    expect(console.error).toHaveBeenCalledWith('[DiscordGateway] Client error', {
      listenerId: expect.any(String),
      error: {
        name: 'Error',
        message: 'Fixture cyclic error',
        stack: expect.any(String),
      },
    });
  });

  it('bounds serialized error cause depth', async () => {
    const { client } = await startListener();
    let error: Error = new Error('cause-6');
    for (let depth = 5; depth >= 0; depth--) {
      error = new Error(`cause-${depth}`, { cause: error });
    }
    client.emit(Events.Error, error);
    expect(console.error).toHaveBeenCalledWith('[DiscordGateway] Client error', {
      listenerId: expect.any(String),
      error: {
        name: 'Error',
        message: 'cause-0',
        stack: expect.any(String),
        cause: {
          name: 'Error',
          message: 'cause-1',
          stack: expect.any(String),
          cause: {
            name: 'Error',
            message: 'cause-2',
            stack: expect.any(String),
            cause: {
              name: 'Error',
              message: 'cause-3',
              stack: expect.any(String),
              cause: {
                name: 'Error',
                message: 'cause-4',
                stack: expect.any(String),
                cause: {
                  name: 'Error',
                  message: 'cause-5',
                  stack: expect.any(String),
                },
              },
            },
          },
        },
      },
    });
  });

  it('finishes a failed login', async () => {
    jest.mocked(Client).mockImplementationOnce(() => {
      const client = Object.assign(new EventEmitter(), {
        login: jest
          .fn<Promise<string>, [string]>()
          .mockRejectedValue(new Error('Fixture login failed')),
        destroy: jest.fn(async () => undefined),
      });
      clients.push(client);
      return client as unknown as Client;
    });
    const response = await GET(
      new NextRequest('http://localhost:3000/api/discord/gateway', {
        headers: { authorization: 'Bearer fixture-cron' },
      })
    );
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'Discord Gateway listener failed' });
    expect(console.error).toHaveBeenCalledWith('[DiscordGateway] Gateway listener failed', {
      listenerId: expect.any(String),
      error: {
        name: 'Error',
        message: 'Discord Gateway login failed',
        stack: expect.any(String),
        cause: {
          name: 'Error',
          message: 'Fixture login failed',
          stack: expect.any(String),
        },
      },
    });
    expect(clients[0].destroy).toHaveBeenCalledTimes(1);
    expect(mockListenerId).toBeUndefined();
  });
});
