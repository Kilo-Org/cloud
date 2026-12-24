import { beforeEach, describe, expect, test } from '@jest/globals';
import type { StateAdapter } from 'chat';
import {
  assertLinearBotLinkAuthorized,
  LINEAR_LINK_AUTHORIZATION_TTL_MS,
  LinearBotLinkAuthorizationUnavailableError,
  LinearBotLinkReconnectRequired,
  linearLinkAuthorizationKey,
  recordLinearBotLinkAuthorization,
} from './linear-link-authorization';
import type {
  EffectiveOrganizationSsoPolicy,
  SsoDomainAuthority,
} from '@kilocode/app-shared/organizations/sso-policy';
import { botIdentityRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import type * as AuthConstants from '@kilocode/web-shared/lib/auth/constants';

const mockResolveEffectiveOrganizationSsoPolicy = jest.fn<
  Promise<EffectiveOrganizationSsoPolicy>,
  [string]
>();
const mockResolveSsoAuthorityForDomain = jest.fn<Promise<SsoDomainAuthority>, [string]>();
const mockIsGmailDomain = jest.fn((domain: string | null | undefined) => domain === null);
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  resolveEffectiveOrganizationSsoPolicy: (organizationId: string) =>
    mockResolveEffectiveOrganizationSsoPolicy(organizationId),
  resolveSsoAuthorityForDomain: (domain: string) => mockResolveSsoAuthorityForDomain(domain),
}));
jest.mock('@kilocode/web-shared/lib/auth/constants', () => ({
  ...jest.requireActual<typeof AuthConstants>('@kilocode/web-shared/lib/auth/constants'),
  isGmailDomain: (domain: string | null | undefined) => mockIsGmailDomain(domain),
}));

const USER_ID = 'kilo-user-1';
const INTEGRATION_ID = 'pi-linear-1';
const LINEAR_ORGANIZATION_ID = 'linear-org-1';
const KILO_ORGANIZATION_ID = 'org-1';
const LINEAR_USER_ID = 'linear-user-1';

type MemoryState = {
  values: Map<string, unknown>;
  setCalls: { key: string; ttlMs: number }[];
  get: jest.Mock;
  set: jest.Mock;
  delete: jest.Mock;
};

function createMemoryState(): MemoryState {
  const values = new Map<string, unknown>();
  const setCalls: { key: string; ttlMs: number }[] = [];
  return {
    values,
    setCalls,
    get: jest.fn(async (key: string) => values.get(key) ?? null),
    set: jest.fn(async (key: string, value: unknown, ttlMs?: number) => {
      values.set(key, value);
      setCalls.push({ key, ttlMs: ttlMs ?? 0 });
    }),
    delete: jest.fn(async (key: string) => {
      values.delete(key);
    }),
  };
}

function createRawLinkState(initialRaw: Record<string, string>) {
  const rawValues = new Map(Object.entries(initialRaw));
  const client = {
    get: async (rawKey: string) => rawValues.get(rawKey) ?? null,
    eval: async (
      _script: string,
      input: { keys: string[]; arguments: string[] }
    ): Promise<number> => {
      const auth = rawValues.get(input.keys[0]!) ?? null;
      const [expectedAuth, requiresAbsent, deleteIdentity, identityExpected] = input.arguments;
      if (requiresAbsent === '1') {
        if (auth !== null) return 0;
      } else {
        if (auth !== expectedAuth) return 0;
        rawValues.delete(input.keys[0]!);
      }
      if (deleteIdentity === '1' && rawValues.get(input.keys[1]!) === identityExpected) {
        rawValues.delete(input.keys[1]!);
      }
      return 1;
    },
    del: async (keys: string[]) => {
      for (const key of keys) rawValues.delete(key);
    },
  };
  const state = {
    get: jest.fn(async (key: string) => {
      const raw = rawValues.get(`chat-sdk:cache:${key}`);
      if (raw === undefined) return null;
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    }),
    set: jest.fn(async (key: string, value: unknown) => {
      rawValues.set(`chat-sdk:cache:${key}`, JSON.stringify(value));
    }),
    delete: jest.fn(async (key: string) => {
      rawValues.delete(`chat-sdk:cache:${key}`);
    }),
    getClient: async () => client,
  };
  return { state, rawValues };
}

async function record(
  state: MemoryState,
  overrides: Partial<Parameters<typeof recordLinearBotLinkAuthorization>[0]> = {}
) {
  return await recordLinearBotLinkAuthorization({
    state: state as unknown as StateAdapter,
    identity: {
      platform: 'linear',
      teamId: LINEAR_ORGANIZATION_ID,
      userId: LINEAR_USER_ID,
    },
    integrationId: INTEGRATION_ID,
    organizationId: LINEAR_ORGANIZATION_ID,
    userId: USER_ID,
    webSessionPepper: 'web-pepper',
    apiTokenPepper: 'api-pepper',
    browserSso: {},
    now: 1_000,
    ...overrides,
  });
}

function assertAuthorized(
  state: MemoryState,
  overrides: Partial<Parameters<typeof assertLinearBotLinkAuthorized>[0]> = {}
) {
  return assertLinearBotLinkAuthorized({
    state: state as unknown as StateAdapter,
    platform: 'linear',
    adapter: 'linear',
    integrationId: INTEGRATION_ID,
    organizationId: LINEAR_ORGANIZATION_ID,
    ownerOrganizationId: KILO_ORGANIZATION_ID,
    providerAccountId: LINEAR_USER_ID,
    subject: USER_ID,
    user: { web_session_pepper: 'web-pepper', api_token_pepper: 'api-pepper' },
    now: 2_000,
    ...overrides,
  });
}

beforeEach(() => {
  mockResolveEffectiveOrganizationSsoPolicy.mockReset();
  mockResolveEffectiveOrganizationSsoPolicy.mockResolvedValue({
    status: 'not_required',
    organizationId: KILO_ORGANIZATION_ID,
  });
  mockResolveSsoAuthorityForDomain.mockReset();
  mockResolveSsoAuthorityForDomain.mockResolvedValue({
    status: 'not_required',
    domain: 'example.com',
  });
  mockIsGmailDomain.mockReset();
  mockIsGmailDomain.mockReturnValue(false);
});

describe('Linear bot link authorization', () => {
  test('records bindings and a non-sliding hard expiry that reads do not renew', async () => {
    const state = createMemoryState();
    const recordValue = await record(state);

    expect(recordValue.expiresAt).toBe(1_000 + LINEAR_LINK_AUTHORIZATION_TTL_MS);
    expect(recordValue.browserSessionPepperBinding).not.toContain('web-pepper');
    expect(recordValue.apiTokenPepperBinding).not.toContain('api-pepper');
    expect(state.setCalls).toEqual([
      {
        key: linearLinkAuthorizationKey({
          integrationId: INTEGRATION_ID,
          organizationId: LINEAR_ORGANIZATION_ID,
          providerAccountId: LINEAR_USER_ID,
        }),
        ttlMs: LINEAR_LINK_AUTHORIZATION_TTL_MS,
      },
    ]);

    await assertAuthorized(state, { now: 1_000 + LINEAR_LINK_AUTHORIZATION_TTL_MS - 1 });
    expect(state.setCalls).toHaveLength(1);

    await expect(
      assertAuthorized(state, { now: 1_000 + LINEAR_LINK_AUTHORIZATION_TTL_MS })
    ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(state.values.size).toBe(0);
    expect(state.setCalls).toHaveLength(1);
  });

  test.each([
    ['web_session_pepper', { web_session_pepper: 'rotated-web-pepper' }],
    ['api_token_pepper', { api_token_pepper: 'rotated-api-pepper' }],
  ] as const)('invalidates the link when %s rotates', async (_name, user) => {
    const state = createMemoryState();
    await record(state);

    await expect(
      assertAuthorized(state, {
        user: { web_session_pepper: 'web-pepper', api_token_pepper: 'api-pepper', ...user },
      })
    ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(state.values.size).toBe(0);
  });

  test('rejects missing, malformed, or mismatched bindings and clears the record', async () => {
    const state = createMemoryState();
    await record(state);
    const key = linearLinkAuthorizationKey({
      integrationId: INTEGRATION_ID,
      organizationId: LINEAR_ORGANIZATION_ID,
      providerAccountId: LINEAR_USER_ID,
    });

    state.values.set(key, 'not-an-object');
    await expect(assertAuthorized(state)).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(state.values.size).toBe(0);

    await record(state);
    await expect(assertAuthorized(state, { subject: 'other-user' })).rejects.toBeInstanceOf(
      LinearBotLinkReconnectRequired
    );

    await record(state);
    await expect(
      assertAuthorized(state, { integrationId: 'other-integration' })
    ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);

    await record(state);
    await expect(assertAuthorized(state, { platform: 'slack' })).rejects.toBeInstanceOf(
      LinearBotLinkReconnectRequired
    );
    await expect(assertAuthorized(state, { adapter: 'slack' })).rejects.toBeInstanceOf(
      LinearBotLinkReconnectRequired
    );
    const identityKey = botIdentityRedisKey('linear', LINEAR_ORGANIZATION_ID, LINEAR_USER_ID);
    state.values.set(identityKey, USER_ID);
    await expect(assertAuthorized(state, { providerAccountId: undefined })).rejects.toBeInstanceOf(
      LinearBotLinkAuthorizationUnavailableError
    );
    expect(state.values.size).toBe(2);
  });

  test('does not clear a link owned by another Kilo account', async () => {
    const state = createMemoryState();
    await record(state);
    const identityKey = botIdentityRedisKey('linear', LINEAR_ORGANIZATION_ID, LINEAR_USER_ID);
    state.values.set(identityKey, USER_ID);

    await expect(assertAuthorized(state, { subject: 'other-user' })).rejects.toBeInstanceOf(
      LinearBotLinkReconnectRequired
    );
    expect(state.values.size).toBe(2);
  });

  test('keeps a concurrent re-link when clearing a rejected record', async () => {
    const state = createMemoryState();
    const stored = await record(state);
    const key = linearLinkAuthorizationKey({
      integrationId: INTEGRATION_ID,
      organizationId: LINEAR_ORGANIZATION_ID,
      providerAccountId: LINEAR_USER_ID,
    });
    const rawKey = `chat-sdk:cache:${key}`;
    const identityKey = botIdentityRedisKey('linear', LINEAR_ORGANIZATION_ID, LINEAR_USER_ID);
    const identityRawKey = `chat-sdk:cache:${identityKey}`;
    const expectedRaw = JSON.stringify(stored);
    let currentRaw = expectedRaw;
    const evalCalls: { keys: string[]; arguments: string[] }[] = [];
    const stateWithClient = {
      ...state,
      getClient: async () => ({
        get: async (requested: string) => (requested === rawKey ? currentRaw : null),
        eval: async (_script: string, input: { keys: string[]; arguments: string[] }) => {
          evalCalls.push(input);
          currentRaw = JSON.stringify({ ...stored, userId: 'relinked-user' });
          state.values.set(key, { ...stored, userId: 'relinked-user' });
          if (input.keys[0] !== rawKey || currentRaw !== input.arguments[0]) return 0;
          state.values.delete(key);
          return 1;
        },
      }),
    };

    await expect(
      assertAuthorized(stateWithClient, {
        now: 1_000 + LINEAR_LINK_AUTHORIZATION_TTL_MS,
      })
    ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(evalCalls).toEqual([
      { keys: [rawKey, identityRawKey], arguments: [expectedRaw, '0', '0', ''] },
    ]);
    expect(state.values.size).toBe(1);
  });

  test('clears the authorization record and identity mapping in one conditional transition', async () => {
    const memoryState = createMemoryState();
    const stored = await record(memoryState);
    const key = linearLinkAuthorizationKey({
      integrationId: INTEGRATION_ID,
      organizationId: LINEAR_ORGANIZATION_ID,
      providerAccountId: LINEAR_USER_ID,
    });
    const rawKey = `chat-sdk:cache:${key}`;
    const identityKey = botIdentityRedisKey('linear', LINEAR_ORGANIZATION_ID, LINEAR_USER_ID);
    const identityRawKey = `chat-sdk:cache:${identityKey}`;
    const { state, rawValues } = createRawLinkState({
      [rawKey]: JSON.stringify(stored),
      [identityRawKey]: USER_ID,
    });

    await expect(
      assertAuthorized(state as unknown as MemoryState, {
        now: 1_000 + LINEAR_LINK_AUTHORIZATION_TTL_MS,
      })
    ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(rawValues.size).toBe(0);
  });

  test('keeps a fresh same-user link when a stale check resolves concurrently', async () => {
    const memoryState = createMemoryState();
    const stored = await record(memoryState);
    const key = linearLinkAuthorizationKey({
      integrationId: INTEGRATION_ID,
      organizationId: LINEAR_ORGANIZATION_ID,
      providerAccountId: LINEAR_USER_ID,
    });
    const rawKey = `chat-sdk:cache:${key}`;
    const identityKey = botIdentityRedisKey('linear', LINEAR_ORGANIZATION_ID, LINEAR_USER_ID);
    const identityRawKey = `chat-sdk:cache:${identityKey}`;
    const { state, rawValues } = createRawLinkState({
      [rawKey]: JSON.stringify(stored),
      [identityRawKey]: USER_ID,
    });
    const freshRecord = { ...stored, expiresAt: stored.expiresAt + 1_000 };
    const client = await state.getClient();
    const runScript = client.eval;
    client.eval = async (script, input) => {
      rawValues.set(rawKey, JSON.stringify(freshRecord));
      rawValues.set(identityRawKey, USER_ID);
      return await runScript(script, input);
    };

    await expect(
      assertAuthorized(state as unknown as MemoryState, {
        now: 1_000 + LINEAR_LINK_AUTHORIZATION_TTL_MS,
      })
    ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(rawValues.get(rawKey)).toBe(JSON.stringify(freshRecord));
    expect(rawValues.get(identityRawKey)).toBe(USER_ID);
  });

  test('keeps a fresh same-user link when a stale check observed no record', async () => {
    const key = linearLinkAuthorizationKey({
      integrationId: INTEGRATION_ID,
      organizationId: LINEAR_ORGANIZATION_ID,
      providerAccountId: LINEAR_USER_ID,
    });
    const rawKey = `chat-sdk:cache:${key}`;
    const identityKey = botIdentityRedisKey('linear', LINEAR_ORGANIZATION_ID, LINEAR_USER_ID);
    const identityRawKey = `chat-sdk:cache:${identityKey}`;
    const { state, rawValues } = createRawLinkState({ [identityRawKey]: USER_ID });
    const freshRecord = {
      userId: USER_ID,
      integrationId: INTEGRATION_ID,
      organizationId: LINEAR_ORGANIZATION_ID,
      browserSessionPepperBinding: 'fresh-web-pepper-binding',
      apiTokenPepperBinding: 'fresh-api-pepper-binding',
      browserSso: {},
      expiresAt: 1_000 + LINEAR_LINK_AUTHORIZATION_TTL_MS,
    };
    const client = await state.getClient();
    const runScript = client.eval;
    client.eval = async (script, input) => {
      rawValues.set(rawKey, JSON.stringify(freshRecord));
      rawValues.set(identityRawKey, USER_ID);
      return await runScript(script, input);
    };

    await expect(assertAuthorized(state as unknown as MemoryState)).rejects.toBeInstanceOf(
      LinearBotLinkReconnectRequired
    );
    expect(rawValues.get(rawKey)).toBe(JSON.stringify(freshRecord));
    expect(rawValues.get(identityRawKey)).toBe(USER_ID);
  });

  test('leaves an identity mapping that points to another Kilo user', async () => {
    const state = createMemoryState();
    await record(state, { now: 1_000 });
    const identityKey = botIdentityRedisKey('linear', LINEAR_ORGANIZATION_ID, LINEAR_USER_ID);
    state.values.set(identityKey, 'another-user');

    await expect(
      assertAuthorized(state, { now: 1_000 + LINEAR_LINK_AUTHORIZATION_TTL_MS })
    ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(state.values.get(identityKey)).toBe('another-user');
  });

  test('keeps a raw identity mapping that points to another Kilo user', async () => {
    const memoryState = createMemoryState();
    const stored = await record(memoryState);
    const key = linearLinkAuthorizationKey({
      integrationId: INTEGRATION_ID,
      organizationId: LINEAR_ORGANIZATION_ID,
      providerAccountId: LINEAR_USER_ID,
    });
    const rawKey = `chat-sdk:cache:${key}`;
    const identityKey = botIdentityRedisKey('linear', LINEAR_ORGANIZATION_ID, LINEAR_USER_ID);
    const identityRawKey = `chat-sdk:cache:${identityKey}`;
    const { state, rawValues } = createRawLinkState({
      [rawKey]: JSON.stringify(stored),
      [identityRawKey]: 'another-user',
    });

    await expect(
      assertAuthorized(state as unknown as MemoryState, {
        now: 1_000 + LINEAR_LINK_AUTHORIZATION_TTL_MS,
      })
    ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(rawValues.has(rawKey)).toBe(false);
    expect(rawValues.get(identityRawKey)).toBe('another-user');
  });

  test('clears only a still-matching rejected record', async () => {
    const state = createMemoryState();
    const stored = await record(state);
    const key = linearLinkAuthorizationKey({
      integrationId: INTEGRATION_ID,
      organizationId: LINEAR_ORGANIZATION_ID,
      providerAccountId: LINEAR_USER_ID,
    });
    const rawKey = `chat-sdk:cache:${key}`;
    const expectedRaw = JSON.stringify(stored);
    const stateWithClient = {
      ...state,
      getClient: async () => ({
        get: async () => expectedRaw,
        eval: async (_script: string, input: { keys: string[]; arguments: string[] }) => {
          if (input.keys[0] !== rawKey || input.arguments[0] !== expectedRaw) return 0;
          state.values.delete(key);
          return 1;
        },
      }),
    };

    await expect(
      assertAuthorized(stateWithClient, {
        now: 1_000 + LINEAR_LINK_AUTHORIZATION_TTL_MS,
      })
    ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(state.values.size).toBe(0);
  });

  test('evaluates the live organization SSO policy against recorded browser provenance', async () => {
    const state = createMemoryState();
    await record(state, {
      browserSso: { ssoOrganizationId: KILO_ORGANIZATION_ID },
    });
    mockResolveEffectiveOrganizationSsoPolicy.mockResolvedValueOnce({
      status: 'required',
      organizationId: KILO_ORGANIZATION_ID,
      source: 'self',
      sourceOrganizationId: KILO_ORGANIZATION_ID,
      domains: ['example.com'],
    });

    await expect(assertAuthorized(state)).resolves.toMatchObject({
      userId: USER_ID,
      organizationId: LINEAR_ORGANIZATION_ID,
    });
    expect(mockResolveEffectiveOrganizationSsoPolicy).toHaveBeenCalledWith(KILO_ORGANIZATION_ID);
  });

  test('rejects a link whose SSO provenance no longer satisfies the live policy', async () => {
    const state = createMemoryState();
    await record(state, { browserSso: {} });
    mockResolveEffectiveOrganizationSsoPolicy.mockResolvedValueOnce({
      status: 'required',
      organizationId: KILO_ORGANIZATION_ID,
      source: 'self',
      sourceOrganizationId: KILO_ORGANIZATION_ID,
      domains: ['example.com'],
    });

    await expect(assertAuthorized(state)).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(state.values.size).toBe(0);
  });

  test('fails closed when the live SSO policy cannot be read and keeps the link', async () => {
    const state = createMemoryState();
    await record(state, {
      browserSso: { ssoOrganizationId: KILO_ORGANIZATION_ID },
    });
    mockResolveEffectiveOrganizationSsoPolicy.mockRejectedValueOnce(new Error('db down'));

    await expect(assertAuthorized(state)).rejects.toBeInstanceOf(
      LinearBotLinkAuthorizationUnavailableError
    );
    expect(state.values.size).toBe(1);
  });

  test('fails closed when the authorization store cannot be read', async () => {
    const state = createMemoryState();
    state.get.mockRejectedValueOnce(new Error('redis down'));

    await expect(assertAuthorized(state)).rejects.toBeInstanceOf(
      LinearBotLinkAuthorizationUnavailableError
    );
  });

  test('reports a misconfigured organization policy as unavailable and keeps the link', async () => {
    const state = createMemoryState();
    await record(state);
    mockResolveEffectiveOrganizationSsoPolicy.mockResolvedValueOnce({
      status: 'misconfigured',
      organizationId: KILO_ORGANIZATION_ID,
      reason: 'ambiguous_domain',
    });

    await expect(assertAuthorized(state)).rejects.toBeInstanceOf(
      LinearBotLinkAuthorizationUnavailableError
    );
    expect(state.values.size).toBe(1);
  });

  test('reports a misconfigured account domain policy as unavailable and keeps the link', async () => {
    const state = createMemoryState();
    await record(state);
    mockResolveSsoAuthorityForDomain.mockResolvedValueOnce({
      status: 'misconfigured',
      domain: 'example.com',
      reason: 'ambiguous_domain',
    });

    await expect(
      assertAuthorized(state, {
        ownerOrganizationId: null,
        user: {
          web_session_pepper: 'web-pepper',
          api_token_pepper: 'api-pepper',
          google_user_email: 'user@example.com',
        },
      })
    ).rejects.toBeInstanceOf(LinearBotLinkAuthorizationUnavailableError);
    expect(state.values.size).toBe(1);
  });

  test('evaluates the account domain policy for a personal integration', async () => {
    const state = createMemoryState();
    await record(state, { browserSso: { ssoOrganizationId: 'sso-org-1' } });
    mockResolveSsoAuthorityForDomain.mockResolvedValueOnce({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: 'sso-org-1',
      workosOrganizationId: null,
    });

    await expect(
      assertAuthorized(state, {
        ownerOrganizationId: null,
        user: {
          web_session_pepper: 'web-pepper',
          api_token_pepper: 'api-pepper',
          google_user_email: 'user@example.com',
        },
      })
    ).resolves.toMatchObject({ userId: USER_ID });
    expect(mockResolveEffectiveOrganizationSsoPolicy).not.toHaveBeenCalled();
    expect(mockResolveSsoAuthorityForDomain).toHaveBeenCalledWith('example.com');
  });

  test('rejects a personal link that no longer satisfies the account domain policy', async () => {
    const state = createMemoryState();
    await record(state, { browserSso: {} });
    mockResolveSsoAuthorityForDomain.mockResolvedValueOnce({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: 'sso-org-1',
      workosOrganizationId: null,
    });

    await expect(
      assertAuthorized(state, {
        ownerOrganizationId: null,
        user: {
          web_session_pepper: 'web-pepper',
          api_token_pepper: 'api-pepper',
          google_user_email: 'user@example.com',
        },
      })
    ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(state.values.size).toBe(0);
  });

  test('fails closed when the personal account domain policy cannot be read', async () => {
    const state = createMemoryState();
    await record(state, { browserSso: {} });
    mockResolveSsoAuthorityForDomain.mockRejectedValueOnce(new Error('db down'));

    await expect(
      assertAuthorized(state, {
        ownerOrganizationId: null,
        user: {
          web_session_pepper: 'web-pepper',
          api_token_pepper: 'api-pepper',
          google_user_email: 'user@example.com',
        },
      })
    ).rejects.toBeInstanceOf(LinearBotLinkAuthorizationUnavailableError);
    expect(state.values.size).toBe(1);
  });

  test('leaves exempt consumer domains outside the personal account domain policy', async () => {
    const state = createMemoryState();
    await record(state, { browserSso: {} });
    mockIsGmailDomain.mockReturnValueOnce(true);

    await expect(
      assertAuthorized(state, {
        ownerOrganizationId: null,
        user: {
          web_session_pepper: 'web-pepper',
          api_token_pepper: 'api-pepper',
          google_user_email: 'user@consumer.example.test',
        },
      })
    ).resolves.toMatchObject({ userId: USER_ID });
    expect(mockIsGmailDomain).toHaveBeenCalledWith('consumer.example.test');
    expect(mockResolveSsoAuthorityForDomain).not.toHaveBeenCalled();
  });
});
