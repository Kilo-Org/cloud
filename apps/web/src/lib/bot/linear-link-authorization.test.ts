import { TRPCError } from '@trpc/server';
import { botIdentityRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { linkKiloUser } from '@/lib/bot-identity';

const mockFindUserById = jest.fn();
const mockAssertOrganizationSso = jest.fn();
const mockGetPlatformIntegrationById = jest.fn();

jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: (...args: unknown[]) => mockFindUserById(...args),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: (...args: unknown[]) => mockAssertOrganizationSso(...args),
}));
jest.mock('@/lib/bot/platform-helpers', () => ({
  isBotUserAccountAvailable: (user: {
    blocked_at?: string | null;
    personal_account_disabled?: boolean;
  }) => !user.blocked_at && !user.personal_account_disabled,
  getPlatformIntegrationById: (...args: unknown[]) => mockGetPlatformIntegrationById(...args),
}));

import {
  assertLinearBotLinkAuthorized,
  LinearBotLinkReconnectRequired,
} from './linear-link-authorization';

const identity = {
  platform: 'linear' as const,
  teamId: 'linear-org-1',
  userId: 'linear-user-1',
};
const kiloUserId = 'kilo-user-1';
const integration = {
  id: 'integration-1',
  platform: 'linear',
  platform_installation_id: identity.teamId,
  owned_by_organization_id: 'org-1',
};
const baseUser = {
  id: kiloUserId,
  web_session_pepper: 'web-pepper-1',
  api_token_pepper: 'api-pepper-1',
  blocked_at: null,
  blocked_reason: null,
  personal_account_disabled: false,
};

function createState() {
  const values = new Map<string, unknown>();
  const deleteMock = jest.fn(async (key: string) => {
    values.delete(key);
  });
  const state = {
    values,
    get: jest.fn(async (key: string) => values.get(key) ?? null),
    set: jest.fn(async (key: string, value: unknown) => {
      values.set(key, value);
    }),
    delete: deleteMock,
  };
  return { state, values, deleteMock };
}

async function storeLinearLink(
  state: ReturnType<typeof createState>['state'],
  metadata: Partial<NonNullable<Parameters<typeof linkKiloUser>[3]>> = {}
) {
  await linkKiloUser(state as never, identity, kiloUserId, {
    integrationId: integration.id,
    organizationId: identity.teamId,
    webSessionPepper: baseUser.web_session_pepper,
    apiTokenPepper: baseUser.api_token_pepper,
    browserSso: {},
    ...metadata,
  });
}

function assertAuthorized(
  state: ReturnType<typeof createState>['state'],
  platformIntegration: Record<string, unknown> = integration
) {
  return assertLinearBotLinkAuthorized({
    state: state as never,
    identity,
    platformIntegration: platformIntegration as never,
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockFindUserById.mockResolvedValue(baseUser);
  mockAssertOrganizationSso.mockResolvedValue(undefined);
  mockGetPlatformIntegrationById.mockReset();
});

describe('assertLinearBotLinkAuthorized', () => {
  test('accepts a live link whose bindings and SSO provenance still satisfy policy', async () => {
    const { state, deleteMock } = createState();
    await storeLinearLink(state, { browserSso: { ssoOrganizationId: 'org-1' } });

    await expect(assertAuthorized(state)).resolves.toBeUndefined();

    expect(mockFindUserById).toHaveBeenCalledWith(kiloUserId);
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
      { browserSso: { ssoOrganizationId: 'org-1' } },
      'org-1'
    );
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test('accepts a live link owned by the expected Kilo user', async () => {
    const { state, deleteMock } = createState();
    await storeLinearLink(state);

    await expect(
      assertLinearBotLinkAuthorized({
        state: state as never,
        identity,
        platformIntegration: integration as never,
        kiloUserId,
      })
    ).resolves.toBeUndefined();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test('rejects a link owned by a different Kilo user without unlinking it', async () => {
    const { state, values, deleteMock } = createState();
    await storeLinearLink(state);

    await expect(
      assertLinearBotLinkAuthorized({
        state: state as never,
        identity,
        platformIntegration: integration as never,
        kiloUserId: 'kilo-user-2',
      })
    ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(deleteMock).not.toHaveBeenCalled();
    expect(
      values.get(botIdentityRedisKey('linear', identity.teamId, identity.userId))
    ).toBeDefined();
    expect(mockFindUserById).not.toHaveBeenCalled();
  });

  test('rejects and unlinks a legacy bare-string Linear link', async () => {
    const { state, values, deleteMock } = createState();
    const key = botIdentityRedisKey('linear', identity.teamId, identity.userId);
    values.set(key, kiloUserId);

    await expect(assertAuthorized(state)).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(deleteMock).toHaveBeenCalledWith(key);
    expect(mockFindUserById).not.toHaveBeenCalled();
  });

  test('rejects and unlinks after sign-out-everywhere rotates web_session_pepper', async () => {
    const { state, deleteMock } = createState();
    await storeLinearLink(state);
    mockFindUserById.mockResolvedValue({ ...baseUser, web_session_pepper: 'web-pepper-2' });

    await expect(assertAuthorized(state)).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(deleteMock).toHaveBeenCalled();
  });

  test('rejects and unlinks after API key reset rotates api_token_pepper', async () => {
    const { state, deleteMock } = createState();
    await storeLinearLink(state);
    mockFindUserById.mockResolvedValue({ ...baseUser, api_token_pepper: 'api-pepper-2' });

    await expect(assertAuthorized(state)).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(deleteMock).toHaveBeenCalled();
  });

  test('rejects and unlinks an expired Linear link', async () => {
    const { state, deleteMock } = createState();
    await storeLinearLink(state, {
      linkedAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2026-01-31T00:00:00.000Z',
    });
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-02-01T00:00:00.000Z'));
    try {
      await expect(assertAuthorized(state)).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    } finally {
      now.mockRestore();
    }
    expect(deleteMock).toHaveBeenCalled();
  });

  test('rejects and unlinks when an organization enables mandatory SSO after linking', async () => {
    const { state, deleteMock } = createState();
    await storeLinearLink(state, { browserSso: {} });
    mockAssertOrganizationSso.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    await expect(assertAuthorized(state)).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, 'org-1');
    expect(deleteMock).toHaveBeenCalled();
  });

  test('rejects and unlinks when the required WorkOS organization changes', async () => {
    const { state, deleteMock } = createState();
    await storeLinearLink(state, {
      browserSso: { workosOrganizationId: 'org_workos_old' },
    });
    mockAssertOrganizationSso.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    await expect(assertAuthorized(state)).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
      { browserSso: { workosOrganizationId: 'org_workos_old' } },
      'org-1'
    );
    expect(deleteMock).toHaveBeenCalled();
  });

  test('fails closed without unlinking when the SSO policy read is unavailable', async () => {
    const { state, deleteMock } = createState();
    await storeLinearLink(state);
    const unavailable = new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Organization SSO policy is unavailable',
    });
    mockAssertOrganizationSso.mockRejectedValue(unavailable);

    await expect(assertAuthorized(state)).rejects.toBe(unavailable);
    expect(deleteMock).not.toHaveBeenCalled();
  });

  test('rejects and unlinks when the linked user is no longer available', async () => {
    const { state, deleteMock } = createState();
    await storeLinearLink(state);
    mockFindUserById.mockResolvedValue({ ...baseUser, personal_account_disabled: true });

    await expect(assertAuthorized(state)).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(deleteMock).toHaveBeenCalled();
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
  });

  test('rejects and unlinks when the stored integration binding does not match', async () => {
    const { state, deleteMock } = createState();
    await storeLinearLink(state);

    await expect(
      assertAuthorized(state, { ...integration, id: 'integration-2' })
    ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(deleteMock).toHaveBeenCalled();
  });

  test('keeps a fresh mapping stored while the rejected link was being checked', async () => {
    const { state, values, deleteMock } = createState();
    const key = botIdentityRedisKey('linear', identity.teamId, identity.userId);
    await storeLinearLink(state);
    const refreshed = {
      ...(values.get(key) as Record<string, unknown>),
      kiloUserId: 'kilo-user-2',
      linkedAt: '2026-03-01T00:00:00.000Z',
      expiresAt: '2026-03-31T00:00:00.000Z',
    };
    mockFindUserById.mockImplementationOnce(async () => {
      values.set(key, refreshed);
      return { ...baseUser, web_session_pepper: 'web-pepper-2' };
    });

    await expect(assertAuthorized(state)).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(deleteMock).not.toHaveBeenCalled();
    expect(values.get(key)).toEqual(refreshed);
  });

  test('deletes only the observed snapshot when the client supports compare-and-delete', async () => {
    const { state, values, deleteMock } = createState();
    const key = botIdentityRedisKey('linear', identity.teamId, identity.userId);
    await storeLinearLink(state);
    const storedRaw = JSON.stringify(values.get(key));
    const evalMock = jest.fn(
      async (
        _script: string,
        { keys, arguments: expected }: { keys: string[]; arguments: string[] }
      ) => {
        if (keys[0] === `chat-sdk:cache:${key}` && expected[0] === storedRaw) {
          values.delete(key);
          return 1;
        }
        return 0;
      }
    );
    const stateWithClient = {
      ...state,
      getClient: async () => ({
        get: async (rawKey: string) => (rawKey === `chat-sdk:cache:${key}` ? storedRaw : null),
        eval: evalMock,
      }),
    };
    mockFindUserById.mockResolvedValue({ ...baseUser, web_session_pepper: 'web-pepper-2' });

    await expect(
      assertLinearBotLinkAuthorized({
        state: stateWithClient as never,
        identity,
        platformIntegration: integration as never,
      })
    ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(evalMock).toHaveBeenCalledWith(expect.any(String), {
      keys: [`chat-sdk:cache:${key}`],
      arguments: [storedRaw],
    });
    expect(deleteMock).not.toHaveBeenCalled();
    expect(values.has(key)).toBe(false);
  });

  test('resolves an integration id so its organization SSO policy is checked', async () => {
    const { state, deleteMock } = createState();
    await storeLinearLink(state);
    mockGetPlatformIntegrationById.mockResolvedValue(integration);
    mockAssertOrganizationSso.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    await expect(
      assertLinearBotLinkAuthorized({
        state: state as never,
        integrationId: integration.id,
        linearUserId: identity.userId,
        kiloUserId,
      })
    ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(mockGetPlatformIntegrationById).toHaveBeenCalledWith(integration.id);
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, 'org-1');
    expect(deleteMock).toHaveBeenCalled();
  });

  test('finds a matching link for the Kilo user without a provider identity', async () => {
    const { state, values } = createState();
    await storeLinearLink(state);
    const key = botIdentityRedisKey('linear', identity.teamId, identity.userId);
    const rawKey = `chat-sdk:cache:${key}`;
    const storedRaw = JSON.stringify(values.get(key));
    const stateWithClient = {
      ...state,
      getClient: async () => ({
        async *scanIterator() {
          yield rawKey;
        },
        async mGet() {
          return [storedRaw];
        },
      }),
    };

    await expect(
      assertLinearBotLinkAuthorized({
        state: stateWithClient as never,
        platformIntegration: integration as never,
        kiloUserId,
        deadlineMs: Date.now() + 60_000,
      })
    ).resolves.toBeUndefined();
    expect(mockFindUserById).toHaveBeenCalledWith(kiloUserId);
  });

  test('stops before scanning when the fallback deadline has passed', async () => {
    const { state } = createState();
    const scanIterator = jest.fn(async function* () {
      yield `chat-sdk:cache:${botIdentityRedisKey('linear', identity.teamId, identity.userId)}`;
    });
    const stateWithClient = {
      ...state,
      getClient: async () => ({ scanIterator }),
    };

    await expect(
      assertLinearBotLinkAuthorized({
        state: stateWithClient as never,
        platformIntegration: integration as never,
        kiloUserId,
        deadlineMs: Date.now() - 1,
      })
    ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(scanIterator).not.toHaveBeenCalled();
  });

  test('stops before scanning when the caller signal is aborted', async () => {
    const { state } = createState();
    const scanIterator = jest.fn(async function* () {
      yield `chat-sdk:cache:${botIdentityRedisKey('linear', identity.teamId, identity.userId)}`;
    });
    const stateWithClient = {
      ...state,
      getClient: async () => ({ scanIterator }),
    };
    const controller = new AbortController();
    controller.abort();

    await expect(
      assertLinearBotLinkAuthorized({
        state: stateWithClient as never,
        platformIntegration: integration as never,
        kiloUserId,
        signal: controller.signal,
        deadlineMs: Date.now() + 60_000,
      })
    ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(scanIterator).not.toHaveBeenCalled();
  });

  test('fails closed when the fallback scan exceeds its key budget', async () => {
    const { state } = createState();
    const keys = Array.from(
      { length: 1001 },
      (_, index) => `chat-sdk:cache:identity:linear:${identity.teamId}:member-${index}`
    );
    const mGet = jest.fn(async (batch: string[]) => batch.map(() => null));
    const stateWithClient = {
      ...state,
      getClient: async () => ({
        async *scanIterator() {
          for (let index = 0; index < keys.length; index += 100) {
            yield keys.slice(index, index + 100);
          }
        },
        mGet,
      }),
    };

    await expect(
      assertLinearBotLinkAuthorized({
        state: stateWithClient as never,
        platformIntegration: integration as never,
        kiloUserId,
        deadlineMs: Date.now() + 60_000,
      })
    ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(mGet).toHaveBeenCalledTimes(10);
    expect(mockFindUserById).not.toHaveBeenCalled();
  });
});
