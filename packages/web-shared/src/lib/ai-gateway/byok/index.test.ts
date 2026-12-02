// The Sentry client is the reporting boundary: the mock counts reports without sending them.
// Its function is created inside the factory because jest.mock is hoisted above const
// declarations; retrieve it with jest.requireMock instead.
jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureException: jest.fn(),
}));

// Decrypts read through the data key cache, which has its own tests; here every read is a miss so
// the fetch mock sees each KMS call.
jest.mock('@kilocode/web-shared/lib/redis', () => {
  const redisClient = {
    get: jest.fn(async () => null),
    set: jest.fn(async () => 'OK'),
    del: jest.fn(async () => 1),
  };
  return { getRedisClient: async () => redisClient };
});

import type * as SentryNextjs from '@sentry/nextjs';
import { afterEach, describe, expect, test } from '@jest/globals';
import { randomBytes } from 'crypto';
import {
  byokOwner,
  enabledStoredByokKeys,
  getBYOKforOrganization,
  getBYOKforUser,
  getByokCredentials,
  getByokKeyPriority,
  getByokKeyStates,
  getEnabledByokProviders,
  getOrganizationByokProviderIds,
  getStoredByokKeys,
  getUserByokProviderIds,
  NO_STORED_BYOK_KEYS,
  parseByokSettings,
  readByokPrivateProviderDefinition,
  servesCatalogModels,
  type ByokOwner,
  type StoredByokKeys,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import type { ByokKmsResult } from '@kilocode/web-shared/lib/ai-gateway/byok/kms-failure';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { UserByokProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { byok_api_keys, kilocode_users, organizations } from '@kilocode/db/schema';
import type { ByokApiKeySettings, ByokPrivateProviderDefinition } from '@kilocode/db/schema-types';
import {
  testByokEnvelope,
  useFakeByokKms,
} from '@kilocode/web-shared/tests/helpers/byok-kms.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { readJsonBody } from '@kilocode/web-shared/tests/helpers/request-body.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq, inArray } from 'drizzle-orm';

const mockedCaptureException = jest.requireMock<typeof SentryNextjs>('@sentry/nextjs')
  .captureException as unknown as jest.Mock;

useFakeByokKms();

/** The value of a result that must have opened its credentials. */
function opened<T>(result: ByokKmsResult<T>): T {
  if (!result.ok) throw new Error('expected the credentials to open', { cause: result.failure });
  return result.value;
}

/** The failure of a result that must not have opened its credentials. */
function failureOf<T>(result: ByokKmsResult<T>) {
  if (result.ok) throw new Error('expected the credentials not to open');
  return result.failure;
}

const createdUserIds: string[] = [];
const createdOrganizationIds: string[] = [];

async function createUser() {
  const user = await insertTestUser();
  createdUserIds.push(user.id);
  return user;
}

async function createOrganization(ownerId: string) {
  const organization = await createTestOrganization(
    `BYOK owner ${crypto.randomUUID()}`,
    ownerId,
    0
  );
  createdOrganizationIds.push(organization.id);
  return organization;
}

async function insertByokKey(
  owner: ByokOwner,
  createdBy: string,
  providerId: UserByokProviderId,
  createdAt: string,
  { isEnabled = true, settings = {} }: { isEnabled?: boolean; settings?: ByokApiKeySettings } = {}
) {
  const secret = `${providerId}-${crypto.randomUUID()}`;
  await db.insert(byok_api_keys).values({
    ...(owner.type === 'user' ? { kilo_user_id: owner.id } : { organization_id: owner.id }),
    provider_id: providerId,
    encrypted_api_key_envelope: testByokEnvelope(secret),
    created_by: createdBy,
    created_at: createdAt,
    is_enabled: isEnabled,
    settings,
  });
  return secret;
}

afterEach(async () => {
  if (createdUserIds.length > 0) {
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, createdUserIds));
    createdUserIds.length = 0;
  }
  if (createdOrganizationIds.length > 0) {
    await db.delete(organizations).where(inArray(organizations.id, createdOrganizationIds));
    createdOrganizationIds.length = 0;
  }
});

describe('getBYOKforUser', () => {
  test('returns only the user enabled keys in creation order', async () => {
    const user = await createUser();
    const otherUser = await createUser();
    const anthropicSecret = await insertByokKey(
      { type: 'user', id: user.id },
      user.id,
      'anthropic',
      '2026-01-02T00:00:00.000Z'
    );
    const minimaxSecret = await insertByokKey(
      { type: 'user', id: user.id },
      user.id,
      'minimax',
      '2026-01-01T00:00:00.000Z'
    );
    await insertByokKey(
      { type: 'user', id: user.id },
      user.id,
      'openai',
      '2026-01-03T00:00:00.000Z',
      { isEnabled: false }
    );
    await insertByokKey(
      { type: 'user', id: otherUser.id },
      otherUser.id,
      'zai',
      '2026-01-04T00:00:00.000Z'
    );

    const byok = opened(
      await getBYOKforUser(db, user.id, ['openai', 'minimax', 'anthropic', 'zai'])
    );

    expect(byok?.map(entry => entry.providerId)).toEqual(['minimax', 'anthropic']);
    expect(byok?.map(entry => entry.decryptedAPIKey)).toEqual([minimaxSecret, anthropicSecret]);
    expect((await getUserByokProviderIds(db, user.id)).sort()).toEqual(['anthropic', 'minimax']);
    expect(await getUserByokProviderIds(db, otherUser.id)).toEqual(['zai']);
  });

  test('returns prioritized keys first, then the rest in creation order', async () => {
    const user = await createUser();
    const owner = { type: 'user', id: user.id } as const;
    await insertByokKey(owner, user.id, 'minimax', '2026-01-01T00:00:00.000Z');
    await insertByokKey(owner, user.id, 'anthropic', '2026-01-02T00:00:00.000Z', {
      settings: { priority: 1 },
    });
    await insertByokKey(owner, user.id, 'bedrock', '2026-01-03T00:00:00.000Z', {
      settings: { priority: 0, serve_catalog_models: false },
    });
    await insertByokKey(owner, user.id, 'zai', '2026-01-04T00:00:00.000Z');

    const byok = opened(
      await getBYOKforUser(db, user.id, ['anthropic', 'bedrock', 'minimax', 'zai'])
    );

    expect(byok?.map(({ providerId, priority }) => [providerId, priority])).toEqual([
      ['bedrock', 0],
      ['anthropic', 1],
      ['minimax', undefined],
      ['zai', undefined],
    ]);
    expect((await getByokKeyStates(db, owner)).map(key => key.providerId)).toEqual([
      'bedrock',
      'anthropic',
      'minimax',
      'zai',
    ]);
  });

  test('returns null for an empty provider list or a user without matching keys', async () => {
    const user = await createUser();
    const userWithoutKeys = await createUser();
    await insertByokKey(
      { type: 'user', id: user.id },
      user.id,
      'anthropic',
      '2026-01-01T00:00:00.000Z'
    );

    expect(opened(await getBYOKforUser(db, user.id, []))).toBeNull();
    expect(opened(await getBYOKforUser(db, user.id, ['zai']))).toBeNull();
    expect(opened(await getBYOKforUser(db, userWithoutKeys.id, ['anthropic']))).toBeNull();
    await expect(getUserByokProviderIds(db, userWithoutKeys.id)).resolves.toEqual([]);
  });
});

describe('getBYOKforOrganization', () => {
  test('returns only the organization enabled keys in creation order', async () => {
    const owner = await createUser();
    const otherOwner = await createUser();
    const organization = await createOrganization(owner.id);
    const otherOrganization = await createOrganization(otherOwner.id);
    const anthropicSecret = await insertByokKey(
      { type: 'organization', id: organization.id },
      owner.id,
      'anthropic',
      '2026-01-02T00:00:00.000Z'
    );
    const minimaxSecret = await insertByokKey(
      { type: 'organization', id: organization.id },
      owner.id,
      'minimax',
      '2026-01-01T00:00:00.000Z'
    );
    await insertByokKey(
      { type: 'organization', id: organization.id },
      owner.id,
      'openai',
      '2026-01-03T00:00:00.000Z',
      { isEnabled: false }
    );
    await insertByokKey(
      { type: 'organization', id: otherOrganization.id },
      otherOwner.id,
      'zai',
      '2026-01-04T00:00:00.000Z'
    );

    const byok = opened(
      await getBYOKforOrganization(db, organization.id, ['openai', 'minimax', 'anthropic', 'zai'])
    );

    expect(byok?.map(entry => entry.providerId)).toEqual(['minimax', 'anthropic']);
    expect(byok?.map(entry => entry.decryptedAPIKey)).toEqual([minimaxSecret, anthropicSecret]);
    expect((await getOrganizationByokProviderIds(db, organization.id)).sort()).toEqual([
      'anthropic',
      'minimax',
    ]);
    expect(await getOrganizationByokProviderIds(db, otherOrganization.id)).toEqual(['zai']);
  });

  test('accepts a transaction and returns null for an empty provider list or no keys', async () => {
    const owner = await createUser();
    const organization = await createOrganization(owner.id);
    const organizationWithoutKeys = await createOrganization(owner.id);
    await insertByokKey(
      { type: 'organization', id: organization.id },
      owner.id,
      'anthropic',
      '2026-01-01T00:00:00.000Z'
    );

    await expect(
      db.transaction(tx => getBYOKforOrganization(tx, organization.id, ['anthropic']))
    ).resolves.toEqual({
      ok: true,
      value: [{ decryptedAPIKey: expect.any(String), providerId: 'anthropic' }],
    });
    expect(opened(await getBYOKforOrganization(db, organization.id, []))).toBeNull();
    expect(
      opened(await getBYOKforOrganization(db, organizationWithoutKeys.id, ['anthropic']))
    ).toBeNull();
    await expect(getOrganizationByokProviderIds(db, organizationWithoutKeys.id)).resolves.toEqual(
      []
    );
  });
});

describe('byokOwner', () => {
  test('prefers the organization over the user', () => {
    expect(byokOwner('user-id', 'organization-id')).toEqual({
      type: 'organization',
      id: 'organization-id',
    });
    expect(byokOwner('user-id', undefined)).toEqual({ type: 'user', id: 'user-id' });
    expect(byokOwner('user-id', null)).toEqual({ type: 'user', id: 'user-id' });
  });
});

describe('servesCatalogModels', () => {
  test('is true only for stored settings that enable catalog mode', () => {
    expect(servesCatalogModels(parseByokSettings({ serve_catalog_models: true }))).toBe(true);
    expect(servesCatalogModels(parseByokSettings({ serve_catalog_models: false }))).toBe(false);
    expect(servesCatalogModels(parseByokSettings({}))).toBe(false);
    expect(servesCatalogModels(parseByokSettings(null))).toBe(false);
    expect(servesCatalogModels(parseByokSettings({ serve_catalog_models: 'true' }))).toBe(false);
  });
});

describe('parseByokSettings', () => {
  test('reads invalid or missing settings as empty', () => {
    expect(parseByokSettings({})).toEqual({});
    expect(parseByokSettings({ priority: 'x' })).toEqual({});
    expect(parseByokSettings(null)).toEqual({});
    expect(parseByokSettings({ serve_catalog_models: true, priority: 2 })).toEqual({
      serve_catalog_models: true,
      priority: 2,
    });
  });

  test('ignores a private provider definition that no longer parses', () => {
    const settings = {
      serve_catalog_models: true,
      priority: 2,
      private_provider: { name: 'Broken' },
    };
    const parsed = parseByokSettings(settings);
    expect(parsed).toEqual({ serve_catalog_models: true, priority: 2 });
    expect(servesCatalogModels(parsed)).toBe(true);
    expect(getByokKeyPriority(parsed)).toBe(2);
  });
});

describe('readByokPrivateProviderDefinition', () => {
  const definition: ByokPrivateProviderDefinition = {
    name: 'Acme',
    base_url: 'https://llm.acme.example/v1',
    api_kinds: ['chat_completions'],
    client_provider: 'openrouter',
    reasoning_format: 'reasoning-details',
    models: [
      { id: 'acme/coder', internal_id: 'coder', context_length: 10, max_completion_tokens: 5 },
    ],
  };

  test('reads the definition of an organization private provider key only', () => {
    const row = {
      provider_id: 'private-a1b2c3d4e5',
      organization_id: 'org-id',
      settings: { priority: 1, private_provider: definition },
    };
    expect(readByokPrivateProviderDefinition(row)).toEqual(definition);
    expect(readByokPrivateProviderDefinition({ ...row, organization_id: null })).toBeNull();
    expect(readByokPrivateProviderDefinition({ ...row, provider_id: 'anthropic' })).toBeNull();
  });

  test('drops a definition that no longer parses and logs it', () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});

    const read = readByokPrivateProviderDefinition({
      provider_id: 'private-a1b2c3d4e5',
      organization_id: 'org-id',
      settings: { private_provider: { name: 'Broken' } },
    });

    expect(read).toBeNull();
    expect(error).toHaveBeenCalledWith(
      '[byok] Ignoring a private provider key with an invalid definition',
      expect.objectContaining({ providerId: 'private-a1b2c3d4e5' })
    );
    error.mockRestore();
  });
});

describe('getEnabledByokProviders', () => {
  test('returns only the owner enabled keys with their catalog mode', async () => {
    const user = await createUser();
    const organization = await createOrganization(user.id);
    const userOwner = byokOwner(user.id, null);
    const organizationOwner = byokOwner(user.id, organization.id);
    await insertByokKey(userOwner, user.id, 'anthropic', '2026-01-01T00:00:00.000Z', {
      settings: { serve_catalog_models: true },
    });
    await insertByokKey(userOwner, user.id, 'minimax', '2026-01-02T00:00:00.000Z');
    await insertByokKey(userOwner, user.id, 'openai', '2026-01-03T00:00:00.000Z', {
      isEnabled: false,
      settings: { serve_catalog_models: true },
    });
    await insertByokKey(organizationOwner, user.id, 'zai', '2026-01-04T00:00:00.000Z', {
      settings: { serve_catalog_models: false },
    });

    const userProviders = await getEnabledByokProviders(db, userOwner);

    expect(userProviders.sort((a, b) => a.providerId.localeCompare(b.providerId))).toEqual([
      { providerId: 'anthropic', serveCatalogModels: true },
      { providerId: 'minimax', serveCatalogModels: false },
    ]);
    await expect(getEnabledByokProviders(db, organizationOwner)).resolves.toEqual([
      { providerId: 'zai', serveCatalogModels: false },
    ]);
  });
});

describe('enabledStoredByokKeys', () => {
  function stored(keys: StoredByokKeys['keys']): StoredByokKeys {
    return { keys, decrypt: async () => Promise.reject(new Error('not used')) };
  }

  test('keeps the enabled keys in stored order and drops the disabled ones', () => {
    expect(
      enabledStoredByokKeys(
        stored([
          { providerId: 'zai', serveCatalogModels: false, isEnabled: true, priority: 2 },
          { providerId: 'openai', serveCatalogModels: true, isEnabled: false },
          { providerId: 'anthropic', serveCatalogModels: true, isEnabled: true, priority: 0 },
          { providerId: 'minimax', serveCatalogModels: false, isEnabled: false },
          { providerId: 'moonshotai', serveCatalogModels: false, isEnabled: true },
        ])
      )
    ).toEqual([
      { providerId: 'zai', serveCatalogModels: false },
      { providerId: 'anthropic', serveCatalogModels: true },
      { providerId: 'moonshotai', serveCatalogModels: false },
    ]);
  });

  test('keeps the definition of a private provider key, which catalog lookups need', () => {
    const privateProvider = {
      name: 'Acme',
      base_url: 'https://llm.acme.example/v1',
      api_kinds: ['chat_completions' as const],
      client_provider: 'openrouter' as const,
      reasoning_format: 'reasoning-details' as const,
      models: [
        { id: 'acme/coder', internal_id: 'coder', context_length: 1, max_completion_tokens: 1 },
      ],
    };

    expect(
      enabledStoredByokKeys(
        stored([
          {
            providerId: 'private-a1b2c3d4e5',
            serveCatalogModels: true,
            isEnabled: true,
            privateProvider,
          },
        ])
      )
    ).toEqual([{ providerId: 'private-a1b2c3d4e5', serveCatalogModels: true, privateProvider }]);
  });

  test('returns nothing without keys or with only disabled keys', () => {
    expect(enabledStoredByokKeys(stored([]))).toEqual([]);
    expect(
      enabledStoredByokKeys(
        stored([{ providerId: 'openai', serveCatalogModels: false, isEnabled: false }])
      )
    ).toEqual([]);
  });

  test('lists what getEnabledByokProviders lists, from the one stored read', async () => {
    const user = await createUser();
    const owner = byokOwner(user.id, null);
    await insertByokKey(owner, user.id, 'anthropic', '2026-01-01T00:00:00.000Z', {
      settings: { serve_catalog_models: true, priority: 1 },
    });
    await insertByokKey(owner, user.id, 'minimax', '2026-01-02T00:00:00.000Z', {
      settings: { priority: 0 },
    });
    await insertByokKey(owner, user.id, 'openai', '2026-01-03T00:00:00.000Z', {
      isEnabled: false,
    });

    const enabled = enabledStoredByokKeys(await getStoredByokKeys(db, owner));

    expect(enabled).toEqual(await getEnabledByokProviders(db, owner));
    expect(enabled.map(key => key.providerId)).toEqual(['minimax', 'anthropic']);
  });
});

describe('NO_STORED_BYOK_KEYS', () => {
  test('holds no keys and decrypts none', async () => {
    expect(enabledStoredByokKeys(NO_STORED_BYOK_KEYS)).toEqual([]);
    await expect(NO_STORED_BYOK_KEYS.decrypt('openai')).rejects.toThrow(
      'No enabled BYOK key for openai'
    );
  });
});

describe('getByokCredentials', () => {
  test('returns the owner enabled keys for the providers in creation order', async () => {
    const user = await createUser();
    const organization = await createOrganization(user.id);
    const userOwner = byokOwner(user.id, null);
    const organizationOwner = byokOwner(user.id, organization.id);
    const anthropicSecret = await insertByokKey(
      userOwner,
      user.id,
      'anthropic',
      '2026-01-02T00:00:00.000Z',
      { settings: { serve_catalog_models: true } }
    );
    const minimaxSecret = await insertByokKey(
      userOwner,
      user.id,
      'minimax',
      '2026-01-01T00:00:00.000Z'
    );
    await insertByokKey(userOwner, user.id, 'openai', '2026-01-03T00:00:00.000Z', {
      isEnabled: false,
    });
    const organizationSecret = await insertByokKey(
      organizationOwner,
      user.id,
      'anthropic',
      '2026-01-04T00:00:00.000Z'
    );

    await expect(
      getByokCredentials(db, userOwner, ['openai', 'minimax', 'anthropic', 'zai'])
    ).resolves.toEqual({
      ok: true,
      value: [
        { decryptedAPIKey: minimaxSecret, providerId: 'minimax', serveCatalogModels: false },
        { decryptedAPIKey: anthropicSecret, providerId: 'anthropic', serveCatalogModels: true },
      ],
    });
    await expect(
      db.transaction(tx => getByokCredentials(tx, organizationOwner, ['anthropic', 'minimax']))
    ).resolves.toEqual({
      ok: true,
      value: [
        {
          decryptedAPIKey: organizationSecret,
          providerId: 'anthropic',
          serveCatalogModels: false,
        },
      ],
    });
    await expect(getByokCredentials(db, userOwner, [])).resolves.toEqual({ ok: true, value: [] });
    await expect(getByokCredentials(db, organizationOwner, ['openai'])).resolves.toEqual({
      ok: true,
      value: [],
    });
  });

  test('backs getBYOKforUser without exposing catalog mode', async () => {
    const user = await createUser();
    await insertByokKey(
      byokOwner(user.id, null),
      user.id,
      'anthropic',
      '2026-01-01T00:00:00.000Z',
      {
        settings: { serve_catalog_models: true, priority: 2 },
      }
    );

    await expect(getBYOKforUser(db, user.id, ['anthropic'])).resolves.toEqual({
      ok: true,
      value: [{ decryptedAPIKey: expect.any(String), providerId: 'anthropic', priority: 2 }],
    });
  });

  test('emits one credential shape across the routing and list paths', async () => {
    const user = await createUser();
    const owner = byokOwner(user.id, null);
    await insertByokKey(owner, user.id, 'anthropic', '2026-01-01T00:00:00.000Z', {
      settings: { serve_catalog_models: true, priority: 2 },
    });
    await insertByokKey(owner, user.id, 'minimax', '2026-01-02T00:00:00.000Z');
    const providers: UserByokProviderId[] = ['anthropic', 'minimax'];

    const [credentialsResult, rowsResult, stored] = await Promise.all([
      getByokCredentials(db, owner, providers),
      getBYOKforUser(db, user.id, providers),
      getStoredByokKeys(db, owner),
    ]);
    const credentials = opened(credentialsResult);
    const rows = opened(rowsResult);
    const decrypted = await Promise.all(
      stored.keys.map(async key => opened(await stored.decrypt(key.providerId)))
    );

    // A credential field added in one place must reach every consumer, and an undefined priority is
    // omitted by each of them: the own keys, not only the values, are the contract here.
    const ownKeys = (value: object) => Object.keys(value).sort();
    const fromList = credentials.map(({ serveCatalogModels: _catalog, ...rest }) => rest);
    expect(rows).toEqual(fromList);
    expect(decrypted).toEqual(fromList);
    expect(ownKeys(credentials[0])).toEqual([
      'decryptedAPIKey',
      'priority',
      'providerId',
      'serveCatalogModels',
    ]);
    expect(ownKeys(fromList[1])).toEqual(['decryptedAPIKey', 'providerId']);
    expect(ownKeys(decrypted[1])).toEqual(['decryptedAPIKey', 'providerId']);
  });
});

describe('getStoredByokKeys', () => {
  test('lists every key from one read and decrypts only the requested one from it', async () => {
    const user = await createUser();
    const owner = byokOwner(user.id, null);
    const syntheticSecret = await insertByokKey(
      owner,
      user.id,
      'synthetic',
      '2026-01-01T00:00:00.000Z',
      { settings: { serve_catalog_models: true, priority: 1 } }
    );
    await insertByokKey(owner, user.id, 'openai', '2026-01-02T00:00:00.000Z', {
      isEnabled: false,
    });
    // A key that cannot be decrypted, as during a KMS outage.
    await db.insert(byok_api_keys).values({
      kilo_user_id: user.id,
      provider_id: 'edenai',
      encrypted_api_key_envelope: testByokEnvelope(
        'unreadable',
        randomBytes(32).toString('base64')
      ),
      created_by: user.id,
      created_at: '2026-01-03T00:00:00.000Z',
    });
    mockedCaptureException.mockClear();

    const stored = await getStoredByokKeys(db, owner);
    expect(stored.keys).toEqual(await getByokKeyStates(db, owner));
    await db.delete(byok_api_keys).where(eq(byok_api_keys.kilo_user_id, user.id));

    await expect(stored.decrypt('synthetic')).resolves.toEqual({
      ok: true,
      value: { decryptedAPIKey: syntheticSecret, providerId: 'synthetic', priority: 1 },
    });
    expect(mockedCaptureException).not.toHaveBeenCalled();
    expect(failureOf(await stored.decrypt('edenai')).retryable).toBe(false);
    expect(mockedCaptureException).toHaveBeenCalledTimes(1);
    await expect(stored.decrypt('openai')).rejects.toThrow('No enabled BYOK key for openai');
    await expect(stored.decrypt('anthropic')).rejects.toThrow('No enabled BYOK key for anthropic');
  });
});

describe('envelope-encrypted BYOK rows', () => {
  const originalFetch = global.fetch;
  const originalUrl = process.env.BYOK_KMS_SERVICE_URL;
  const originalToken = process.env.BYOK_KMS_SERVICE_TOKEN;

  afterEach(() => {
    mockedCaptureException.mockClear();
    global.fetch = originalFetch;
    if (originalUrl === undefined) delete process.env.BYOK_KMS_SERVICE_URL;
    else process.env.BYOK_KMS_SERVICE_URL = originalUrl;
    if (originalToken === undefined) delete process.env.BYOK_KMS_SERVICE_TOKEN;
    else process.env.BYOK_KMS_SERVICE_TOKEN = originalToken;
  });

  async function insertEnvelopeRow(
    ownerId: string,
    secret: string,
    dek: string,
    providerId: UserByokProviderId = 'anthropic'
  ) {
    const [row] = await db
      .insert(byok_api_keys)
      .values({
        kilo_user_id: ownerId,
        provider_id: providerId,
        encrypted_api_key_envelope: testByokEnvelope(secret, dek),
        created_by: ownerId,
      })
      .returning({ id: byok_api_keys.id });
    return row.id;
  }

  test('decrypts through the KMS service with the row context', async () => {
    const user = await createUser();
    const secret = `anthropic-${crypto.randomUUID()}`;
    const dek = randomBytes(32).toString('base64');
    const keyId = await insertEnvelopeRow(user.id, secret, dek);
    process.env.BYOK_KMS_SERVICE_URL = 'http://kms.test';
    process.env.BYOK_KMS_SERVICE_TOKEN = 'token';
    const fetchMock = jest.fn(async () => Response.json({ data_key: dek }));
    global.fetch = fetchMock as unknown as typeof fetch;

    const byok = opened(await getBYOKforUser(db, user.id, ['anthropic']));

    expect(byok).toEqual([{ decryptedAPIKey: secret, providerId: 'anthropic' }]);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://kms.test/decrypt');
    expect(init.method).toBe('POST');
    expect(readJsonBody(init.body)).toEqual({
      key_id: keyId,
      owner_type: 'user',
      owner_id: user.id,
      provider_id: 'anthropic',
      wrapped_dek: 'wrapped',
      kms_key_id: 'alias/test',
      kms_key_version: '1',
    });
  });

  test('returns a failure when the KMS service is unconfigured', async () => {
    const user = await createUser();
    await insertEnvelopeRow(user.id, 'secret', randomBytes(32).toString('base64'));
    delete process.env.BYOK_KMS_SERVICE_URL;
    delete process.env.BYOK_KMS_SERVICE_TOKEN;
    const fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;

    const failure = failureOf(await getBYOKforUser(db, user.id, ['anthropic']));

    expect(failure.error).toEqual(
      expect.objectContaining({
        message: expect.stringContaining('BYOK_KMS_SERVICE_URL is required'),
      })
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('fails key resolution for a row that has no envelope', async () => {
    const user = await createUser();
    await db.insert(byok_api_keys).values({
      kilo_user_id: user.id,
      provider_id: 'anthropic',
      created_by: user.id,
    });

    await expect(getBYOKforUser(db, user.id, ['anthropic'])).rejects.toThrow(
      'has no encryption envelope'
    );
  });

  test('returns a non-retryable failure when the KMS service rejects the request', async () => {
    const user = await createUser();
    await insertEnvelopeRow(user.id, 'secret', randomBytes(32).toString('base64'));
    process.env.BYOK_KMS_SERVICE_URL = 'http://kms.test';
    process.env.BYOK_KMS_SERVICE_TOKEN = 'token';
    global.fetch = jest.fn(
      async () => new Response('{}', { status: 403 })
    ) as unknown as typeof fetch;

    const failure = failureOf(await getBYOKforUser(db, user.id, ['anthropic']));

    expect(failure.error).toEqual(
      expect.objectContaining({ message: expect.stringContaining('403') })
    );
    expect(failure.retryable).toBe(false);
  });

  test('keeps the keys that decrypt when another key fails and fails closed when none do', async () => {
    const user = await createUser();
    await insertEnvelopeRow(user.id, 'secret', randomBytes(32).toString('base64'));
    const openaiSecret = await insertByokKey(
      { type: 'user', id: user.id },
      user.id,
      'openai',
      '2026-01-01T00:00:00.000Z'
    );
    const fakeKms = global.fetch;
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = readJsonBody(init?.body);
      const providerId =
        typeof body === 'object' && body !== null && 'provider_id' in body
          ? body.provider_id
          : undefined;
      return providerId === 'anthropic'
        ? new Response('{}', { status: 502 })
        : fakeKms(input, init);
    }) as unknown as typeof fetch;

    await expect(getBYOKforUser(db, user.id, ['anthropic', 'openai'])).resolves.toEqual({
      ok: true,
      value: [{ decryptedAPIKey: openaiSecret, providerId: 'openai' }],
    });
    const failure = failureOf(await getBYOKforUser(db, user.id, ['anthropic']));
    expect(failure.error).toEqual(
      expect.objectContaining({ message: expect.stringContaining('502') })
    );
    expect(failure.retryable).toBe(true);
  });

  test('reports a key that keeps failing once per window and still fails closed', async () => {
    const user = await createUser();
    await insertEnvelopeRow(user.id, 'secret', randomBytes(32).toString('base64'));
    process.env.BYOK_KMS_SERVICE_URL = 'http://kms.test';
    process.env.BYOK_KMS_SERVICE_TOKEN = 'token';
    const fetchMock = jest.fn(async () => new Response('{}', { status: 400 }));
    global.fetch = fetchMock as unknown as typeof fetch;

    for (let attempt = 0; attempt < 2; attempt++) {
      const failure = failureOf(await getBYOKforUser(db, user.id, ['anthropic']));
      expect(failure.error).toEqual(
        expect.objectContaining({ message: expect.stringContaining('status 400') })
      );
    }

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mockedCaptureException).toHaveBeenCalledTimes(1);
    expect(mockedCaptureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: { source: 'byok_decrypt' },
    });
  });

  test('reports each failing key on its own', async () => {
    const user = await createUser();
    await insertEnvelopeRow(user.id, 'secret', randomBytes(32).toString('base64'));
    await insertEnvelopeRow(user.id, 'other-secret', randomBytes(32).toString('base64'), 'openai');
    process.env.BYOK_KMS_SERVICE_URL = 'http://kms.test';
    process.env.BYOK_KMS_SERVICE_TOKEN = 'token';
    global.fetch = jest.fn(
      async () => new Response('{}', { status: 400 })
    ) as unknown as typeof fetch;

    failureOf(await getBYOKforUser(db, user.id, ['anthropic', 'openai']));
    expect(mockedCaptureException).toHaveBeenCalledTimes(2);

    failureOf(await getBYOKforUser(db, user.id, ['anthropic', 'openai']));
    expect(mockedCaptureException).toHaveBeenCalledTimes(2);
  });
});
