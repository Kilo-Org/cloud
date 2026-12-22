import type { Lock } from 'chat';
import { botIdentityRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import {
  consumeLinkAccountContext,
  createLinkAccountToken,
  LINEAR_BOT_LINK_TTL_MS,
  linkKiloUser,
  resolveKiloUserId,
  resolveLinearBotLink,
  unlinkLinearBotLinkIfCurrent,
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

function makeState() {
  const values = new Map<string, unknown>();
  const ttls = new Map<string, number | undefined>();
  const deletes: string[] = [];
  const locks = new Map<string, string>();
  let lockCounter = 0;
  const state = {
    set: async (key: string, value: unknown, ttl?: number) => {
      values.set(key, value);
      ttls.set(key, ttl);
    },
    get: async (key: string) => values.get(key),
    delete: async (key: string) => {
      deletes.push(key);
      values.delete(key);
    },
    setIfNotExists: async (key: string, value: unknown) => {
      if (values.has(key)) return false;
      values.set(key, value);
      return true;
    },
    acquireLock: async (key: string): Promise<Lock | null> => {
      if (locks.has(key)) return null;
      const token = `lock-${++lockCounter}`;
      locks.set(key, token);
      return { threadId: key, token, expiresAt: Date.now() + 10_000 };
    },
    releaseLock: async (lock: Lock) => {
      if (locks.get(lock.threadId) === lock.token) locks.delete(lock.threadId);
    },
  };
  return { state, values, ttls, deletes, locks };
}

const linearIdentity = {
  platform: 'linear' as const,
  teamId: 'linear-org-1',
  userId: 'linear-user-1',
};
const linearOptions = {
  integrationId: 'integration-1',
  organizationId: 'org-1',
  user: { web_session_pepper: 'web-pepper-secret', api_token_pepper: 'api-pepper-secret' },
  ssoContext: { browserSso: { ssoOrganizationId: 'org-1' } },
};

test('refuses a bare Linear link call without session and SSO bindings', async () => {
  const { state } = makeState();
  await expect(
    linkKiloUser(state as never, linearIdentity, 'kilo-user-1', {
      integrationId: 'integration-1',
      organizationId: 'org-1',
      ssoContext: { browserSso: {} },
    } as never)
  ).rejects.toThrow(/pepper/i);
});

test.each([
  ['an empty context', {}],
  ['a UTS family without interactive context', { userBearerFamily: 'uts' }],
  [
    'a UTS family with only browser provenance',
    { userBearerFamily: 'uts', browserSso: { ssoOrganizationId: 'org-1' } },
  ],
  ['interactive UTS context without the UTS family', { utsInteractiveSso: { amr: ['sso'] } }],
])('refuses a Linear link with %s', async (_label, ssoContext) => {
  const { state, values } = makeState();
  await expect(
    linkKiloUser(state as never, linearIdentity, 'kilo-user-1', {
      ...linearOptions,
      ssoContext,
    } as never)
  ).rejects.toThrow(/interactive/i);
  expect(values.size).toBe(0);
});

test('stores a Linear link with interactive UTS sign-in provenance', async () => {
  const { state } = makeState();
  const ssoContext = {
    userBearerFamily: 'uts',
    utsInteractiveSso: { amr: ['sso'], ssoOrganizationId: 'org-1' },
  };
  await linkKiloUser(state as never, linearIdentity, 'kilo-user-1', {
    ...linearOptions,
    ssoContext,
  } as never);
  await expect(resolveLinearBotLink(state as never, linearIdentity)).resolves.toMatchObject({
    userId: 'kilo-user-1',
    ssoContext,
  });
});

test('stores Linear links as bounded, session-bound, hashed records', async () => {
  const { state, values, ttls } = makeState();
  const before = Date.now();
  await linkKiloUser(state as never, linearIdentity, 'kilo-user-1', linearOptions as never);
  const after = Date.now();

  const key = botIdentityRedisKey('linear', 'linear-org-1', 'linear-user-1');
  const record = values.get(key) as Record<string, unknown>;
  expect(ttls.get(key)).toBe(LINEAR_BOT_LINK_TTL_MS);
  expect(record).toMatchObject({
    version: 1,
    userId: 'kilo-user-1',
    integrationId: 'integration-1',
    organizationId: 'org-1',
  });
  expect(Number(record.expiresAt)).toBeGreaterThanOrEqual(before + LINEAR_BOT_LINK_TTL_MS);
  expect(Number(record.expiresAt)).toBeLessThanOrEqual(after + LINEAR_BOT_LINK_TTL_MS);
  expect(JSON.stringify(record)).not.toContain('web-pepper-secret');
  expect(JSON.stringify(record)).not.toContain('api-pepper-secret');
  await expect(resolveKiloUserId(state as never, linearIdentity)).resolves.toBe('kilo-user-1');
  await expect(resolveLinearBotLink(state as never, linearIdentity)).resolves.toMatchObject({
    userId: 'kilo-user-1',
  });
});

test('rejects and removes legacy bare-string Linear links', async () => {
  const { state, values, deletes } = makeState();
  const key = botIdentityRedisKey('linear', 'linear-org-1', 'linear-user-1');
  values.set(key, 'legacy-kilo-user');

  await expect(resolveKiloUserId(state as never, linearIdentity)).resolves.toBeNull();
  expect(deletes).toContain(key);
  expect(values.has(key)).toBe(false);
});

test('rejects and removes expired Linear links', async () => {
  const { state, values, deletes } = makeState();
  await linkKiloUser(state as never, linearIdentity, 'kilo-user-1', linearOptions as never);
  const key = botIdentityRedisKey('linear', 'linear-org-1', 'linear-user-1');
  const record = values.get(key) as Record<string, unknown>;
  values.set(key, { ...record, expiresAt: Date.now() - 1 });

  await expect(resolveLinearBotLink(state as never, linearIdentity)).resolves.toBeNull();
  expect(deletes).toContain(key);
});

test('rejects and removes a stored Linear link without interactive sign-in provenance', async () => {
  const { state, values, deletes } = makeState();
  await linkKiloUser(state as never, linearIdentity, 'kilo-user-1', linearOptions as never);
  const key = botIdentityRedisKey('linear', 'linear-org-1', 'linear-user-1');
  const record = values.get(key) as Record<string, unknown>;
  values.set(key, { ...record, ssoContext: {} });

  await expect(resolveLinearBotLink(state as never, linearIdentity)).resolves.toBeNull();
  expect(deletes).toContain(key);
  expect(values.has(key)).toBe(false);
});

test('keeps a fresh link written after an expired record was read', async () => {
  const { state, values } = makeState();
  await linkKiloUser(state as never, linearIdentity, 'kilo-user-1', linearOptions as never);
  const key = botIdentityRedisKey('linear', 'linear-org-1', 'linear-user-1');
  const record = values.get(key) as Record<string, unknown>;
  values.set(key, { ...record, expiresAt: Date.now() - 1 });

  const read = state.get;
  let replaceAfterRead = true;
  state.get = async keyToRead => {
    const value = await read(keyToRead);
    if (replaceAfterRead && keyToRead === key) {
      replaceAfterRead = false;
      values.set(key, record);
    }
    return value;
  };

  await expect(resolveLinearBotLink(state as never, linearIdentity)).resolves.toMatchObject({
    userId: 'kilo-user-1',
    expiresAt: record.expiresAt,
  });
  expect(values.get(key)).toEqual(record);
});

test('keeps a replacement link written while a stale conditional unlink runs', async () => {
  const { state, values } = makeState();
  const key = botIdentityRedisKey('linear', 'linear-org-1', 'linear-user-1');
  await linkKiloUser(state as never, linearIdentity, 'kilo-user-1', linearOptions as never);
  const checked = await resolveLinearBotLink(state as never, linearIdentity);
  if (!checked) throw new Error('Expected a stored link');

  const read = state.get;
  let triggerOnRead = true;
  let replacement: Promise<void> | undefined;
  state.get = async keyToRead => {
    const value = await read(keyToRead);
    if (triggerOnRead && keyToRead === key) {
      triggerOnRead = false;
      replacement = linkKiloUser(state as never, linearIdentity, 'kilo-user-2', {
        ...linearOptions,
        user: { web_session_pepper: 'replacement-web', api_token_pepper: 'replacement-api' },
      } as never);
    }
    return value;
  };

  await expect(unlinkLinearBotLinkIfCurrent(state as never, linearIdentity, checked)).resolves.toBe(
    true
  );
  await replacement;

  expect(values.get(key)).toMatchObject({ userId: 'kilo-user-2' });
});

test('keeps a replacement link written while stale expired-link cleanup runs', async () => {
  const { state, values } = makeState();
  const key = botIdentityRedisKey('linear', 'linear-org-1', 'linear-user-1');
  await linkKiloUser(state as never, linearIdentity, 'kilo-user-1', linearOptions as never);
  const record = values.get(key) as Record<string, unknown>;
  values.set(key, { ...record, expiresAt: Date.now() - 1 });

  const read = state.get;
  let reads = 0;
  let replacement: Promise<void> | undefined;
  state.get = async keyToRead => {
    const value = await read(keyToRead);
    if (keyToRead === key) {
      reads += 1;
      if (reads === 2) {
        replacement = linkKiloUser(state as never, linearIdentity, 'kilo-user-2', {
          ...linearOptions,
          user: { web_session_pepper: 'replacement-web', api_token_pepper: 'replacement-api' },
        } as never);
      }
    }
    return value;
  };

  await expect(resolveLinearBotLink(state as never, linearIdentity)).resolves.toBeNull();
  await replacement;

  expect(values.get(key)).toMatchObject({ userId: 'kilo-user-2' });
});

test('waits for an in-progress link before conditionally unlinking', async () => {
  const { state, values } = makeState();
  const key = botIdentityRedisKey('linear', 'linear-org-1', 'linear-user-1');
  await linkKiloUser(state as never, linearIdentity, 'kilo-user-1', linearOptions as never);
  const checked = await resolveLinearBotLink(state as never, linearIdentity);
  if (!checked) throw new Error('Expected a stored link');

  let releaseWrite: () => void = () => undefined;
  const writeGate = new Promise<void>(resolve => {
    releaseWrite = resolve;
  });
  let linkStarted: () => void = () => undefined;
  const linkStartedPromise = new Promise<void>(resolve => {
    linkStarted = resolve;
  });
  const set = state.set;
  let gated = false;
  state.set = async (keyToSet, value, ttl) => {
    if (!gated && keyToSet === key) {
      gated = true;
      linkStarted();
      await writeGate;
    }
    await set(keyToSet, value, ttl);
  };

  const replacement = linkKiloUser(state as never, linearIdentity, 'kilo-user-2', {
    ...linearOptions,
    user: { web_session_pepper: 'replacement-web', api_token_pepper: 'replacement-api' },
  } as never);
  await linkStartedPromise;

  let contended: () => void = () => undefined;
  const sawContention = new Promise<void>(resolve => {
    contended = resolve;
  });
  const acquireLock = state.acquireLock;
  state.acquireLock = async (lockKey: string) => {
    const lock = await acquireLock(lockKey);
    if (!lock) contended();
    return lock;
  };

  const unlink = unlinkLinearBotLinkIfCurrent(state as never, linearIdentity, checked);
  await sawContention;
  releaseWrite();
  await replacement;

  await expect(unlink).resolves.toBe(false);
  expect(values.get(key)).toMatchObject({ userId: 'kilo-user-2' });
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
      acquireLock: async (key: string) => ({
        threadId: key,
        token: 'lock',
        expiresAt: Date.now() + 10_000,
      }),
      releaseLock: async () => undefined,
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
