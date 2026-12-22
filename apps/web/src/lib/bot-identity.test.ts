import { botIdentityRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import {
  BotIdentityPurgeError,
  consumeLinkAccountContext,
  createLinkAccountToken,
  linkKiloUser,
  purgeKiloUserLinks,
  verifyLinkToken,
} from './bot-identity';

const thread = {
  _type: 'chat:Thread',
  adapterName: 'github',
  channelId: 'repo',
  id: 'thread',
  isDM: false,
};
const message = {
  _type: 'chat:Message',
  attachments: [],
  author: {
    userId: 'github-user',
    userName: 'user',
    fullName: 'User',
    isBot: false,
    isMe: false,
  },
  formatted: null,
  id: 'message',
  metadata: { dateSent: '2026-09-08T00:00:00.000Z', edited: false },
  raw: null,
  text: 'link',
  threadId: 'thread',
};

const identity = { platform: 'slack' as const, teamId: 'team-fixture', userId: 'member-fixture' };
const targetKiloUserId = 'kilo-user-fixture';
const otherKiloUserId = 'other-kilo-user-fixture';

function createPurgeState(initialLinks: readonly (readonly [string, string])[]) {
  const rawPrefix = 'chat-sdk:cache:';
  const values = new Map(initialLinks);
  const rawKeys = new Map([...values].map(([key, value]) => [`${rawPrefix}${key}`, value]));
  return {
    values,
    rawKeys,
    state: {
      get: jest.fn(async (key: string) => values.get(key) ?? null),
      set: jest.fn(async () => {}),
      delete: jest.fn(async () => {}),
      getClient: async () => ({
        async *scanIterator({ MATCH }: { MATCH: string }) {
          const prefix = MATCH.slice(0, -1);
          for (const key of rawKeys.keys()) {
            if (key.startsWith(prefix)) yield key;
          }
        },
        async del(keys: string[]) {
          for (const key of keys) rawKeys.delete(key);
        },
      }),
    },
  };
}

test('stores a positive bounded TTL with each bot identity link', async () => {
  const state = { set: jest.fn(async () => {}) };
  await linkKiloUser(state as never, identity, targetKiloUserId);
  expect(state.set).toHaveBeenCalledWith(
    botIdentityRedisKey(identity.platform, identity.teamId, identity.userId),
    targetKiloUserId,
    90 * 24 * 60 * 60 * 1000
  );
});

test('purges only identity mappings for the deleted Kilo user', async () => {
  const targetKey = botIdentityRedisKey('slack', 'team-fixture', 'member-a');
  const targetInAnotherTeam = botIdentityRedisKey('slack', 'team-other', 'member-b');
  const targetOnAnotherPlatform = botIdentityRedisKey('discord', 'team-fixture', 'member-c');
  const otherUserKey = botIdentityRedisKey('slack', 'team-fixture', 'member-d');
  const { rawKeys, state } = createPurgeState([
    [targetKey, targetKiloUserId],
    [targetInAnotherTeam, targetKiloUserId],
    [targetOnAnotherPlatform, targetKiloUserId],
    [otherUserKey, otherKiloUserId],
  ]);
  const unrelatedCacheKey = 'chat-sdk:cache:other-cache:fixture';
  const lookalikeKey = `chat-sdk:cache:lock:${targetKey}`;
  rawKeys.set(unrelatedCacheKey, targetKiloUserId);
  rawKeys.set(lookalikeKey, targetKiloUserId);

  await expect(purgeKiloUserLinks(state as never, targetKiloUserId)).resolves.toBe(3);
  expect([...rawKeys.keys()].sort()).toEqual(
    [`chat-sdk:cache:${otherUserKey}`, unrelatedCacheKey, lookalikeKey].sort()
  );
  expect(state.get).toHaveBeenCalledWith(targetKey);
  expect(state.get).toHaveBeenCalledWith(otherUserKey);
});

test('returns zero when the state adapter has no Redis client', async () => {
  const state = {
    get: jest.fn(async () => null),
    set: jest.fn(async () => {}),
    delete: jest.fn(async () => {}),
  };
  await expect(purgeKiloUserLinks(state as never, targetKiloUserId)).resolves.toBe(0);
});

test('surfaces a fixed purge error without identity data', async () => {
  const canary = `${identity.platform}:${identity.teamId}:${identity.userId}:${targetKiloUserId}`;
  const state = {
    get: jest.fn(async () => {
      throw new Error(`redis failed for ${canary}`);
    }),
    getClient: async () => ({
      async *scanIterator() {
        yield `chat-sdk:cache:${botIdentityRedisKey(
          identity.platform,
          identity.teamId,
          identity.userId
        )}`;
      },
      async del() {},
    }),
  };

  let caught: unknown;
  try {
    await purgeKiloUserLinks(state as never, targetKiloUserId);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(BotIdentityPurgeError);
  expect((caught as BotIdentityPurgeError).code).toBe('bot_identity_purge_failed');
  expect(String(caught)).not.toContain(canary);
  expect(String(caught)).not.toContain(targetKiloUserId);
});

test.each(['standard', 'lite'] as const)(
  'preserves %s app identity through signed link token verification and replay protection',
  async githubAppType => {
    const values = new Map<string, unknown>();
    const state = {
      set: async (key: string, value: unknown) => {
        values.set(key, value);
      },
      get: async (key: string) => values.get(key),
      setIfNotExists: async (key: string, value: unknown) => {
        if (values.has(key)) return false;
        values.set(key, value);
        return true;
      },
    };
    const token = await createLinkAccountToken({
      identity: { platform: 'github', teamId: '777', userId: 'github-user', githubAppType },
      thread: thread as never,
      message: message as never,
      state: state as never,
    });
    const verified = await verifyLinkToken(state as never, token);
    expect(verified?.identity).toEqual({
      platform: 'github',
      teamId: '777',
      userId: 'github-user',
      githubAppType,
    });
    if (!verified) throw new Error('Expected verified link token');
    await expect(consumeLinkAccountContext(state as never, verified.contextKey)).resolves.toBe(
      true
    );
    await expect(consumeLinkAccountContext(state as never, verified.contextKey)).resolves.toBe(
      false
    );
  }
);
