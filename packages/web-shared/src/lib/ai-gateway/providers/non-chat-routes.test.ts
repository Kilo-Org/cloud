import { beforeEach, describe, expect, it } from '@jest/globals';
import {
  resolveEmbeddingOrDecisionRoute,
  resolveTranscriptionRoute,
  type NonChatKiloCreditsFallbackRefused,
} from '@kilocode/web-shared/lib/ai-gateway/providers/non-chat-routes';
import {
  getEmbeddingProvider,
  getTranscriptionProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/get-provider';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import { VERCEL_AI_GATEWAY } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel';
import { createAnonymousContext } from '@kilocode/web-shared/lib/anonymous';
import {
  getModelInferenceUserByokProviders,
  getStoredByokKeys,
  type ByokDecryption,
  type ByokKeyState,
  type ByokKeysUnreadable,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import {
  getVercelModelsMetadataFromDatabase,
  resolveOpenRouterModelAlias,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { mapModelIdToVercel } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import type { UserByokProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import type { User } from '@kilocode/db/schema';

jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/ai-gateway/byok'),
  getStoredByokKeys: jest.fn(),
  getModelInferenceUserByokProviders: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'
  ),
  getVercelModelsMetadataFromDatabase: jest.fn(),
  resolveOpenRouterModelAlias: jest.fn(async (id: string) => id),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel'
  ),
  mapModelIdToVercel: jest.fn(),
}));

const mockedGetModelInferenceUserByokProviders = jest.mocked(getModelInferenceUserByokProviders);
const mockedGetStoredByokKeys = jest.mocked(getStoredByokKeys);
const mockedGetVercelModelsMetadata = jest.mocked(getVercelModelsMetadataFromDatabase);
const mockedMapModelIdToVercel = jest.mocked(mapModelIdToVercel);

const unreadable: ByokKeysUnreadable = { kind: 'unreadable' };

const model = 'mistralai/mistral-embed-2312';
const vercelModelId = 'mistral/mistral-embed-2312';
const freeModel = 'mistralai/mistral-embed-2312:free';
const user = { id: 'test-user-id' } as User;
const anonymous = createAnonymousContext('127.0.0.1');

function key(
  providerId: UserByokProviderId,
  options: { isEnabled?: boolean; priority?: number } = {}
): ByokKeyState {
  return {
    providerId,
    serveCatalogModels: false,
    isEnabled: options.isEnabled ?? true,
    ...options,
  };
}

/** Stores the owner's keys; a key decrypts to `sk-<providerId>`. */
function storeKeys(...keys: ByokKeyState[]) {
  const decrypt = jest.fn(async (providerId: UserByokProviderId): Promise<ByokDecryption> => ({
    kind: 'decrypted',
    credential: { decryptedAPIKey: `sk-${providerId}`, providerId },
  }));
  mockedGetStoredByokKeys.mockResolvedValue({ keys, decrypt });
  return decrypt;
}

function credential(providerId: UserByokProviderId) {
  return { decryptedAPIKey: `sk-${providerId}`, providerId };
}

/** Vercel lists these model ids with the given type. */
function vercelServes(type: string, ...ids: string[]) {
  mockedGetVercelModelsMetadata.mockResolvedValue(
    Object.fromEntries(ids.map(id => [id, { type }])) as never
  );
}

/** Narrows a route that the test expects to be readable. */
function readable<Route extends object>(
  result: Route | ByokKeysUnreadable | NonChatKiloCreditsFallbackRefused
): Route {
  if ('kind' in result) {
    throw new Error(`Expected a readable route, got ${result.kind}`);
  }
  return result as Route;
}

function refused(
  ...reasons: NonChatKiloCreditsFallbackRefused['reasons']
): NonChatKiloCreditsFallbackRefused {
  return { kind: 'byok-kilo-credits-fallback-refused', reasons };
}

function resolveEmbeddingOrUnreadable(
  overrides: Partial<Parameters<typeof resolveEmbeddingOrDecisionRoute>[0]> = {}
) {
  return resolveEmbeddingOrDecisionRoute({
    requestedModel: model,
    modelType: 'embedding',
    user,
    organizationId: undefined,
    allowedProviders: undefined,
    openRouterDisabled: false,
    kiloCreditsFallback: false,
    ...overrides,
  });
}

async function resolveEmbedding(
  overrides: Partial<Parameters<typeof resolveEmbeddingOrDecisionRoute>[0]> = {}
) {
  return readable(await resolveEmbeddingOrUnreadable(overrides));
}

beforeEach(() => {
  mockedGetStoredByokKeys.mockReset();
  mockedGetModelInferenceUserByokProviders.mockReset().mockResolvedValue([]);
  mockedMapModelIdToVercel
    .mockReset()
    .mockImplementation(async id => (id === model ? vercelModelId : id));
  vercelServes('embedding');
  storeKeys();
});

describe('resolveEmbeddingOrDecisionRoute', () => {
  it('does not bill embeddings when a failed pin lookup may hide a Vercel key', async () => {
    jest.mocked(resolveOpenRouterModelAlias).mockImplementationOnce(async (_id, unavailable) => {
      unavailable?.();
      return model;
    });
    storeKeys(key('vercel-ai-gateway'));
    await expect(
      getEmbeddingProvider('~mistralai/embed-latest', user, undefined, {
        kiloCreditsFallback: false,
      })
    ).resolves.toEqual(
      refused({
        route: 'byok-key',
        provider_id: 'vercel-ai-gateway',
        reason: 'metadata-unavailable',
      })
    );
  });

  it('does not add a second reason for an attempted key when the pin is unknown', async () => {
    storeKeys(key('vercel-ai-gateway')).mockResolvedValue(unreadable);
    vercelServes('embedding', vercelModelId);
    await expect(resolveEmbeddingOrUnreadable({ aliasUnavailable: true })).resolves.toEqual(
      unreadable
    );
  });

  it('does not treat an unknown pin on a free target as a failed gateway key', async () => {
    mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral']);
    storeKeys(key('vercel-ai-gateway'));
    await expect(
      resolveEmbedding({ aliasUnavailable: true, requestedModel: freeModel })
    ).resolves.toEqual({ provider: OPENROUTER, userByok: null });
  });

  it('does not infer a System One key is inapplicable from an unverified alias target', async () => {
    const input = { modelType: 'evaluation', aliasUnavailable: true } as const;
    await expect(resolveEmbedding(input)).resolves.toEqual({
      provider: OPENROUTER,
      userByok: null,
    });
    storeKeys(key('vercel-ai-gateway'));
    await expect(resolveEmbeddingOrUnreadable(input)).resolves.toEqual(
      refused({
        route: 'byok-key',
        provider_id: 'vercel-ai-gateway',
        reason: 'metadata-unavailable',
      })
    );
    storeKeys(key('vercel-ai-gateway'), key('openrouter'));
    expect((await resolveEmbedding(input)).userByok).toEqual([credential('openrouter')]);
  });

  describe('the owner’s OpenRouter key', () => {
    it('serves the model on the owner’s account', async () => {
      storeKeys(key('openrouter'));

      const route = await resolveEmbedding();

      expect(route.provider).toMatchObject({
        type: 'openrouter',
        apiUrl: OPENROUTER.apiUrl,
        apiKey: 'sk-openrouter',
      });
      expect(route.userByok).toEqual([credential('openrouter')]);
    });

    it('resolves unreadable instead of Kilo’s route when the key does not decrypt', async () => {
      storeKeys(key('openrouter')).mockResolvedValue(unreadable);

      await expect(resolveEmbeddingOrUnreadable()).resolves.toEqual(unreadable);
    });

    it('serves a model that no inference provider key or Vercel model serves', async () => {
      storeKeys(key('openrouter'));
      vercelServes('embedding');

      const route = await resolveEmbedding();

      expect(route.provider).toMatchObject({ type: 'openrouter', apiKey: 'sk-openrouter' });
    });

    it('is not decrypted when disabled, and Kilo’s route takes the request when allowed', async () => {
      const decrypt = storeKeys(key('openrouter', { isEnabled: false }));

      const route = await resolveEmbedding({ kiloCreditsFallback: true });

      expect(route).toEqual({ provider: OPENROUTER, userByok: null });
      expect(decrypt).not.toHaveBeenCalled();
    });

    it('serves even when OpenRouter is disabled for Kilo’s account', async () => {
      storeKeys(key('openrouter'));
      vercelServes('embedding', vercelModelId);

      const route = await resolveEmbedding({ openRouterDisabled: true });

      expect(route.provider).toMatchObject({ type: 'openrouter', apiKey: 'sk-openrouter' });
      expect(route.userByok).toEqual([credential('openrouter')]);
    });
  });

  describe('the owner’s Vercel AI Gateway key', () => {
    it('serves a model Vercel lists with the endpoint’s model type', async () => {
      storeKeys(key('vercel-ai-gateway'));
      vercelServes('embedding', vercelModelId);

      const route = await resolveEmbedding();

      expect(route.provider).toMatchObject({
        type: 'vercel',
        apiUrl: VERCEL_AI_GATEWAY.apiUrl,
        apiKey: 'sk-vercel-ai-gateway',
      });
      expect(route.userByok).toEqual([credential('vercel-ai-gateway')]);
    });

    it('resolves unreadable instead of the next key when the key does not decrypt', async () => {
      storeKeys(key('vercel-ai-gateway'), key('openrouter')).mockResolvedValue(unreadable);
      vercelServes('embedding', vercelModelId);

      await expect(resolveEmbeddingOrUnreadable()).resolves.toEqual(unreadable);
    });

    it('looks the model up under its mapped Vercel id', async () => {
      storeKeys(key('vercel-ai-gateway'));
      vercelServes('embedding', model);

      const route = await resolveEmbedding();

      expect(route).toEqual({ provider: OPENROUTER, userByok: null });
      expect(mockedMapModelIdToVercel).toHaveBeenCalledWith(model);
    });

    it.each([
      { label: 'does not list the model', metadata: {} },
      { label: 'lists the model with another type', metadata: { [vercelModelId]: 'language' } },
    ])('is skipped when Vercel $label', async ({ metadata }) => {
      const decrypt = storeKeys(key('vercel-ai-gateway'));
      mockedGetVercelModelsMetadata.mockResolvedValue(
        Object.fromEntries(Object.entries(metadata).map(([id, type]) => [id, { type }])) as never
      );

      const route = await resolveEmbedding();

      expect(route).toEqual({ provider: OPENROUTER, userByok: null });
      expect(decrypt).not.toHaveBeenCalled();
    });

    it.each([
      { modelType: 'embedding', vercelType: 'embedding', served: true },
      { modelType: 'embedding', vercelType: 'evaluation', served: false },
      { modelType: 'evaluation', vercelType: 'evaluation', served: true },
      { modelType: 'evaluation', vercelType: 'embedding', served: false },
    ] as const)(
      'serves a $modelType request only for a $vercelType Vercel model: $served',
      async ({ modelType, vercelType, served }) => {
        storeKeys(key('vercel-ai-gateway'));
        vercelServes(vercelType, vercelModelId);

        const route = await resolveEmbedding({ modelType });

        expect(route.provider.type).toBe(served ? 'vercel' : 'openrouter');
        expect(route.userByok === null).toBe(!served);
      }
    );

    it('falls through to the next key when Vercel does not serve the model', async () => {
      const decrypt = storeKeys(key('vercel-ai-gateway'), key('openrouter'));

      const route = await resolveEmbedding();

      expect(route.provider).toMatchObject({ type: 'openrouter', apiKey: 'sk-openrouter' });
      expect(route.userByok).toEqual([credential('openrouter')]);
      expect(decrypt.mock.calls).toEqual([['openrouter']]);
    });

    it('falls through to a key ranked after it when Vercel does not serve the model', async () => {
      mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral']);
      storeKeys(
        key('vercel-ai-gateway', { priority: 0 }),
        key('mistral', { priority: 1 }),
        key('openrouter', { priority: 2 })
      );

      const route = await resolveEmbedding();

      expect(route.provider).toMatchObject({ type: 'openrouter', apiKey: 'sk-openrouter' });
    });

    it('takes precedence over the OpenRouter key by default when Vercel serves the model', async () => {
      storeKeys(key('openrouter'), key('vercel-ai-gateway'));
      vercelServes('embedding', vercelModelId);

      const route = await resolveEmbedding();

      expect(route.provider).toMatchObject({ type: 'vercel', apiKey: 'sk-vercel-ai-gateway' });
    });

    it('follows the owner’s priority over the default order', async () => {
      storeKeys(key('vercel-ai-gateway', { priority: 1 }), key('openrouter', { priority: 0 }));
      vercelServes('embedding', vercelModelId);

      const route = await resolveEmbedding();

      expect(route.provider).toMatchObject({ type: 'openrouter', apiKey: 'sk-openrouter' });
    });
  });

  describe('provider keys', () => {
    it('route through Kilo’s Vercel AI Gateway with every provider key', async () => {
      mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral', 'codestral']);
      const decrypt = storeKeys(key('mistral'), key('codestral'), key('openrouter'));
      vercelServes('embedding', vercelModelId);

      const route = await resolveEmbedding();

      expect(route.provider).toBe(VERCEL_AI_GATEWAY);
      expect(route.userByok).toEqual([credential('mistral'), credential('codestral')]);
      expect(decrypt.mock.calls.map(([providerId]) => providerId).toSorted()).toEqual([
        'codestral',
        'mistral',
      ]);
    });

    it('never carry a gateway key', async () => {
      mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral']);
      storeKeys(key('mistral'), key('vercel-ai-gateway'), key('openrouter'));
      vercelServes('embedding', vercelModelId);

      const route = await resolveEmbedding();

      expect(route.provider).toBe(VERCEL_AI_GATEWAY);
      expect(route.provider).not.toHaveProperty('apiKey', 'sk-vercel-ai-gateway');
      expect(route.userByok).toEqual([credential('mistral')]);
    });

    it('skip a key that does not decrypt while another still does', async () => {
      mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral', 'codestral']);
      const decrypt = storeKeys(key('mistral'), key('codestral'));
      decrypt.mockImplementation(async providerId =>
        providerId === 'mistral'
          ? unreadable
          : { kind: 'decrypted', credential: credential(providerId) }
      );
      vercelServes('embedding', vercelModelId);

      const route = await resolveEmbedding();

      expect(route.provider).toBe(VERCEL_AI_GATEWAY);
      expect(route.userByok).toEqual([credential('codestral')]);
    });

    it('skip a key that fails unexpectedly while another still decrypts', async () => {
      mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral', 'codestral']);
      const decrypt = storeKeys(key('mistral'), key('codestral'));
      decrypt.mockImplementation(async providerId => {
        if (providerId === 'mistral') throw new Error('BYOK key has no encryption envelope');
        return { kind: 'decrypted', credential: credential(providerId) };
      });
      vercelServes('embedding', vercelModelId);

      const route = await resolveEmbedding();

      expect(route.userByok).toEqual([credential('codestral')]);
    });

    it('rethrow an unexpected failure when no key decrypts', async () => {
      mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral']);
      const decrypt = storeKeys(key('mistral'));
      decrypt.mockRejectedValue(new Error('BYOK key has no encryption envelope'));
      vercelServes('embedding', vercelModelId);

      await expect(resolveEmbeddingOrUnreadable()).rejects.toThrow('no encryption envelope');
    });

    it('resolve unreadable when no key decrypts', async () => {
      mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral']);
      const decrypt = storeKeys(key('mistral'));
      decrypt.mockResolvedValue(unreadable);
      vercelServes('embedding', vercelModelId);

      await expect(resolveEmbeddingOrUnreadable()).resolves.toEqual(unreadable);
    });

    it('are ignored when disabled', async () => {
      mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral', 'codestral']);
      storeKeys(key('mistral', { isEnabled: false }), key('codestral'));
      vercelServes('embedding', vercelModelId);

      const route = await resolveEmbedding();

      expect(route.provider).toBe(VERCEL_AI_GATEWAY);
      expect(route.userByok).toEqual([credential('codestral')]);
    });

    it('are skipped when Vercel does not list the mapped model with the endpoint type', async () => {
      mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral']);
      storeKeys(key('mistral'));
      vercelServes('language', vercelModelId);

      expect(await resolveEmbedding()).toEqual({ provider: OPENROUTER, userByok: null });
    });

    it('are ignored when no inference provider of the model matches them', async () => {
      mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral']);
      storeKeys(key('openai'));

      expect(await resolveEmbedding()).toEqual({ provider: OPENROUTER, userByok: null });
    });

    it('yield to a gateway key ranked before them', async () => {
      mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral']);
      storeKeys(key('openrouter', { priority: 0 }), key('mistral', { priority: 1 }));

      const route = await resolveEmbedding();

      expect(route.provider).toMatchObject({ type: 'openrouter', apiKey: 'sk-openrouter' });
      expect(route.userByok).toEqual([credential('openrouter')]);
    });

    it('are limited to the providers the organization allows', async () => {
      mockedGetModelInferenceUserByokProviders.mockResolvedValue(['openai']);
      storeKeys(key('openai'));
      vercelServes('embedding', vercelModelId);

      const denied = await resolveEmbedding({ allowedProviders: new Set(['azure']) });
      expect(denied).toEqual({ provider: OPENROUTER, userByok: null });

      const allowed = await resolveEmbedding({ allowedProviders: new Set(['openai']) });
      expect(allowed.provider).toBe(VERCEL_AI_GATEWAY);
      expect(allowed.userByok).toEqual([credential('openai')]);
    });

    it('do not restrict the owner’s gateway keys', async () => {
      mockedGetModelInferenceUserByokProviders.mockResolvedValue(['openai']);
      storeKeys(key('openai'), key('openrouter'));

      const route = await resolveEmbedding({ allowedProviders: new Set(['azure']) });

      expect(route.provider).toMatchObject({ type: 'openrouter', apiKey: 'sk-openrouter' });
    });
  });

  describe('the owner', () => {
    it('is the user without an organization', async () => {
      storeKeys(key('openrouter'));

      await resolveEmbedding();

      expect(mockedGetStoredByokKeys).toHaveBeenCalledWith(expect.anything(), {
        type: 'user',
        id: user.id,
      });
    });

    it('is the organization for an organization request', async () => {
      storeKeys(key('openrouter'));

      await resolveEmbedding({ organizationId: 'org-123' });

      expect(mockedGetStoredByokKeys).toHaveBeenCalledWith(expect.anything(), {
        type: 'organization',
        id: 'org-123',
      });
    });
  });

  describe('free models', () => {
    it('never use a gateway key', async () => {
      const decrypt = storeKeys(key('vercel-ai-gateway'), key('openrouter'));
      vercelServes('embedding', freeModel);

      const route = await resolveEmbedding({ requestedModel: freeModel });

      expect(route).toEqual({ provider: OPENROUTER, userByok: null });
      expect(decrypt).not.toHaveBeenCalled();
      expect(mockedGetStoredByokKeys).not.toHaveBeenCalled();
    });

    it('stay on Kilo’s route when OpenRouter is disabled', async () => {
      storeKeys(key('openrouter'));
      vercelServes('embedding', freeModel);

      const route = await resolveEmbedding({ requestedModel: freeModel, openRouterDisabled: true });

      expect(route).toEqual({ provider: VERCEL_AI_GATEWAY, userByok: null });
    });
  });

  describe('Kilo’s route', () => {
    it('serves an anonymous caller without reading keys', async () => {
      storeKeys(key('openrouter'));

      const route = await resolveEmbedding({ user: anonymous });

      expect(route).toEqual({ provider: OPENROUTER, userByok: null });
      expect(mockedGetStoredByokKeys).not.toHaveBeenCalled();
    });

    it('runs through OpenRouter without keys', async () => {
      expect(await resolveEmbedding()).toEqual({ provider: OPENROUTER, userByok: null });
    });

    it('runs through OpenRouter when the keys are all disabled and falling back is allowed', async () => {
      storeKeys(
        key('openrouter', { isEnabled: false }),
        key('vercel-ai-gateway', { isEnabled: false })
      );
      vercelServes('embedding', vercelModelId);

      expect(await resolveEmbedding({ kiloCreditsFallback: true })).toEqual({
        provider: OPENROUTER,
        userByok: null,
      });
    });

    it('stays on OpenRouter when Vercel serves the model but OpenRouter is not disabled', async () => {
      vercelServes('embedding', vercelModelId);

      expect(await resolveEmbedding()).toEqual({ provider: OPENROUTER, userByok: null });
    });

    it('moves to Kilo’s Vercel AI Gateway when OpenRouter is disabled and Vercel serves the model', async () => {
      vercelServes('embedding', vercelModelId);

      const route = await resolveEmbedding({ openRouterDisabled: true });

      expect(route).toEqual({ provider: VERCEL_AI_GATEWAY, userByok: null });
    });

    it('moves to Kilo’s Vercel AI Gateway for an anonymous caller too', async () => {
      vercelServes('embedding', vercelModelId);

      const route = await resolveEmbedding({ user: anonymous, openRouterDisabled: true });

      expect(route).toEqual({ provider: VERCEL_AI_GATEWAY, userByok: null });
    });

    it.each([
      { label: 'does not list the model', metadata: {} },
      { label: 'lists the model with another type', metadata: { [vercelModelId]: 'language' } },
    ])(
      'stays on OpenRouter, for the gateway settings to refuse, when OpenRouter is disabled and Vercel $label',
      async ({ metadata }) => {
        mockedGetVercelModelsMetadata.mockResolvedValue(
          Object.fromEntries(Object.entries(metadata).map(([id, type]) => [id, { type }])) as never
        );

        const route = await resolveEmbedding({ openRouterDisabled: true });

        expect(route).toEqual({ provider: OPENROUTER, userByok: null });
      }
    );

    it('requires the endpoint’s model type when OpenRouter is disabled', async () => {
      vercelServes('embedding', vercelModelId);

      const route = await resolveEmbedding({ modelType: 'evaluation', openRouterDisabled: true });

      expect(route).toEqual({ provider: OPENROUTER, userByok: null });
    });
  });
});

describe('resolveEmbeddingOrDecisionRoute and the Kilo-credits fallback setting', () => {
  describe.each([false, true])('with falling back to Kilo credits %s', kiloCreditsFallback => {
    it('serves with an enabled key regardless of the setting', async () => {
      storeKeys(key('openrouter'));

      const route = await resolveEmbedding({ kiloCreditsFallback });

      expect(route.provider).toMatchObject({ type: 'openrouter', apiKey: 'sk-openrouter' });
      expect(route.userByok).toEqual([credential('openrouter')]);
    });

    it('serves with a later enabled key after a disabled one, without reaching Kilo', async () => {
      storeKeys(key('vercel-ai-gateway', { isEnabled: false }), key('openrouter'));
      vercelServes('embedding', vercelModelId);

      const route = await resolveEmbedding({ kiloCreditsFallback });

      expect(route.provider).toMatchObject({ type: 'openrouter', apiKey: 'sk-openrouter' });
    });

    it('serves with the remaining provider keys when one is disabled', async () => {
      mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral', 'codestral']);
      storeKeys(key('mistral', { isEnabled: false }), key('codestral'));
      vercelServes('embedding', vercelModelId);

      const route = await resolveEmbedding({ kiloCreditsFallback });

      expect(route.provider).toBe(VERCEL_AI_GATEWAY);
      expect(route.userByok).toEqual([credential('codestral')]);
    });

    it.each([
      ['no key', []],
      ['a key no inference provider of the model matches', [key('openai')]],
      [
        'a disabled key no inference provider of the model matches',
        [key('openai', { isEnabled: false })],
      ],
    ])('is unaffected with %s', async (_label, keys) => {
      mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral']);
      storeKeys(...keys);

      expect(await resolveEmbedding({ kiloCreditsFallback })).toEqual({
        provider: OPENROUTER,
        userByok: null,
      });
    });

    it('is unaffected by a disabled Vercel AI Gateway key when Vercel does not serve the model', async () => {
      storeKeys(key('vercel-ai-gateway', { isEnabled: false }));
      vercelServes('language', vercelModelId);

      expect(await resolveEmbedding({ kiloCreditsFallback })).toEqual({
        provider: OPENROUTER,
        userByok: null,
      });
    });

    it('is unaffected by disabled provider keys when Vercel does not serve the model', async () => {
      mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral']);
      storeKeys(key('mistral', { isEnabled: false }));
      vercelServes('language', vercelModelId);

      expect(await resolveEmbedding({ kiloCreditsFallback })).toEqual({
        provider: OPENROUTER,
        userByok: null,
      });
    });

    it('is unaffected for an anonymous caller', async () => {
      storeKeys(key('openrouter', { isEnabled: false }));

      expect(await resolveEmbedding({ user: anonymous, kiloCreditsFallback })).toEqual({
        provider: OPENROUTER,
        userByok: null,
      });
    });

    it('is unaffected for a free model', async () => {
      storeKeys(key('openrouter', { isEnabled: false }));

      expect(await resolveEmbedding({ requestedModel: freeModel, kiloCreditsFallback })).toEqual({
        provider: OPENROUTER,
        userByok: null,
      });
    });
  });

  describe.each([false, true])(
    'a key that cannot serve yields to the owner’s next key (falling back %s)',
    kiloCreditsFallback => {
      it('serves with a Vercel AI Gateway key after an unreadable OpenRouter key', async () => {
        const decrypt = storeKeys(
          key('openrouter', { priority: 0 }),
          key('vercel-ai-gateway', { priority: 1 })
        );
        decrypt.mockImplementation(async providerId =>
          providerId === 'openrouter'
            ? unreadable
            : { kind: 'decrypted', credential: credential(providerId) }
        );
        vercelServes('embedding', vercelModelId);

        const route = await resolveEmbedding({ kiloCreditsFallback });

        expect(route.provider).toMatchObject({ type: 'vercel', apiKey: 'sk-vercel-ai-gateway' });
        expect(route.userByok).toEqual([credential('vercel-ai-gateway')]);
        expect(decrypt.mock.calls.map(([providerId]) => providerId)).toEqual([
          'openrouter',
          'vercel-ai-gateway',
        ]);
      });

      it('serves with a Vercel AI Gateway key after an OpenRouter key whose decryption throws', async () => {
        const decrypt = storeKeys(
          key('openrouter', { priority: 0 }),
          key('vercel-ai-gateway', { priority: 1 })
        );
        decrypt.mockImplementation(async providerId => {
          if (providerId === 'openrouter') throw new Error('BYOK key has no encryption envelope');
          return { kind: 'decrypted', credential: credential(providerId) };
        });
        vercelServes('embedding', vercelModelId);

        const route = await resolveEmbedding({ kiloCreditsFallback });

        expect(route.provider).toMatchObject({ type: 'vercel', apiKey: 'sk-vercel-ai-gateway' });
      });

      it('serves with the OpenRouter key after an unreadable Vercel AI Gateway key', async () => {
        const decrypt = storeKeys(
          key('vercel-ai-gateway', { priority: 0 }),
          key('openrouter', { priority: 1 })
        );
        decrypt.mockImplementation(async providerId =>
          providerId === 'vercel-ai-gateway'
            ? unreadable
            : { kind: 'decrypted', credential: credential(providerId) }
        );
        vercelServes('embedding', vercelModelId);

        const route = await resolveEmbedding({ kiloCreditsFallback });

        expect(route.provider).toMatchObject({ type: 'openrouter', apiKey: 'sk-openrouter' });
      });

      it('serves with provider keys through Vercel after an unreadable OpenRouter key', async () => {
        mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral']);
        const decrypt = storeKeys(
          key('openrouter', { priority: 0 }),
          key('mistral', { priority: 1 })
        );
        decrypt.mockImplementation(async providerId =>
          providerId === 'openrouter'
            ? unreadable
            : { kind: 'decrypted', credential: credential(providerId) }
        );
        vercelServes('embedding', vercelModelId);

        const route = await resolveEmbedding({ kiloCreditsFallback });

        expect(route.provider).toBe(VERCEL_AI_GATEWAY);
        expect(route.userByok).toEqual([credential('mistral')]);
      });

      it('serves with the OpenRouter key after provider keys that all fail', async () => {
        mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral']);
        storeKeys(
          key('mistral', { priority: 0 }),
          key('openrouter', { priority: 1 })
        ).mockImplementation(async providerId =>
          providerId === 'mistral'
            ? unreadable
            : { kind: 'decrypted', credential: credential(providerId) }
        );
        vercelServes('embedding', vercelModelId);

        const route = await resolveEmbedding({ kiloCreditsFallback });

        expect(route.provider).toMatchObject({ type: 'openrouter', apiKey: 'sk-openrouter' });
      });

      it('serves with the next key after a disabled one and an unreadable one', async () => {
        const decrypt = storeKeys(
          key('vercel-ai-gateway', { isEnabled: false, priority: 0 }),
          key('openrouter', { priority: 1 }),
          key('mistral', { priority: 2 })
        );
        mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral']);
        decrypt.mockImplementation(async providerId =>
          providerId === 'openrouter'
            ? unreadable
            : { kind: 'decrypted', credential: credential(providerId) }
        );
        vercelServes('embedding', vercelModelId);

        const route = await resolveEmbedding({ kiloCreditsFallback });

        expect(route.userByok).toEqual([credential('mistral')]);
      });

      it('applies to System One routes too', async () => {
        const decrypt = storeKeys(
          key('openrouter', { priority: 0 }),
          key('vercel-ai-gateway', { priority: 1 })
        );
        decrypt.mockImplementation(async providerId =>
          providerId === 'openrouter'
            ? unreadable
            : { kind: 'decrypted', credential: credential(providerId) }
        );
        vercelServes('evaluation', vercelModelId);

        const route = await resolveEmbedding({ modelType: 'evaluation', kiloCreditsFallback });

        expect(route.provider).toMatchObject({ type: 'vercel', apiKey: 'sk-vercel-ai-gateway' });
      });

      it('records nothing to refuse when a later key serves', async () => {
        const decrypt = storeKeys(
          key('openrouter', { priority: 0 }),
          key('vercel-ai-gateway', { priority: 1 })
        );
        decrypt.mockImplementation(async providerId =>
          providerId === 'openrouter'
            ? unreadable
            : { kind: 'decrypted', credential: credential(providerId) }
        );
        vercelServes('embedding', vercelModelId);

        const result = await resolveEmbeddingOrUnreadable({ kiloCreditsFallback });

        expect(result).not.toHaveProperty('kind');
        expect(result).toMatchObject({ provider: { type: 'vercel' } });
      });
    }
  );

  describe('when no key serves after keys that cannot', () => {
    const reasonOf = (
      providerId: UserByokProviderId,
      reason: 'unreadable-credential' | 'unusable-credential'
    ): NonChatKiloCreditsFallbackRefused['reasons'][number] => ({
      route: 'byok-key',
      provider_id: providerId,
      reason,
    });

    it('resolves unreadable when every key is unreadable and falling back is off', async () => {
      storeKeys(
        key('vercel-ai-gateway', { priority: 0 }),
        key('openrouter', { priority: 1 })
      ).mockResolvedValue(unreadable);
      vercelServes('embedding', vercelModelId);

      await expect(resolveEmbeddingOrUnreadable()).resolves.toEqual(unreadable);
    });

    it('rethrows the first error when every key’s decryption throws and falling back is off', async () => {
      const decrypt = storeKeys(
        key('vercel-ai-gateway', { priority: 0 }),
        key('openrouter', { priority: 1 })
      );
      decrypt.mockImplementation(async providerId => {
        throw new Error(`no envelope for ${providerId}`);
      });
      vercelServes('embedding', vercelModelId);

      await expect(resolveEmbeddingOrUnreadable()).rejects.toThrow(
        'no envelope for vercel-ai-gateway'
      );
    });

    it('refuses with every reason when the keys fail in different ways', async () => {
      const decrypt = storeKeys(
        key('vercel-ai-gateway', { priority: 0 }),
        key('openrouter', { priority: 1 })
      );
      decrypt.mockImplementation(async providerId => {
        if (providerId === 'openrouter') throw new Error('no envelope');
        return unreadable;
      });
      vercelServes('embedding', vercelModelId);

      await expect(resolveEmbeddingOrUnreadable()).resolves.toEqual(
        refused(
          reasonOf('vercel-ai-gateway', 'unreadable-credential'),
          reasonOf('openrouter', 'unusable-credential')
        )
      );
    });

    it('resolves unreadable, naming no disabled key, when the only enabled key is unreadable', async () => {
      storeKeys(
        key('vercel-ai-gateway', { isEnabled: false, priority: 0 }),
        key('openrouter', { priority: 1 })
      ).mockResolvedValue(unreadable);
      vercelServes('embedding', vercelModelId);

      await expect(resolveEmbeddingOrUnreadable()).resolves.toEqual(unreadable);
    });

    it('refuses with only the enabled keys’ reasons when they fail in different ways next to a disabled one', async () => {
      const decrypt = storeKeys(
        key('vercel-ai-gateway', { isEnabled: false, priority: 0 }),
        key('openrouter', { priority: 1 }),
        key('mistral', { priority: 2 })
      );
      mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral']);
      decrypt.mockImplementation(async providerId => {
        if (providerId === 'openrouter') throw new Error('no envelope');
        return unreadable;
      });
      vercelServes('embedding', vercelModelId);

      await expect(resolveEmbeddingOrUnreadable()).resolves.toEqual(
        refused(
          reasonOf('openrouter', 'unusable-credential'),
          reasonOf('mistral', 'unreadable-credential')
        )
      );
    });

    it('rethrows the first provider-key error when no key serves and falling back is off', async () => {
      mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral', 'codestral']);
      storeKeys(key('mistral'), key('codestral')).mockRejectedValue(
        new Error('BYOK key has no encryption envelope')
      );
      vercelServes('embedding', vercelModelId);

      await expect(resolveEmbeddingOrUnreadable()).rejects.toThrow('no encryption envelope');
    });

    it.each([
      ['unreadable', () => unreadable],
      [
        'throwing',
        () => {
          throw new Error('no envelope');
        },
      ],
    ])('takes Kilo’s route when every key is %s and falling back is on', async (_label, fail) => {
      storeKeys(
        key('vercel-ai-gateway', { priority: 0 }),
        key('openrouter', { priority: 1 })
      ).mockImplementation(async () => fail());
      vercelServes('embedding', vercelModelId);

      expect(await resolveEmbedding({ kiloCreditsFallback: true })).toEqual({
        provider: OPENROUTER,
        userByok: null,
      });
    });

    it('takes Kilo’s Vercel route when OpenRouter is disabled for Kilo and falling back is on', async () => {
      storeKeys(key('openrouter')).mockResolvedValue(unreadable);
      vercelServes('embedding', vercelModelId);

      expect(
        await resolveEmbedding({ kiloCreditsFallback: true, openRouterDisabled: true })
      ).toEqual({ provider: VERCEL_AI_GATEWAY, userByok: null });
    });
  });

  describe.each([false, true])(
    'with only keys the owner turned off (falling back %s)',
    fallback => {
      it('serves on Kilo’s route when the OpenRouter key is disabled', async () => {
        const decrypt = storeKeys(key('openrouter', { isEnabled: false }));

        expect(await resolveEmbedding({ kiloCreditsFallback: fallback })).toEqual({
          provider: OPENROUTER,
          userByok: null,
        });
        expect(decrypt).not.toHaveBeenCalled();
      });

      it('serves on Kilo’s Vercel route when OpenRouter is disabled for Kilo and the key is disabled', async () => {
        storeKeys(key('openrouter', { isEnabled: false }));
        vercelServes('embedding', vercelModelId);

        expect(
          await resolveEmbedding({ kiloCreditsFallback: fallback, openRouterDisabled: true })
        ).toEqual({ provider: VERCEL_AI_GATEWAY, userByok: null });
      });

      it('serves on Kilo’s route when the Vercel AI Gateway key is disabled and Vercel serves the model', async () => {
        storeKeys(key('vercel-ai-gateway', { isEnabled: false }));
        vercelServes('embedding', vercelModelId);

        expect(await resolveEmbedding({ kiloCreditsFallback: fallback })).toEqual({
          provider: OPENROUTER,
          userByok: null,
        });
      });

      it('serves on Kilo’s route when every key is disabled', async () => {
        storeKeys(
          key('openrouter', { isEnabled: false }),
          key('vercel-ai-gateway', { isEnabled: false })
        );
        vercelServes('embedding', vercelModelId);

        expect(await resolveEmbedding({ kiloCreditsFallback: fallback })).toEqual({
          provider: OPENROUTER,
          userByok: null,
        });
      });

      it('serves on Kilo’s route when every provider key is disabled', async () => {
        mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral', 'codestral']);
        const decrypt = storeKeys(
          key('mistral', { isEnabled: false }),
          key('codestral', { isEnabled: false })
        );
        vercelServes('embedding', vercelModelId);

        expect(await resolveEmbedding({ kiloCreditsFallback: fallback })).toEqual({
          provider: OPENROUTER,
          userByok: null,
        });
        expect(decrypt).not.toHaveBeenCalled();
      });
    }
  );

  describe('off', () => {
    it('keeps the unreadable result for an OpenRouter key that does not decrypt', async () => {
      storeKeys(key('openrouter')).mockResolvedValue(unreadable);

      await expect(resolveEmbeddingOrUnreadable()).resolves.toEqual(unreadable);
    });

    it('keeps the unreadable result when no provider key decrypts', async () => {
      mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral']);
      storeKeys(key('mistral')).mockResolvedValue(unreadable);
      vercelServes('embedding', vercelModelId);

      await expect(resolveEmbeddingOrUnreadable()).resolves.toEqual(unreadable);
    });

    it('does not refuse when a disabled key is followed by an enabled provider key', async () => {
      mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral']);
      storeKeys(
        key('openrouter', { isEnabled: false, priority: 0 }),
        key('mistral', { priority: 1 })
      );
      vercelServes('embedding', vercelModelId);

      const route = await resolveEmbedding();

      expect(route.provider).toBe(VERCEL_AI_GATEWAY);
      expect(route.userByok).toEqual([credential('mistral')]);
    });
  });

  describe('on', () => {
    it('takes Kilo’s route when an OpenRouter key does not decrypt', async () => {
      storeKeys(key('openrouter')).mockResolvedValue(unreadable);

      expect(await resolveEmbedding({ kiloCreditsFallback: true })).toEqual({
        provider: OPENROUTER,
        userByok: null,
      });
    });

    it('tries the next key when a key does not decrypt', async () => {
      const decrypt = storeKeys(
        key('vercel-ai-gateway', { priority: 0 }),
        key('openrouter', { priority: 1 })
      );
      decrypt.mockImplementation(async providerId =>
        providerId === 'vercel-ai-gateway'
          ? unreadable
          : { kind: 'decrypted', credential: credential(providerId) }
      );
      vercelServes('embedding', vercelModelId);

      const route = await resolveEmbedding({ kiloCreditsFallback: true });

      expect(route.provider).toMatchObject({ type: 'openrouter', apiKey: 'sk-openrouter' });
    });

    it('takes Kilo’s route when no provider key decrypts', async () => {
      mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral']);
      storeKeys(key('mistral')).mockResolvedValue(unreadable);
      vercelServes('embedding', vercelModelId);

      expect(await resolveEmbedding({ kiloCreditsFallback: true })).toEqual({
        provider: OPENROUTER,
        userByok: null,
      });
    });

    it('takes Kilo’s route when provider keys fail unexpectedly', async () => {
      mockedGetModelInferenceUserByokProviders.mockResolvedValue(['mistral']);
      storeKeys(key('mistral')).mockRejectedValue(new Error('no encryption envelope'));
      vercelServes('embedding', vercelModelId);

      expect(await resolveEmbedding({ kiloCreditsFallback: true })).toEqual({
        provider: OPENROUTER,
        userByok: null,
      });
    });
  });
});

describe.each([
  {
    endpoint: 'embeddings',
    modelType: 'embedding',
    requestedModel: model,
    upstreamId: vercelModelId,
  },
  {
    endpoint: 'System One',
    modelType: 'evaluation',
    requestedModel: 'typesafe/jev-1.13',
    upstreamId: 'typesafe/jev-1.13',
  },
] as const)(
  'unavailable Vercel BYOK metadata for $endpoint',
  ({ modelType, requestedModel, upstreamId }) => {
    const request = { modelType, requestedModel };

    beforeEach(() => {
      mockedGetModelInferenceUserByokProviders.mockResolvedValue(null);
      mockedGetVercelModelsMetadata.mockClear();
    });

    it('refuses Kilo credits for enabled, policy-allowed keys without checking Vercel again', async () => {
      const decrypt = storeKeys(
        key('mistral', { priority: 0 }),
        key('vercel-ai-gateway', { priority: 1 }),
        key('openai'),
        key('anthropic', { isEnabled: false })
      );

      await expect(
        resolveEmbeddingOrUnreadable({
          ...request,
          allowedProviders: new Set(['mistral', 'anthropic']),
        })
      ).resolves.toEqual(
        refused(
          { route: 'byok-key', provider_id: 'mistral', reason: 'metadata-unavailable' },
          { route: 'byok-key', provider_id: 'vercel-ai-gateway', reason: 'metadata-unavailable' }
        )
      );
      expect(decrypt).not.toHaveBeenCalled();
      expect(mockedGetVercelModelsMetadata).not.toHaveBeenCalled();
    });

    it('serves with the owner’s OpenRouter key after higher-priority keys', async () => {
      const decrypt = storeKeys(
        key('mistral', { priority: 0 }),
        key('vercel-ai-gateway', { priority: 1 }),
        key('openrouter', { priority: 2 })
      );

      const route = await resolveEmbedding({ ...request, openRouterDisabled: true });

      expect(route.provider).toMatchObject({ type: 'openrouter', apiKey: 'sk-openrouter' });
      expect(route.userByok).toEqual([credential('openrouter')]);
      expect(decrypt.mock.calls).toEqual([['openrouter']]);
      expect(mockedGetVercelModelsMetadata).not.toHaveBeenCalled();
    });

    it('retains the metadata refusal when the owner’s OpenRouter decryption throws', async () => {
      const decrypt = storeKeys(
        key('vercel-ai-gateway', { priority: 0 }),
        key('openrouter', { priority: 1 })
      );
      decrypt.mockRejectedValue(new Error('no envelope'));

      await expect(resolveEmbeddingOrUnreadable(request)).resolves.toEqual(
        refused(
          { route: 'byok-key', provider_id: 'vercel-ai-gateway', reason: 'metadata-unavailable' },
          { route: 'byok-key', provider_id: 'openrouter', reason: 'unusable-credential' }
        )
      );
      expect(decrypt.mock.calls).toEqual([['openrouter']]);
    });

    it.each([
      { label: 'no key', keys: [], kiloCreditsFallback: false },
      {
        label: 'a disabled key',
        keys: [key('mistral', { isEnabled: false })],
        kiloCreditsFallback: false,
      },
      { label: 'fallback enabled', keys: [key('vercel-ai-gateway')], kiloCreditsFallback: true },
    ])('keeps Kilo’s routing policy with $label', async ({ keys, kiloCreditsFallback }) => {
      const decrypt = storeKeys(...keys);
      vercelServes(modelType, upstreamId);

      await expect(
        resolveEmbeddingOrUnreadable({ ...request, kiloCreditsFallback })
      ).resolves.toEqual({
        provider: OPENROUTER,
        userByok: null,
      });
      await expect(
        resolveEmbeddingOrUnreadable({ ...request, kiloCreditsFallback, openRouterDisabled: true })
      ).resolves.toEqual({ provider: VERCEL_AI_GATEWAY, userByok: null });
      expect(decrypt).not.toHaveBeenCalled();
      expect(mockedGetVercelModelsMetadata).toHaveBeenCalledTimes(1);
    });
  }
);

describe('resolveTranscriptionRoute', () => {
  function resolveTranscriptionOrUnreadable(
    overrides: Partial<Parameters<typeof resolveTranscriptionRoute>[0]> = {}
  ) {
    return resolveTranscriptionRoute({
      requestedModel: 'openai/whisper-1',
      user,
      organizationId: undefined,
      kiloCreditsFallback: false,
      ...overrides,
    });
  }

  async function resolveTranscription(
    overrides: Partial<Parameters<typeof resolveTranscriptionRoute>[0]> = {}
  ) {
    return readable(await resolveTranscriptionOrUnreadable(overrides));
  }

  it('resolves unreadable instead of Kilo’s account when the OpenRouter key does not decrypt', async () => {
    storeKeys(key('openrouter')).mockResolvedValue(unreadable);

    await expect(resolveTranscriptionOrUnreadable()).resolves.toEqual(unreadable);
  });

  it('serves the request on the owner’s enabled OpenRouter key', async () => {
    storeKeys(key('vercel-ai-gateway'), key('openrouter'));

    const route = await resolveTranscription();

    expect(route.provider).toMatchObject({
      type: 'openrouter',
      apiUrl: OPENROUTER.apiUrl,
      apiKey: 'sk-openrouter',
    });
    expect(route.userByok).toEqual([credential('openrouter')]);
  });

  it('reads the organization’s keys for an organization request', async () => {
    storeKeys(key('openrouter'));

    await resolveTranscription({ organizationId: 'org-123' });

    expect(mockedGetStoredByokKeys).toHaveBeenCalledWith(expect.anything(), {
      type: 'organization',
      id: 'org-123',
    });
  });

  it.each([
    { label: 'no key', keys: [] },
    { label: 'only other keys', keys: [key('vercel-ai-gateway'), key('openai'), key('mistral')] },
    {
      label: 'only disabled other keys',
      keys: [key('vercel-ai-gateway', { isEnabled: false }), key('openai', { isEnabled: false })],
    },
  ])('runs on Kilo’s OpenRouter account with $label', async ({ keys }) => {
    const decrypt = storeKeys(...keys);

    expect(await resolveTranscription()).toEqual({ provider: OPENROUTER, userByok: null });
    expect(decrypt).not.toHaveBeenCalled();
  });

  it('does not use a key for a free model', async () => {
    storeKeys(key('openrouter'));

    const route = await resolveTranscription({ requestedModel: 'openai/whisper-1:free' });

    expect(route).toEqual({ provider: OPENROUTER, userByok: null });
    expect(mockedGetStoredByokKeys).not.toHaveBeenCalled();
  });

  it('does not use a key for an anonymous caller', async () => {
    storeKeys(key('openrouter'));

    const route = await resolveTranscription({ user: anonymous });

    expect(route).toEqual({ provider: OPENROUTER, userByok: null });
    expect(mockedGetStoredByokKeys).not.toHaveBeenCalled();
  });

  describe.each([false, true])('with falling back to Kilo credits %s', kiloCreditsFallback => {
    it('serves with an enabled OpenRouter key regardless of the setting', async () => {
      storeKeys(key('openrouter'));

      const route = await resolveTranscription({ kiloCreditsFallback });

      expect(route.provider).toMatchObject({ type: 'openrouter', apiKey: 'sk-openrouter' });
      expect(route.userByok).toEqual([credential('openrouter')]);
    });

    it.each([
      ['no key', []],
      ['only other keys', [key('vercel-ai-gateway', { isEnabled: false }), key('openai')]],
    ])('is unaffected with %s', async (_label, keys) => {
      storeKeys(...keys);

      expect(await resolveTranscription({ kiloCreditsFallback })).toEqual({
        provider: OPENROUTER,
        userByok: null,
      });
    });

    it('is unaffected for an anonymous caller and a free model', async () => {
      storeKeys(key('openrouter', { isEnabled: false }));

      expect(await resolveTranscription({ user: anonymous, kiloCreditsFallback })).toEqual({
        provider: OPENROUTER,
        userByok: null,
      });
      expect(
        await resolveTranscription({ requestedModel: 'openai/whisper-1:free', kiloCreditsFallback })
      ).toEqual({ provider: OPENROUTER, userByok: null });
    });
  });

  describe('with falling back to Kilo credits off', () => {
    it('serves on Kilo’s account when the OpenRouter key is disabled', async () => {
      const decrypt = storeKeys(key('openrouter', { isEnabled: false }));

      await expect(resolveTranscriptionOrUnreadable()).resolves.toEqual({
        provider: OPENROUTER,
        userByok: null,
      });
      expect(decrypt).not.toHaveBeenCalled();
    });

    it('keeps the unreadable result when the OpenRouter key does not decrypt', async () => {
      storeKeys(key('openrouter')).mockResolvedValue(unreadable);

      await expect(resolveTranscriptionOrUnreadable()).resolves.toEqual(unreadable);
    });
  });

  describe('with falling back to Kilo credits on', () => {
    it('takes Kilo’s OpenRouter account when the OpenRouter key is disabled', async () => {
      const decrypt = storeKeys(key('openrouter', { isEnabled: false }));

      expect(await resolveTranscription({ kiloCreditsFallback: true })).toEqual({
        provider: OPENROUTER,
        userByok: null,
      });
      expect(decrypt).not.toHaveBeenCalled();
    });

    it('takes Kilo’s OpenRouter account when the OpenRouter key does not decrypt', async () => {
      storeKeys(key('openrouter')).mockResolvedValue(unreadable);

      expect(await resolveTranscription({ kiloCreditsFallback: true })).toEqual({
        provider: OPENROUTER,
        userByok: null,
      });
    });
  });
});

describe('getEmbeddingProvider', () => {
  it('forwards an unreadable key', async () => {
    storeKeys(key('openrouter')).mockResolvedValue(unreadable);

    await expect(
      getEmbeddingProvider(model, user, undefined, { kiloCreditsFallback: false })
    ).resolves.toEqual(unreadable);
  });

  it('reports whether the model is free next to the route', async () => {
    expect(
      await getEmbeddingProvider(model, user, undefined, { kiloCreditsFallback: false })
    ).toEqual({
      provider: OPENROUTER,
      userByok: null,
      isFree: false,
    });
    expect(
      await getEmbeddingProvider(freeModel, user, undefined, { kiloCreditsFallback: false })
    ).toEqual({
      provider: OPENROUTER,
      userByok: null,
      isFree: true,
    });
  });

  it('forwards the allowed providers and whether OpenRouter is disabled', async () => {
    mockedGetModelInferenceUserByokProviders.mockResolvedValue(['openai']);
    storeKeys(key('openai'));
    vercelServes('embedding', vercelModelId);

    const denied = await getEmbeddingProvider(model, user, 'org-123', {
      allowedProviders: new Set(['azure']),
      openRouterDisabled: true,
      kiloCreditsFallback: false,
    });
    expect(denied).toEqual({ provider: VERCEL_AI_GATEWAY, userByok: null, isFree: false });

    const allowed = readable(
      await getEmbeddingProvider(model, user, 'org-123', {
        allowedProviders: new Set(['openai']),
        kiloCreditsFallback: false,
      })
    );
    expect(allowed.provider).toBe(VERCEL_AI_GATEWAY);
    expect(allowed.userByok).toEqual([credential('openai')]);
  });
});

describe('getEmbeddingProvider and the Kilo-credits fallback setting', () => {
  function failingKeys() {
    const decrypt = storeKeys(
      key('vercel-ai-gateway', { priority: 0 }),
      key('openrouter', { priority: 1 })
    );
    decrypt.mockImplementation(async providerId => {
      if (providerId === 'openrouter') throw new Error('no envelope');
      return unreadable;
    });
    vercelServes('embedding', vercelModelId);
  }

  it('forwards the refusal when off and takes Kilo’s route with an isFree flag when on', async () => {
    failingKeys();

    await expect(
      getEmbeddingProvider(model, user, undefined, { kiloCreditsFallback: false })
    ).resolves.toEqual(
      refused(
        { route: 'byok-key', provider_id: 'vercel-ai-gateway', reason: 'unreadable-credential' },
        { route: 'byok-key', provider_id: 'openrouter', reason: 'unusable-credential' }
      )
    );
    await expect(
      getEmbeddingProvider(model, user, undefined, { kiloCreditsFallback: true })
    ).resolves.toEqual({ provider: OPENROUTER, userByok: null, isFree: false });
  });

  it.each([false, true])(
    'takes Kilo’s route with a disabled key whatever the setting (falling back %s)',
    async kiloCreditsFallback => {
      storeKeys(key('openrouter', { isEnabled: false }));

      await expect(
        getEmbeddingProvider(model, user, undefined, { kiloCreditsFallback })
      ).resolves.toEqual({ provider: OPENROUTER, userByok: null, isFree: false });
    }
  );
});

describe('getTranscriptionProvider and the Kilo-credits fallback setting', () => {
  const input = { requestedModel: 'openai/whisper-1', user, organizationId: undefined };

  it.each([false, true])(
    'takes Kilo’s route with a disabled key whatever the setting (falling back %s)',
    async kiloCreditsFallback => {
      storeKeys(key('openrouter', { isEnabled: false }));

      await expect(getTranscriptionProvider({ ...input, kiloCreditsFallback })).resolves.toEqual({
        provider: OPENROUTER,
        userByok: null,
      });
    }
  );

  it('keeps the unreadable result when off, and takes Kilo’s route when on', async () => {
    storeKeys(key('openrouter')).mockResolvedValue(unreadable);

    await expect(
      getTranscriptionProvider({ ...input, kiloCreditsFallback: false })
    ).resolves.toEqual(unreadable);
    await expect(
      getTranscriptionProvider({ ...input, kiloCreditsFallback: true })
    ).resolves.toEqual({
      provider: OPENROUTER,
      userByok: null,
    });
  });
});

describe('getTranscriptionProvider', () => {
  it('serves a request on the owner’s OpenRouter key', async () => {
    storeKeys(key('openrouter'));

    const result = readable(
      await getTranscriptionProvider({
        requestedModel: 'openai/whisper-1',
        user,
        organizationId: undefined,
        kiloCreditsFallback: false,
      })
    );

    expect(result.provider).toMatchObject({ type: 'openrouter', apiKey: 'sk-openrouter' });
    expect(result.userByok).toEqual([credential('openrouter')]);
  });

  it('forwards an unreadable key', async () => {
    storeKeys(key('openrouter')).mockResolvedValue(unreadable);

    await expect(
      getTranscriptionProvider({
        requestedModel: 'openai/whisper-1',
        user,
        organizationId: undefined,
        kiloCreditsFallback: false,
      })
    ).resolves.toEqual(unreadable);
  });

  it('falls back to Kilo’s OpenRouter account', async () => {
    const result = await getTranscriptionProvider({
      requestedModel: 'openai/whisper-1',
      user,
      organizationId: undefined,
      kiloCreditsFallback: false,
    });

    expect(result).toEqual({ provider: OPENROUTER, userByok: null });
  });
});
