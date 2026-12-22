import { botIdentityRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import {
  consumeLinkAccountContext,
  createLinkAccountToken,
  LINEAR_BOT_LINK_TTL_MS,
  linkKiloUser,
  resolveKiloUserId,
  resolveLinearBotLink,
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
  };
  return { state, values, ttls, deletes };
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
