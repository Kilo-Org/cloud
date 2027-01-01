import { botIdentityRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import {
  backfillKiloUserLinkTtls,
  BotIdentityPurgeError,
  consumeLinkAccountContext,
  createLinkAccountToken,
  linkKiloUser,
  purgeKiloUserLinks,
  purgeKiloUserLinksForUsers,
  resolveKiloUserId,
  unlinkTeamKiloUsers,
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
        async mGet(keys: string[]) {
          return keys.map(key => rawKeys.get(key) ?? null);
        },
        async eval(
          _script: string,
          { keys, arguments: expected }: { keys: string[]; arguments: string[] }
        ) {
          let deleted = 0;
          for (let index = 0; index < keys.length; index += 1) {
            const rawKey = keys[index]!;
            if (rawKeys.get(rawKey) !== expected[index]) continue;
            rawKeys.delete(rawKey);
            values.delete(rawKey.slice(rawPrefix.length));
            deleted += 1;
          }
          return deleted;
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

test('purges links for every user in a batch with one scan', async () => {
  const firstKey = botIdentityRedisKey('slack', 'team-fixture', 'member-a');
  const secondKey = botIdentityRedisKey('slack', 'team-fixture', 'member-b');
  const untouchedKey = botIdentityRedisKey('slack', 'team-fixture', 'member-c');
  const { rawKeys, state } = createPurgeState([
    [firstKey, targetKiloUserId],
    [secondKey, otherKiloUserId],
    [untouchedKey, 'third-kilo-user-fixture'],
  ]);

  await expect(
    purgeKiloUserLinksForUsers(state as never, [targetKiloUserId, otherKiloUserId])
  ).resolves.toBe(2);
  expect([...rawKeys.keys()]).toEqual([`chat-sdk:cache:${untouchedKey}`]);
});

test('renews the TTL when resolving an existing link', async () => {
  const key = botIdentityRedisKey(identity.platform, identity.teamId, identity.userId);
  const expire = jest.fn(async () => true);
  const state = {
    get: jest.fn(async () => targetKiloUserId),
    set: jest.fn(async () => {}),
    getClient: async () => ({ expire }),
  };

  await expect(resolveKiloUserId(state as never, identity)).resolves.toBe(targetKiloUserId);
  expect(expire).toHaveBeenCalledWith(`chat-sdk:cache:${key}`, 90 * 24 * 60 * 60);
  expect(state.set).not.toHaveBeenCalled();
});

test('throttles repeated TTL renewal for the same link', async () => {
  const throttleIdentity = { ...identity, userId: 'member-throttle-fixture' };
  const key = botIdentityRedisKey(
    throttleIdentity.platform,
    throttleIdentity.teamId,
    throttleIdentity.userId
  );
  const expire = jest.fn(async () => true);
  const getClient = jest.fn(async () => ({ expire }));
  const state = {
    get: jest.fn(async () => targetKiloUserId),
    set: jest.fn(async () => {}),
    getClient,
  };

  await expect(resolveKiloUserId(state as never, throttleIdentity)).resolves.toBe(targetKiloUserId);
  await expect(resolveKiloUserId(state as never, throttleIdentity)).resolves.toBe(targetKiloUserId);
  expect(expire).toHaveBeenCalledTimes(1);
  expect(expire).toHaveBeenCalledWith(`chat-sdk:cache:${key}`, 90 * 24 * 60 * 60);
  expect(getClient).toHaveBeenCalledTimes(1);
  expect(state.set).not.toHaveBeenCalled();
});

test('backfills TTL only for identity links missing an expiry', async () => {
  const targetRawKey = `chat-sdk:cache:${botIdentityRedisKey('slack', 'team-fixture', 'member-a')}`;
  const otherRawKey = `chat-sdk:cache:${botIdentityRedisKey('slack', 'team-fixture', 'member-b')}`;
  const alreadyExpiringRawKey = `chat-sdk:cache:${botIdentityRedisKey('slack', 'team-fixture', 'member-c')}`;
  const expire = jest.fn(async () => true);
  const state = {
    get: jest.fn(),
    set: jest.fn(),
    getClient: async () => ({
      async *scanIterator() {
        yield [targetRawKey, otherRawKey, alreadyExpiringRawKey];
      },
      async ttl(rawKey: string) {
        return rawKey === alreadyExpiringRawKey ? 120 : -1;
      },
      expire,
    }),
  };

  await expect(backfillKiloUserLinkTtls(state as never)).resolves.toEqual({
    processed: 2,
    remaining: false,
  });
  expect(expire).toHaveBeenCalledWith(targetRawKey, 90 * 24 * 60 * 60);
  expect(expire).toHaveBeenCalledWith(otherRawKey, 90 * 24 * 60 * 60);
  expect(expire).not.toHaveBeenCalledWith(alreadyExpiringRawKey, expect.anything());
  expect(state.set).toHaveBeenCalledWith('backfill:bot-identity-ttl:v1', '1', expect.any(Number));
});

test('skips the TTL keyspace scan after completion was recorded', async () => {
  const scanIterator = jest.fn(async function* () {
    yield `chat-sdk:cache:${botIdentityRedisKey('slack', 'team-fixture', 'member-a')}`;
  });
  const state = {
    get: jest.fn(async () => '1'),
    set: jest.fn(async () => {}),
    getClient: async () => ({ scanIterator }),
  };

  await expect(backfillKiloUserLinkTtls(state as never)).resolves.toEqual({
    processed: 0,
    remaining: false,
  });
  expect(scanIterator).not.toHaveBeenCalled();
});

test('persists the backfill cursor and resumes from it after interruption', async () => {
  const page0Key = `chat-sdk:cache:${botIdentityRedisKey('slack', 'team-fixture', 'member-a')}`;
  const page1Key = `chat-sdk:cache:${botIdentityRedisKey('slack', 'team-fixture', 'member-b')}`;
  const values = new Map<string, string>();
  const controller = new AbortController();
  const expire = jest.fn(async () => true);
  const pages: Record<string, { cursor: number; keys: string[] }> = {
    '0': { cursor: 1, keys: [page0Key] },
    '1': { cursor: 0, keys: [page1Key] },
  };
  let abortNextPage = true;
  const scan = jest.fn(async (cursor: string) => {
    const page = pages[cursor];
    if (!page) throw new Error('unexpected cursor');
    if (cursor === '1' && abortNextPage) {
      abortNextPage = false;
      controller.abort();
    }
    return page;
  });
  const state = {
    get: jest.fn(async (key: string) => values.get(key) ?? null),
    set: jest.fn(async (key: string, value: string) => {
      values.set(key, value);
    }),
    delete: jest.fn(async (key: string) => {
      values.delete(key);
    }),
    getClient: async () => ({
      scan,
      async ttl() {
        return -1;
      },
      expire,
    }),
  };

  await expect(
    backfillKiloUserLinkTtls(state as never, { signal: controller.signal })
  ).resolves.toEqual({ processed: 1, remaining: true });
  expect(expire).toHaveBeenCalledTimes(1);
  expect(expire).toHaveBeenCalledWith(page0Key, 90 * 24 * 60 * 60);
  expect(values.get('backfill:bot-identity-ttl:cursor:v1')).toBe('1');
  expect(values.get('backfill:bot-identity-ttl:v1')).toBeUndefined();
  expect(state.set).toHaveBeenCalledWith(
    'backfill:bot-identity-ttl:cursor:v1',
    '1',
    30 * 24 * 60 * 60 * 1000
  );

  await expect(backfillKiloUserLinkTtls(state as never)).resolves.toEqual({
    processed: 1,
    remaining: false,
  });
  expect(scan.mock.calls[2]?.[0]).toBe('1');
  expect(expire).toHaveBeenCalledWith(page1Key, 90 * 24 * 60 * 60);
  expect(values.get('backfill:bot-identity-ttl:v1')).toBe('1');
  expect(values.has('backfill:bot-identity-ttl:cursor:v1')).toBe(false);
});

test('keeps the backfill cursor at the page start when interrupted mid-page', async () => {
  const firstBatchKeys = Array.from(
    { length: 100 },
    (_, index) =>
      `chat-sdk:cache:${botIdentityRedisKey('slack', 'team-fixture', `member-${index}`)}`
  );
  const secondBatchKeys = Array.from(
    { length: 50 },
    (_, index) =>
      `chat-sdk:cache:${botIdentityRedisKey('slack', 'team-fixture', `member-${100 + index}`)}`
  );
  const allKeys = [...firstBatchKeys, ...secondBatchKeys];
  const expiring = new Set<string>();
  const values = new Map<string, string>();
  const controller = new AbortController();
  let expireCalls = 0;
  const expire = jest.fn(async (rawKey: string) => {
    expiring.add(rawKey);
    expireCalls += 1;
    if (expireCalls === 100) controller.abort();
    return true;
  });
  const scan = jest.fn(async (cursor: string) => {
    if (cursor === '0') return { cursor: 1, keys: allKeys };
    if (cursor === '1') return { cursor: 0, keys: [] };
    throw new Error('unexpected cursor');
  });
  const state = {
    get: jest.fn(async (key: string) => values.get(key) ?? null),
    set: jest.fn(async (key: string, value: string) => {
      values.set(key, value);
    }),
    delete: jest.fn(async (key: string) => {
      values.delete(key);
    }),
    getClient: async () => ({
      scan,
      async ttl(rawKey: string) {
        return expiring.has(rawKey) ? 120 : -1;
      },
      expire,
    }),
  };

  await expect(
    backfillKiloUserLinkTtls(state as never, { signal: controller.signal })
  ).resolves.toEqual({ processed: 100, remaining: true });
  expect(values.has('backfill:bot-identity-ttl:cursor:v1')).toBe(false);
  expect(values.has('backfill:bot-identity-ttl:v1')).toBe(false);

  await expect(backfillKiloUserLinkTtls(state as never)).resolves.toEqual({
    processed: 50,
    remaining: false,
  });
  expect(scan.mock.calls[1]?.[0]).toBe('0');
  expect([...expiring].sort()).toEqual([...allKeys].sort());
  expect(values.get('backfill:bot-identity-ttl:v1')).toBe('1');
});

test('persists the last completed cursor when a later page fails', async () => {
  const page0Key = `chat-sdk:cache:${botIdentityRedisKey('slack', 'team-fixture', 'member-a')}`;
  const page1Key = `chat-sdk:cache:${botIdentityRedisKey('slack', 'team-fixture', 'member-b')}`;
  const values = new Map<string, string>();
  let shouldFail = true;
  const scan = jest.fn(async (cursor: string) => {
    if (cursor === '0') return { cursor: '1', keys: [page0Key] };
    if (cursor === '1') {
      if (shouldFail) throw new Error('redis unavailable');
      return { cursor: '0', keys: [page1Key] };
    }
    throw new Error('unexpected cursor');
  });
  const expire = jest.fn(async () => true);
  const state = {
    get: jest.fn(async (key: string) => values.get(key) ?? null),
    set: jest.fn(async (key: string, value: string) => {
      values.set(key, value);
    }),
    delete: jest.fn(async (key: string) => {
      values.delete(key);
    }),
    getClient: async () => ({
      scan,
      async ttl() {
        return -1;
      },
      expire,
    }),
  };

  await expect(backfillKiloUserLinkTtls(state as never)).rejects.toThrow('redis unavailable');
  expect(values.get('backfill:bot-identity-ttl:cursor:v1')).toBe('1');
  expect(values.get('backfill:bot-identity-ttl:v1')).toBeUndefined();
  expect(expire).toHaveBeenCalledTimes(1);
  expect(expire).toHaveBeenCalledWith(page0Key, 90 * 24 * 60 * 60);

  shouldFail = false;
  await expect(backfillKiloUserLinkTtls(state as never)).resolves.toEqual({
    processed: 1,
    remaining: false,
  });
  expect(scan.mock.calls[2]?.[0]).toBe('1');
  expect(expire).toHaveBeenCalledWith(page1Key, 90 * 24 * 60 * 60);
  expect(values.get('backfill:bot-identity-ttl:v1')).toBe('1');
  expect(values.has('backfill:bot-identity-ttl:cursor:v1')).toBe(false);
});

test('does not delete a link re-pointed to another user during purge', async () => {
  const targetKey = botIdentityRedisKey('slack', 'team-fixture', 'member-a');
  const rawKey = `chat-sdk:cache:${targetKey}`;
  let currentRaw = 'raw-target';
  const evaluated: Array<{ keys: string[]; arguments: string[] }> = [];
  const state = {
    get: jest.fn(async () => {
      // Simulate a concurrent re-link after the raw snapshot was read.
      currentRaw = 'raw-other-user';
      return targetKiloUserId;
    }),
    getClient: async () => ({
      async *scanIterator() {
        yield rawKey;
      },
      async mGet() {
        return ['raw-target'];
      },
      async eval(
        _script: string,
        { keys, arguments: expected }: { keys: string[]; arguments: string[] }
      ) {
        evaluated.push({ keys, arguments: expected });
        let deleted = 0;
        for (let index = 0; index < keys.length; index += 1) {
          if (currentRaw !== expected[index]) continue;
          deleted += 1;
        }
        return deleted;
      },
    }),
  };

  await expect(purgeKiloUserLinks(state as never, targetKiloUserId)).resolves.toBe(0);
  expect(evaluated).toEqual([{ keys: [rawKey], arguments: ['raw-target'] }]);
  expect(currentRaw).toBe('raw-other-user');
});

test('stops scanning at the caller deadline', async () => {
  const get = jest.fn(async () => targetKiloUserId);
  const del = jest.fn(async (..._args: unknown[]) => 0);
  const state = {
    get,
    getClient: async () => ({
      async *scanIterator() {
        yield `chat-sdk:cache:${botIdentityRedisKey('slack', 'team-fixture', 'member-a')}`;
      },
      async del(keys: string[]) {
        return del(keys);
      },
    }),
  };

  let caught: unknown;
  try {
    await purgeKiloUserLinks(state as never, targetKiloUserId, { deadlineMs: Date.now() - 1 });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(BotIdentityPurgeError);
  expect((caught as BotIdentityPurgeError).reason).toBe('deadline');
  expect(get).not.toHaveBeenCalled();
  expect(del).not.toHaveBeenCalled();
});

test('stops unlinking team links when the cleanup signal is already aborted', async () => {
  const scanIterator = jest.fn(async function* () {
    yield `chat-sdk:cache:${botIdentityRedisKey('slack', 'team-fixture', 'member-a')}`;
  });
  const del = jest.fn(async () => {});
  const state = {
    get: jest.fn(async () => null),
    getClient: async () => ({ scanIterator, del }),
  };
  const controller = new AbortController();
  controller.abort();

  await expect(
    unlinkTeamKiloUsers(state as never, 'slack', 'team-fixture', { signal: controller.signal })
  ).rejects.toMatchObject({ reason: 'deadline' });
  expect(scanIterator).not.toHaveBeenCalled();
  expect(del).not.toHaveBeenCalled();
});

test('does not delete a team link batch when the cleanup signal aborts after its snapshot', async () => {
  const rawKey = `chat-sdk:cache:${botIdentityRedisKey('slack', 'team-fixture', 'member-a')}`;
  const evalMock = jest.fn(async () => 1);
  const del = jest.fn(async () => {});
  const controller = new AbortController();
  const state = {
    get: jest.fn(async () => null),
    getClient: async () => ({
      async *scanIterator() {
        yield rawKey;
      },
      async mGet() {
        controller.abort();
        return ['raw-old'];
      },
      eval: evalMock,
      del,
    }),
  };

  await expect(
    unlinkTeamKiloUsers(state as never, 'slack', 'team-fixture', { signal: controller.signal })
  ).rejects.toMatchObject({ reason: 'deadline' });
  expect(evalMock).not.toHaveBeenCalled();
  expect(del).not.toHaveBeenCalled();
});

test('does not remove a team link re-pointed after its deletion snapshot', async () => {
  const rawKey = `chat-sdk:cache:${botIdentityRedisKey('slack', 'team-fixture', 'member-a')}`;
  let currentRaw = 'raw-old';
  const evalMock = jest.fn(
    async (_script: string, { arguments: expected }: { keys: string[]; arguments: string[] }) => {
      if (currentRaw !== expected[0]) return 0;
      currentRaw = '';
      return 1;
    }
  );
  const state = {
    get: jest.fn(async () => null),
    getClient: async () => ({
      async *scanIterator() {
        yield rawKey;
      },
      async mGet() {
        const snapshot = [currentRaw];
        currentRaw = 'raw-relinked';
        return snapshot;
      },
      eval: evalMock,
    }),
  };

  await expect(unlinkTeamKiloUsers(state as never, 'slack', 'team-fixture')).resolves.toBe(0);
  expect(currentRaw).toBe('raw-relinked');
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
      async mGet() {
        return ['synthetic-raw'];
      },
      async eval() {
        throw new Error('unexpected eval');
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
  expect((caught as BotIdentityPurgeError).reason).toBe('redis');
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

describe('structured Linear bot links', () => {
  const linearIdentity = {
    platform: 'linear' as const,
    teamId: 'linear-org-fixture',
    userId: 'linear-member-fixture',
  };
  const linearKey = botIdentityRedisKey(
    linearIdentity.platform,
    linearIdentity.teamId,
    linearIdentity.userId
  );

  function createLinearState() {
    const values = new Map<string, unknown>();
    const set = jest.fn(async (key: string, value: unknown) => {
      values.set(key, value);
    });
    const expire = jest.fn(async () => true);
    const del = jest.fn(async (key: string) => {
      values.delete(key);
    });
    const state = {
      values,
      set,
      expire,
      del,
      get: jest.fn(async (key: string) => values.get(key) ?? null),
      delete: del,
      getClient: async () => ({ expire }),
    };
    return { state, values, set, expire, del };
  }

  test('stores hashed bindings and a fixed 30-day expiry without raw peppers', async () => {
    const { state, values, set } = createLinearState();
    await linkKiloUser(state as never, linearIdentity, targetKiloUserId, {
      integrationId: 'integration-fixture',
      organizationId: linearIdentity.teamId,
      webSessionPepper: 'raw-web-session-pepper',
      apiTokenPepper: 'raw-api-token-pepper',
      browserSso: { ssoOrganizationId: 'org-fixture' },
    });

    const stored = values.get(linearKey) as Record<string, unknown>;
    expect(stored.kiloUserId).toBe(targetKiloUserId);
    expect(stored.integrationId).toBe('integration-fixture');
    expect(stored.organizationId).toBe(linearIdentity.teamId);
    expect(stored.browserSso).toEqual({ ssoOrganizationId: 'org-fixture' });
    expect(typeof stored.webSessionPepperHash).toBe('string');
    expect(typeof stored.apiTokenPepperHash).toBe('string');
    expect(JSON.stringify(stored)).not.toContain('raw-web-session-pepper');
    expect(JSON.stringify(stored)).not.toContain('raw-api-token-pepper');
    expect(Date.parse(String(stored.expiresAt)) - Date.parse(String(stored.linkedAt))).toBe(
      30 * 24 * 60 * 60 * 1000
    );
    expect(set).toHaveBeenCalledWith(linearKey, expect.any(Object), 30 * 24 * 60 * 60 * 1000);
  });

  test('never renews or slides a structured Linear link TTL on lookup', async () => {
    const { state, expire, set } = createLinearState();
    await linkKiloUser(state as never, linearIdentity, targetKiloUserId, {
      integrationId: 'integration-fixture',
      organizationId: linearIdentity.teamId,
      webSessionPepper: 'web-pepper',
      apiTokenPepper: 'api-pepper',
    });
    set.mockClear();

    await expect(resolveKiloUserId(state as never, linearIdentity)).resolves.toBe(targetKiloUserId);
    await expect(resolveKiloUserId(state as never, linearIdentity)).resolves.toBe(targetKiloUserId);
    expect(expire).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });

  test('rejects legacy bare-string and expired Linear links on lookup', async () => {
    const { state, values } = createLinearState();
    values.set(linearKey, targetKiloUserId);
    await expect(resolveKiloUserId(state as never, linearIdentity)).resolves.toBeNull();

    await linkKiloUser(state as never, linearIdentity, targetKiloUserId, {
      integrationId: 'integration-fixture',
      organizationId: linearIdentity.teamId,
      webSessionPepper: 'web-pepper',
      apiTokenPepper: 'api-pepper',
      linkedAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2026-01-31T00:00:00.000Z',
    });
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-02-01T00:00:00.000Z'));
    try {
      await expect(resolveKiloUserId(state as never, linearIdentity)).resolves.toBeNull();
    } finally {
      now.mockRestore();
    }
  });

  test('rejects out-of-range numeric link timestamps without throwing', async () => {
    const { state, values } = createLinearState();
    values.set(linearKey, {
      kiloUserId: targetKiloUserId,
      integrationId: 'integration-fixture',
      organizationId: linearIdentity.teamId,
      webSessionPepperHash: 'web-hash',
      apiTokenPepperHash: 'api-hash',
      browserSso: {},
      linkedAt: 1e20,
      expiresAt: '2026-01-31T00:00:00.000Z',
    });

    await expect(resolveKiloUserId(state as never, linearIdentity)).resolves.toBeNull();
    await expect(
      linkKiloUser(state as never, linearIdentity, targetKiloUserId, {
        integrationId: 'integration-fixture',
        organizationId: linearIdentity.teamId,
        webSessionPepper: 'web-pepper',
        apiTokenPepper: 'api-pepper',
        linkedAt: 1e20,
      })
    ).rejects.toThrow('Invalid Linear bot link timestamp');
    await expect(
      linkKiloUser(state as never, linearIdentity, targetKiloUserId, {
        integrationId: 'integration-fixture',
        organizationId: linearIdentity.teamId,
        webSessionPepper: 'web-pepper',
        apiTokenPepper: 'api-pepper',
        expiresAt: 1e20,
      })
    ).rejects.toThrow('Invalid Linear bot link expiry');
  });

  test('purges structured Linear links by their stored Kilo user id', async () => {
    const rawPrefix = 'chat-sdk:cache:';
    const rawKey = `${rawPrefix}${linearKey}`;
    let stored: unknown = {
      kiloUserId: targetKiloUserId,
      integrationId: 'integration-fixture',
      organizationId: linearIdentity.teamId,
      webSessionPepperHash: 'web-hash',
      apiTokenPepperHash: 'api-hash',
      browserSso: {},
      linkedAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2026-01-31T00:00:00.000Z',
    };
    const rawValue = () => JSON.stringify(stored);
    const state = {
      get: jest.fn(async () => stored),
      set: jest.fn(async () => {}),
      delete: jest.fn(async () => {}),
      getClient: async () => ({
        async *scanIterator() {
          yield rawKey;
        },
        async mGet() {
          return [rawValue()];
        },
        async eval(
          _script: string,
          { keys, arguments: expected }: { keys: string[]; arguments: string[] }
        ) {
          if (keys[0] === rawKey && rawValue() === expected[0]) {
            stored = null;
            return 1;
          }
          return 0;
        },
      }),
    };

    await expect(purgeKiloUserLinks(state as never, targetKiloUserId)).resolves.toBe(1);
    expect(stored).toBeNull();
  });
});
