import type { PlatformIntegration, User } from '@kilocode/db/schema';

const mockStartOrganizationRoleLookup = jest.fn();
const mockCanAccessPlatformIntegration = jest.fn();
const mockIsBotUserAccountAvailable = jest.fn();

jest.mock('@/lib/bot/platform-helpers', () => ({
  startBotAccessOrganizationRoleLookup: (...args: unknown[]) =>
    mockStartOrganizationRoleLookup(...args),
  canKiloUserAccessPlatformIntegration: (...args: unknown[]) =>
    mockCanAccessPlatformIntegration(...args),
  isBotUserAccountAvailable: (...args: unknown[]) => mockIsBotUserAccountAvailable(...args),
}));

import {
  fetchOriginalPlatformMessage,
  resolveAuthorizedCallbackUser,
  startOriginalPlatformMessageLookup,
  type AuthorizedCallbackUser,
} from './callback-lookups';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const integration = {
  id: '00000000-0000-4000-8000-000000000002',
  platform: 'github',
  owned_by_organization_id: 'org-1',
} as unknown as PlatformIntegration;
const user = {
  id: 'user-1',
  blocked_at: null,
  blocked_reason: null,
  personal_account_disabled: false,
} as AuthorizedCallbackUser;

function createAuthContextPlatform() {
  const withAuthContext = jest.fn(async ({ fn }: { fn: () => Promise<unknown> }) => await fn());
  const platform = {
    withAuthContext: withAuthContext as unknown as <T>(params: {
      platformIntegration: PlatformIntegration;
      fn: () => Promise<T>;
    }) => Promise<T>,
  };
  return { platform, withAuthContext };
}

beforeEach(() => {
  mockStartOrganizationRoleLookup.mockReset();
  mockCanAccessPlatformIntegration.mockReset();
  mockIsBotUserAccountAvailable.mockReset();
  mockCanAccessPlatformIntegration.mockResolvedValue(true);
  mockIsBotUserAccountAvailable.mockReturnValue(true);
});

describe('resolveAuthorizedCallbackUser', () => {
  test('starts organization-role and background lookups before awaiting the user lookup', async () => {
    const userLookup = deferred<User | null>();
    const roleLookup = deferred<string | null>();
    const backgroundLookup = deferred<null>();
    const findUser = jest.fn(() => userLookup.promise);
    const startBackgroundLookup = jest.fn(() => backgroundLookup.promise);
    mockStartOrganizationRoleLookup.mockReturnValue(roleLookup.promise);

    const authorization = resolveAuthorizedCallbackUser({
      requestRow: { created_by: 'user-1' },
      platformIntegration: integration,
      findUser,
      startBackgroundLookup,
    });

    expect(mockStartOrganizationRoleLookup).toHaveBeenCalledWith(integration, 'user-1');
    expect(startBackgroundLookup).toHaveBeenCalledTimes(1);
    expect(findUser).toHaveBeenCalledTimes(1);
    expect(mockCanAccessPlatformIntegration).not.toHaveBeenCalled();

    roleLookup.resolve('member');
    userLookup.resolve(user);
    backgroundLookup.resolve(null);

    await expect(authorization).resolves.toEqual({
      user,
      originalMessageLookup: backgroundLookup.promise,
    });
    expect(mockCanAccessPlatformIntegration).toHaveBeenCalledWith(
      integration,
      user.id,
      user,
      roleLookup.promise
    );
  });

  test('short-circuits unavailable user snapshots before evaluating integration access', async () => {
    mockStartOrganizationRoleLookup.mockResolvedValue('member');
    mockIsBotUserAccountAvailable.mockReturnValue(false);
    const startBackgroundLookup = jest.fn(() => Promise.resolve(null));

    await expect(
      resolveAuthorizedCallbackUser({
        requestRow: { created_by: 'user-1' },
        platformIntegration: integration,
        findUser: jest.fn(async () => user),
        startBackgroundLookup,
      })
    ).resolves.toBeNull();

    expect(mockCanAccessPlatformIntegration).not.toHaveBeenCalled();
  });

  test('returns null when the user is missing and suppresses background rejections', async () => {
    const backgroundRejection = new Error('background authorization failed');
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      mockStartOrganizationRoleLookup.mockReturnValue(Promise.reject(new Error('role failed')));
      await expect(
        resolveAuthorizedCallbackUser({
          requestRow: { created_by: 'user-1' },
          platformIntegration: integration,
          findUser: jest.fn(async () => null),
          startBackgroundLookup: jest.fn(() => Promise.reject(backgroundRejection)),
        })
      ).resolves.toBeNull();
      await new Promise(resolve => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(mockCanAccessPlatformIntegration).not.toHaveBeenCalled();
  });

  test('propagates an organization-role lookup rejection for an available user', async () => {
    mockStartOrganizationRoleLookup.mockReturnValue(Promise.reject(new Error('role failed')));
    mockCanAccessPlatformIntegration.mockImplementation(
      async (_integration, _userId, _user, roleLookup) => {
        await roleLookup;
        return true;
      }
    );

    await expect(
      resolveAuthorizedCallbackUser({
        requestRow: { created_by: 'user-1' },
        platformIntegration: integration,
        findUser: jest.fn(async () => user),
      })
    ).rejects.toThrow('role failed');
  });
});

describe('original platform message lookups', () => {
  const message = { id: 'message-1', author: { userId: 'user-1' } };
  const thread = {
    id: 'thread-1',
    adapter: {
      fetchMessage: jest.fn(),
    },
  };

  beforeEach(() => {
    thread.adapter.fetchMessage.mockReset();
  });

  test('starts the message fetch in the platform auth context and resolves once', async () => {
    const lookupDeferred = deferred<typeof message>();
    const { platform, withAuthContext } = createAuthContextPlatform();
    const order: string[] = [];
    withAuthContext.mockImplementationOnce(async ({ fn }) => {
      order.push('auth-context:enter');
      try {
        return await fn();
      } finally {
        order.push('auth-context:exit');
      }
    });
    thread.adapter.fetchMessage.mockImplementation(() => {
      order.push('fetchMessage');
      return lookupDeferred.promise;
    });

    const lookup = startOriginalPlatformMessageLookup({
      platform,
      platformIntegration: integration,
      thread: thread as never,
      messageId: 'message-1',
    });

    expect(withAuthContext).toHaveBeenCalledWith(
      expect.objectContaining({ platformIntegration: integration })
    );
    expect(order).toEqual(['auth-context:enter', 'fetchMessage']);
    expect(thread.adapter.fetchMessage).toHaveBeenCalledTimes(1);
    expect(thread.adapter.fetchMessage).toHaveBeenCalledWith('thread-1', 'message-1');
    lookupDeferred.resolve(message);
    await expect(lookup).resolves.toBe(message);
    expect(order).toEqual(['auth-context:enter', 'fetchMessage', 'auth-context:exit']);
  });

  test('keeps an auth-context rejection observable without an unhandled early rejection', async () => {
    const rejection = new Error('GitHub installation is unavailable for runtime use');
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const lookup = startOriginalPlatformMessageLookup({
        platform: { withAuthContext: jest.fn(() => Promise.reject(rejection)) },
        platformIntegration: integration,
        thread: thread as never,
        messageId: 'message-1',
      });
      await new Promise(resolve => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      await expect(lookup).rejects.toBe(rejection);
      expect(thread.adapter.fetchMessage).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('logs a warning and falls back to null when the message fetch fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      thread.adapter.fetchMessage.mockRejectedValue(new Error('not found'));
      const lookup = startOriginalPlatformMessageLookup({
        platform: createAuthContextPlatform().platform,
        platformIntegration: integration,
        thread: thread as never,
        messageId: 'message-1',
      });
      await expect(lookup).resolves.toBeNull();
      expect(warn).toHaveBeenCalledWith(
        '[BotSessionCallback] Failed to fetch original platform message:',
        expect.objectContaining({
          platform: 'github',
          threadId: 'thread-1',
          messageId: 'message-1',
        })
      );
    } finally {
      warn.mockRestore();
    }
  });

  test('returns null when the adapter cannot fetch messages', async () => {
    const fallbackThread = { id: 'thread-2', adapter: {} };
    await expect(
      fetchOriginalPlatformMessage({
        thread: fallbackThread as never,
        platformIntegration: integration,
        messageId: 'message-2',
      })
    ).resolves.toBeNull();
  });
});
