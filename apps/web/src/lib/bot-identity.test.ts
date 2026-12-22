import { browserSessionPepperBinding } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  consumeLinkAccountContext,
  createLinkAccountToken,
  LINEAR_BOT_LINK_TTL_MS,
  linkKiloUser,
  resolveKiloUserId,
  unlinkKiloUser,
  verifyKiloUserLink,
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

function createTrackingState() {
  const values = new Map<string, unknown>();
  const ttlByKey = new Map<string, number | undefined>();
  const state = {
    set: async (key: string, value: unknown, ttlMs?: number) => {
      values.set(key, value);
      ttlByKey.set(key, ttlMs);
    },
    get: async (key: string) => values.get(key),
    delete: async (key: string) => {
      values.delete(key);
      ttlByKey.delete(key);
    },
  };
  return { state, values, ttlByKey };
}

it('binds Linear links to the current session pepper with a bounded TTL and invalidates on rotation', async () => {
  const { state, values, ttlByKey } = createTrackingState();
  const identity = { platform: 'linear' as const, teamId: 'linear-org', userId: 'linear-user' };
  const pepper = 'current-session-pepper';

  await linkKiloUser(state as never, identity, 'kilo-user-1', { webSessionPepper: pepper });

  const key = 'identity:linear:linear-org:linear-user';
  const stored = values.get(key);
  expect(ttlByKey.get(key)).toBe(LINEAR_BOT_LINK_TTL_MS);
  expect(LINEAR_BOT_LINK_TTL_MS).toBeLessThanOrEqual(30 * 24 * 60 * 60 * 1000);
  expect(JSON.stringify(stored)).not.toContain(pepper);
  expect(stored).toEqual({
    kiloUserId: 'kilo-user-1',
    webSessionPepperBinding: browserSessionPepperBinding(pepper),
  });
  await expect(resolveKiloUserId(state as never, identity)).resolves.toBe('kilo-user-1');
  await expect(verifyKiloUserLink(state as never, identity, 'kilo-user-1', pepper)).resolves.toBe(
    true
  );
  await expect(
    verifyKiloUserLink(state as never, identity, 'kilo-user-1', 'rotated-session-pepper')
  ).resolves.toBe(false);
  expect(values.has(key)).toBe(false);
  await expect(resolveKiloUserId(state as never, identity)).resolves.toBeNull();
});

it('treats pre-existing unbound Linear links as stale and removes them', async () => {
  const { state, values } = createTrackingState();
  const identity = { platform: 'linear' as const, teamId: 'linear-org', userId: 'linear-user' };
  const key = 'identity:linear:linear-org:linear-user';
  values.set(key, 'kilo-user-1');

  await expect(resolveKiloUserId(state as never, identity)).resolves.toBeNull();
  expect(values.has(key)).toBe(false);
});

it('keeps non-Linear bare-string links valid', async () => {
  const { state, values } = createTrackingState();
  const identity = { platform: 'slack' as const, teamId: 'T123', userId: 'U123' };
  values.set('identity:slack:T123:U123', 'kilo-user-1');

  await expect(resolveKiloUserId(state as never, identity)).resolves.toBe('kilo-user-1');
  await expect(unlinkKiloUser(state as never, identity)).resolves.toBeUndefined();
  expect(values.size).toBe(0);
});

it("preserves another user's Linear link when verifying a stale in-flight user", async () => {
  const { state, values } = createTrackingState();
  const identity = { platform: 'linear' as const, teamId: 'linear-org', userId: 'linear-user' };
  const key = 'identity:linear:linear-org:linear-user';
  const pepper = 'current-session-pepper';

  await linkKiloUser(state as never, identity, 'kilo-user-2', { webSessionPepper: pepper });

  await expect(verifyKiloUserLink(state as never, identity, 'kilo-user-1', pepper)).resolves.toBe(
    false
  );
  expect(values.get(key)).toEqual({
    kiloUserId: 'kilo-user-2',
    webSessionPepperBinding: browserSessionPepperBinding(pepper),
  });
  await expect(verifyKiloUserLink(state as never, identity, 'kilo-user-2', pepper)).resolves.toBe(
    true
  );
});

it('keeps a relinked Linear account when stale-link cleanup reads the older value', async () => {
  const { state, values } = createTrackingState();
  const identity = { platform: 'linear' as const, teamId: 'linear-org', userId: 'linear-user' };
  const key = 'identity:linear:linear-org:linear-user';
  const freshLink = {
    kiloUserId: 'kilo-user-2',
    webSessionPepperBinding: browserSessionPepperBinding('fresh-pepper'),
  };
  values.set(key, 'kilo-user-1');

  const originalGet = state.get;
  let reads = 0;
  state.get = async (requestedKey: string) => {
    const snapshot = await originalGet(requestedKey);
    if (requestedKey === key && reads++ === 0) values.set(key, freshLink);
    return snapshot;
  };

  await expect(resolveKiloUserId(state as never, identity)).resolves.toBeNull();
  expect(values.get(key)).toEqual(freshLink);
});

it('keeps a relinked Linear account when pepper verification reads the older value', async () => {
  const { state, values } = createTrackingState();
  const identity = { platform: 'linear' as const, teamId: 'linear-org', userId: 'linear-user' };
  const key = 'identity:linear:linear-org:linear-user';
  const freshLink = {
    kiloUserId: 'kilo-user-2',
    webSessionPepperBinding: browserSessionPepperBinding('current-pepper'),
  };
  values.set(key, {
    kiloUserId: 'kilo-user-1',
    webSessionPepperBinding: browserSessionPepperBinding('rotated-pepper'),
  });

  const originalGet = state.get;
  let reads = 0;
  state.get = async (requestedKey: string) => {
    const snapshot = await originalGet(requestedKey);
    if (requestedKey === key && reads++ === 0) values.set(key, freshLink);
    return snapshot;
  };

  await expect(
    verifyKiloUserLink(state as never, identity, 'kilo-user-1', 'current-pepper')
  ).resolves.toBe(false);
  expect(values.get(key)).toEqual(freshLink);
});

it('uses an atomic compare-and-delete for stale Linear links when Redis is available', async () => {
  const values = new Map<string, unknown>([
    ['identity:linear:linear-org:linear-user', 'kilo-user-1'],
  ]);
  const evalMock = jest.fn(async () => 1);
  const deleteMock = jest.fn(async () => {});
  const state = {
    get: async (key: string) => values.get(key),
    delete: deleteMock,
    getClient: () => ({
      scanIterator: async function* () {},
      del: async () => 0,
      eval: evalMock,
    }),
  };
  const identity = { platform: 'linear' as const, teamId: 'linear-org', userId: 'linear-user' };

  await expect(resolveKiloUserId(state as never, identity)).resolves.toBeNull();

  expect(evalMock).toHaveBeenCalledWith(expect.any(String), {
    keys: ['chat-sdk:cache:identity:linear:linear-org:linear-user'],
    arguments: [JSON.stringify('kilo-user-1')],
  });
  expect(deleteMock).not.toHaveBeenCalled();
});

it('does not unlink a Linear account that was relinked to another Kilo user', async () => {
  const { state, values } = createTrackingState();
  const identity = { platform: 'linear' as const, teamId: 'linear-org', userId: 'linear-user' };
  const key = 'identity:linear:linear-org:linear-user';

  await linkKiloUser(state as never, identity, 'kilo-user-2', {
    webSessionPepper: 'current-pepper',
  });
  await unlinkKiloUser(state as never, identity, 'kilo-user-1');

  expect(values.get(key)).toEqual({
    kiloUserId: 'kilo-user-2',
    webSessionPepperBinding: browserSessionPepperBinding('current-pepper'),
  });

  await unlinkKiloUser(state as never, identity, 'kilo-user-2');
  expect(values.has(key)).toBe(false);
});
