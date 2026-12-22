import type { Lock } from 'chat';
import { TRPCError } from '@trpc/server';
import {
  assertOrganizationSso,
  resolveSsoAuthorityForDomain,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { botIdentityRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { linkKiloUser, LINEAR_BOT_LINK_TTL_MS } from '@/lib/bot-identity';
import {
  authorizeLinearBotLink,
  LinearBotLinkAuthorizationUnavailable,
  LinearBotLinkReconnectRequired,
} from './linear-authorization';

jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: jest.fn(async () => undefined),
  resolveSsoAuthorityForDomain: jest.fn(async () => ({
    status: 'not_required',
    domain: 'example.com',
  })),
}));

const mockedAssertOrganizationSso = jest.mocked(assertOrganizationSso);
const mockedResolveSsoAuthorityForDomain = jest.mocked(resolveSsoAuthorityForDomain);

function makeState() {
  const values = new Map<string, unknown>();
  const deletes: string[] = [];
  const locks = new Map<string, string>();
  let lockCounter = 0;
  return {
    values,
    deletes,
    state: {
      set: async (key: string, value: unknown) => {
        values.set(key, value);
      },
      get: async (key: string) => values.get(key),
      delete: async (key: string) => {
        deletes.push(key);
        values.delete(key);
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
    },
  };
}

const identity = { platform: 'linear' as const, teamId: 'linear-org-1', userId: 'linear-user-1' };
const integration = {
  id: 'integration-1',
  platform: 'linear' as const,
  platform_installation_id: 'linear-org-1',
  owned_by_organization_id: 'org-1',
};
const user = {
  id: 'kilo-user-1',
  google_user_email: 'user@example.com',
  web_session_pepper: 'web-pepper-1',
  api_token_pepper: 'api-pepper-1',
};
const linkOptions = {
  integrationId: 'integration-1',
  organizationId: 'org-1',
  user,
  ssoContext: { browserSso: { ssoOrganizationId: 'org-1' } },
};

async function storeLink(state: ReturnType<typeof makeState>['state']) {
  await linkKiloUser(state as never, identity, user.id, linkOptions as never);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockedAssertOrganizationSso.mockResolvedValue(undefined);
  mockedResolveSsoAuthorityForDomain.mockResolvedValue({
    status: 'not_required',
    domain: 'example.com',
  });
});

it('accepts a current link and enforces live organization and domain SSO policy', async () => {
  const { state } = makeState();
  await storeLink(state);

  await expect(
    authorizeLinearBotLink({
      state: state as never,
      identity,
      platformIntegration: integration as never,
      user: user as never,
    })
  ).resolves.toMatchObject({ userId: user.id });

  expect(mockedAssertOrganizationSso).toHaveBeenCalledWith(
    { browserSso: { ssoOrganizationId: 'org-1' } },
    'org-1'
  );
  expect(mockedResolveSsoAuthorityForDomain).toHaveBeenCalledWith('example.com');
});

it('refuses and unlinks when the session pepper was rotated', async () => {
  const { state, values, deletes } = makeState();
  await storeLink(state);
  const key = botIdentityRedisKey('linear', identity.teamId, identity.userId);

  await expect(
    authorizeLinearBotLink({
      state: state as never,
      identity,
      platformIntegration: integration as never,
      user: { ...user, web_session_pepper: 'web-pepper-2' } as never,
    })
  ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);

  expect(deletes).toContain(key);
  expect(values.has(key)).toBe(false);
});

it('refuses and unlinks when the API token pepper was rotated', async () => {
  const { state, deletes } = makeState();
  await storeLink(state);

  await expect(
    authorizeLinearBotLink({
      state: state as never,
      identity,
      platformIntegration: integration as never,
      user: { ...user, api_token_pepper: 'api-pepper-2' } as never,
    })
  ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);

  expect(deletes).toHaveLength(1);
});

it.each([
  ['no provenance', {}],
  ['a UTS family with only browser provenance', { userBearerFamily: 'uts', browserSso: {} }],
])('rejects and removes a stored link with %s', async (_label, ssoContext) => {
  const { state, values } = makeState();
  const key = botIdentityRedisKey('linear', identity.teamId, identity.userId);
  await storeLink(state);
  const record = values.get(key) as Record<string, unknown>;
  values.set(key, { ...record, ssoContext });

  await expect(
    authorizeLinearBotLink({
      state: state as never,
      identity,
      platformIntegration: integration as never,
      user: user as never,
    })
  ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);

  expect(values.has(key)).toBe(false);
});

it("rejects a stale caller without deleting another user's current link", async () => {
  const { state, values, deletes } = makeState();
  const key = botIdentityRedisKey('linear', identity.teamId, identity.userId);
  await linkKiloUser(state as never, identity, 'kilo-user-2', {
    ...linkOptions,
    user: { web_session_pepper: 'replacement-web', api_token_pepper: 'replacement-api' },
  } as never);
  const replacement = values.get(key);

  await expect(
    authorizeLinearBotLink({
      state: state as never,
      identity,
      platformIntegration: integration as never,
      user: user as never,
    })
  ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);

  expect(deletes).toHaveLength(0);
  expect(values.get(key)).toBe(replacement);
});

it('conditionally unlinks only the stale link record that was checked', async () => {
  const { state, values } = makeState();
  const key = botIdentityRedisKey('linear', identity.teamId, identity.userId);
  await storeLink(state);
  const checkedRecord = values.get(key);
  await linkKiloUser(state as never, identity, 'kilo-user-2', {
    ...linkOptions,
    user: { web_session_pepper: 'replacement-web', api_token_pepper: 'replacement-api' },
  } as never);
  const replacement = values.get(key);
  let reads = 0;
  const read = state.get;
  state.get = async keyToRead => {
    if (keyToRead !== key) return read(keyToRead);
    reads += 1;
    return reads === 1 ? checkedRecord : replacement;
  };

  await expect(
    authorizeLinearBotLink({
      state: state as never,
      identity,
      platformIntegration: integration as never,
      user: { ...user, web_session_pepper: 'web-pepper-2' } as never,
    })
  ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);

  expect(reads).toBe(2);
  expect(values.get(key)).toBe(replacement);
});

it('refuses and unlinks a link when live organization SSO is required and the link lacks SSO provenance', async () => {
  const { state, values } = makeState();
  await linkKiloUser(state as never, identity, user.id, {
    ...linkOptions,
    ssoContext: { browserSso: {} },
  } as never);
  mockedAssertOrganizationSso.mockRejectedValueOnce(
    new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
  );

  await expect(
    authorizeLinearBotLink({
      state: state as never,
      identity,
      platformIntegration: integration as never,
      user: user as never,
    })
  ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);

  expect(values.has(botIdentityRedisKey('linear', identity.teamId, identity.userId))).toBe(false);
});

it('enforces a domain SSO authority discovered after linking', async () => {
  const { state } = makeState();
  await storeLink(state);
  mockedResolveSsoAuthorityForDomain.mockResolvedValueOnce({
    status: 'required',
    domain: 'example.com',
    sourceOrganizationId: 'org-domain',
    workosOrganizationId: 'workos-org',
  });
  mockedAssertOrganizationSso
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

  await expect(
    authorizeLinearBotLink({
      state: state as never,
      identity,
      platformIntegration: integration as never,
      user: user as never,
    })
  ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);

  expect(mockedAssertOrganizationSso).toHaveBeenLastCalledWith(
    linkOptions.ssoContext,
    'org-domain'
  );
});

it('fails closed without unlinking on a transient SSO policy lookup error', async () => {
  const { state, values } = makeState();
  await storeLink(state);
  mockedAssertOrganizationSso.mockRejectedValueOnce(
    new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Organization SSO policy is unavailable',
    })
  );

  await expect(
    authorizeLinearBotLink({
      state: state as never,
      identity,
      platformIntegration: integration as never,
      user: user as never,
    })
  ).rejects.toBeInstanceOf(LinearBotLinkAuthorizationUnavailable);

  expect(values.has(botIdentityRedisKey('linear', identity.teamId, identity.userId))).toBe(true);
});

it('fails closed without unlinking when the domain SSO lookup throws', async () => {
  const { state, values } = makeState();
  await storeLink(state);
  mockedResolveSsoAuthorityForDomain.mockRejectedValueOnce(new Error('db unavailable'));

  await expect(
    authorizeLinearBotLink({
      state: state as never,
      identity,
      platformIntegration: integration as never,
      user: user as never,
    })
  ).rejects.toBeInstanceOf(LinearBotLinkAuthorizationUnavailable);

  expect(values.has(botIdentityRedisKey('linear', identity.teamId, identity.userId))).toBe(true);
});

it('records the bounded 30-day expiry on the link', async () => {
  const { state, values } = makeState();
  await storeLink(state);
  const record = values.get(botIdentityRedisKey('linear', identity.teamId, identity.userId)) as {
    expiresAt: number;
    createdAt: number;
  };
  expect(record.expiresAt - record.createdAt).toBe(LINEAR_BOT_LINK_TTL_MS);
});
