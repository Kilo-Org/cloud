import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, test } from '@jest/globals';
import {
  getProvider,
  previewByokRouting,
} from '@kilocode/web-shared/lib/ai-gateway/providers/get-provider';
import { getProviderInput } from '@kilocode/web-shared/tests/helpers/get-provider-input.helper';
import {
  expectProviderResult,
  firstRoute,
  onlyRoute,
} from '@kilocode/web-shared/tests/helpers/get-provider-result.helper';
import type { ProviderRoutingDecision } from '@kilocode/web-shared/lib/ai-gateway/providers/routing-decision';
import {
  findDirectByokCatalogModels,
  getDirectByokModel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import type * as directByokModule from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import {
  getModelGatewayUserByokProviders,
  getModelInferenceUserByokProviders,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import type * as byokModule from '@kilocode/web-shared/lib/ai-gateway/byok';
import type * as gatewayModelsCacheModule from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { isValidOpenRouterModelId } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { shouldRouteToVercel } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel';
import { getGoogleServiceAccountAccessToken } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/google-service-account';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type { GatewayChatApiKind } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { EmptyFraudDetectionHeaders } from '@kilocode/web-shared/lib/fraud-detection-headers';
import type { ByokPrivateProviderDefinition } from '@kilocode/db/schema-types';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { byok_api_keys, type User } from '@kilocode/db/schema';
import { and, eq } from 'drizzle-orm';
import {
  testByokEnvelope,
  useFakeByokKms,
} from '@kilocode/web-shared/tests/helpers/byok-kms.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => ({
  ...jest.requireActual<typeof directByokModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok'
  ),
  findDirectByokCatalogModels: jest.fn(),
  getDirectByokModel: jest.fn(
    jest.requireActual<typeof directByokModule>(
      '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok'
    ).getDirectByokModel
  ),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => ({
  ...jest.requireActual<typeof byokModule>('@kilocode/web-shared/lib/ai-gateway/byok'),
  getModelInferenceUserByokProviders: jest.fn(),
  getModelGatewayUserByokProviders: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  ...jest.requireActual<typeof gatewayModelsCacheModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'
  ),
  isValidOpenRouterModelId: jest.fn(),
  resolveOpenRouterModelAlias: jest.fn(async (modelId: string) =>
    modelId === LATEST_ALIAS ? 'moonshotai/kimi-k2.6' : modelId
  ),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-llm/google-service-account', () => ({
  getGoogleServiceAccountAccessToken: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/vercel', () => ({
  canRouteToVercel: jest.fn(async () => false),
  shouldRouteToVercel: jest.fn(async () => false),
  isValidVercelModelId: jest.fn(async () => false),
}));

const actualDirectByok = jest.requireActual<typeof directByokModule>(
  '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok'
);

const CATALOG_MODEL = 'moonshotai/kimi-k2.6';
const LATEST_ALIAS = '~moonshotai/kimi-latest';
const PRIVATE_PROVIDER_ID = 'private-a1b2c3d4e5';
const OTHER_PRIVATE_PROVIDER_ID = 'private-f6g7h8i9j0';
const CREDENTIALS = JSON.stringify({ type: 'api_key', api_key: 'private-provider-secret' });
const SERVICE_ACCOUNT_CREDENTIALS = JSON.stringify({
  type: 'service_account',
  project_id: 'acme',
  private_key_id: 'key-id',
  private_key: 'private-key',
  client_email: 'gateway@acme.iam.gserviceaccount.com',
  client_id: 'client-id',
  auth_uri: 'https://accounts.google.com/o/oauth2/auth',
  token_uri: 'https://oauth2.googleapis.com/token',
  auth_provider_x509_cert_url: 'https://www.googleapis.com/oauth2/v1/certs',
  client_x509_cert_url: 'https://www.googleapis.com/robot/v1/metadata/x509/gateway',
});

type DefinitionOf<T extends ByokPrivateProviderDefinition['type']> = Extract<
  ByokPrivateProviderDefinition,
  { type: T }
>;

function privateProvider(
  overrides: Partial<DefinitionOf<'standard'>> = {}
): DefinitionOf<'standard'> {
  return {
    type: 'standard',
    credentials_type: 'api_key',
    name: 'Acme',
    base_url: 'https://llm.acme.example/v1',
    api_kinds: ['chat_completions'],
    disable_url_suffix: false,
    reasoning_format: 'reasoning-details',
    send_prompt_cache_key: false,
    send_max_completion_tokens: false,
    models: [
      {
        id: 'acme/coder',
        internal_id: 'coder-v2',
        context_length: 1000,
        max_completion_tokens: 10,
      },
      { id: CATALOG_MODEL, internal_id: 'kimi', context_length: 1000, max_completion_tokens: 10 },
    ],
    ...overrides,
  };
}

/** A standard provider, one of two that authenticate with a service account (Vertex AI the other). */
function serviceAccountProvider(
  overrides: Partial<DefinitionOf<'standard'>> = {}
): DefinitionOf<'standard'> {
  return privateProvider({ credentials_type: 'service_account', ...overrides });
}

function request(model: string, apiKind: GatewayChatApiKind = 'chat_completions'): GatewayRequest {
  switch (apiKind) {
    case 'chat_completions':
      return { kind: apiKind, body: { model, messages: [] } };
    case 'responses':
      return { kind: apiKind, body: { model, input: 'hello' } };
    case 'messages':
      return { kind: apiKind, body: { model, messages: [], max_tokens: 16 } };
    case 'generate_content':
      return { kind: apiKind, body: { model: model, contents: [] } };
  }
}

type KeyRow = {
  providerId: string;
  privateProvider?: ByokPrivateProviderDefinition;
  catalogMode?: boolean;
  isEnabled?: boolean;
  priority?: number;
  secret?: string;
  /** The KMS service cannot open the key's envelope. */
  undecryptable?: boolean;
};

async function organizationWithKeys(user: User, keys: KeyRow[]): Promise<string> {
  const organization = await createTestOrganization(
    `Private provider ${crypto.randomUUID()}`,
    user.id,
    0
  );
  await db.insert(byok_api_keys).values(
    keys.map(key => ({
      organization_id: organization.id,
      provider_id: key.providerId,
      encrypted_api_key_envelope: key.undecryptable
        ? testByokEnvelope(key.secret ?? CREDENTIALS, randomBytes(32).toString('base64'))
        : testByokEnvelope(key.secret ?? CREDENTIALS),
      created_by: user.id,
      is_enabled: key.isEnabled ?? true,
      settings: {
        serve_catalog_models: key.catalogMode ?? false,
        priority: key.priority,
        private_provider: key.privateProvider,
      },
    }))
  );
  return organization.id;
}

async function route(
  user: User,
  organizationId: string | undefined,
  model: string,
  options: {
    apiKind?: GatewayChatApiKind;
    privateModelAllowed?: boolean;
    byokKiloCreditsFallback?: boolean;
    autoModel?: boolean;
  } = {}
) {
  let decision: ProviderRoutingDecision | undefined;
  const result = await getProvider(
    getProviderInput({
      requestedModel: model,
      request: request(model, options.apiKind),
      user,
      organizationId,
      byokKiloCreditsFallback: options.byokKiloCreditsFallback ?? false,
      ...(options.autoModel !== undefined && { autoModel: options.autoModel }),
      isDirectByokProviderAllowed: async target =>
        target.kind !== 'private-provider' || (options.privateModelAllowed ?? true),
      onDecision: recorded => {
        decision = recorded;
      },
    })
  );
  if (!decision) throw new Error('getProvider reported no decision');
  return { result, decision };
}

function privateProviderSteps(decision: ProviderRoutingDecision) {
  return decision.steps.filter(step => step.step === 'direct-byok-model');
}

useFakeByokKms();

beforeEach(() => {
  // No provider of `DIRECT_BYOK_PROVIDERS` serves the catalog id; the owner's private providers may.
  jest
    .mocked(findDirectByokCatalogModels)
    .mockImplementation(async (catalogModelId, providers) =>
      providers ? actualDirectByok.findDirectByokCatalogModels(catalogModelId, providers) : []
    );
  jest.mocked(getModelInferenceUserByokProviders).mockResolvedValue([]);
  jest.mocked(getModelGatewayUserByokProviders).mockResolvedValue(['openrouter']);
  jest.mocked(isValidOpenRouterModelId).mockImplementation(async id => id === CATALOG_MODEL);
  jest.mocked(shouldRouteToVercel).mockResolvedValue(false);
});

describe('getProvider for a private provider model id', () => {
  test('serves the model with the private provider, exempt from the organization policy', async () => {
    const user = await insertTestUser();
    const definition = privateProvider();
    definition.models[0].pricing = [
      {
        start_context_length: 0,
        pricing: {
          prompt_per_million: 1,
          completion_per_million: 2,
          input_cache_read_per_million: null,
          input_cache_write_per_million: null,
        },
      },
    ];
    const organizationId = await organizationWithKeys(user, [
      { providerId: PRIVATE_PROVIDER_ID, privateProvider: definition },
    ]);

    const { result, decision } = await route(
      user,
      organizationId,
      `${PRIVATE_PROVIDER_ID}/acme/coder`
    );

    const served = await onlyRoute(result);
    expect(served).toMatchObject({
      provider: {
        type: 'direct-byok',
        apiUrl: 'https://llm.acme.example/v1',
        apiKey: 'private-provider-secret',
        inferenceProviderId: PRIVATE_PROVIDER_ID,
      },
      userByok: [{ decryptedAPIKey: CREDENTIALS, providerId: PRIVATE_PROVIDER_ID }],
      directByokPricing: definition.models[0].pricing,
      isFree: false,
      bypassAccessCheck: true,
    });
    expect(privateProviderSteps(decision)).toEqual([
      { step: 'direct-byok-model', outcome: 'selected', provider_id: PRIVATE_PROVIDER_ID },
    ]);
    expect(decision.result).toMatchObject({
      kind: 'provider',
      route: 'direct-byok-model',
      provider_type: 'direct-byok',
      payer: 'owner-byok-key',
    });
  });

  describe.each([
    { setting: false, autoModel: false },
    { setting: true, autoModel: false },
    { setting: false, autoModel: true },
    { setting: true, autoModel: true },
  ])(
    'with a key the KMS service cannot open (setting $setting, auto model $autoModel)',
    ({ setting, autoModel }) => {
      const options = { byokKiloCreditsFallback: setting, autoModel };

      test('refuses the private provider model id as unreadable, never falling back to Kilo', async () => {
        const user = await insertTestUser();
        const organizationId = await organizationWithKeys(user, [
          {
            providerId: PRIVATE_PROVIDER_ID,
            privateProvider: privateProvider(),
            undecryptable: true,
          },
        ]);

        const { result, decision } = await route(
          user,
          organizationId,
          `${PRIVATE_PROVIDER_ID}/acme/coder`,
          options
        );

        expect(result).toEqual({ kind: 'byok-key-unreadable', providerModelId: true });
        expect(privateProviderSteps(decision)).toEqual([
          {
            step: 'direct-byok-model',
            outcome: 'rejected',
            provider_id: PRIVATE_PROVIDER_ID,
            reason: 'unreadable-credential',
          },
        ]);
        expect(decision.steps.filter(step => step.step === 'kilo-credits-fallback')).toEqual([]);
        expect(decision.steps.filter(step => step.step === 'kilo')).toEqual([]);
        expect(decision.result).toEqual({ kind: 'byok-key-unreadable' });
      });

      test('still serves the private provider model id with a readable key', async () => {
        const user = await insertTestUser();
        const organizationId = await organizationWithKeys(user, [
          { providerId: PRIVATE_PROVIDER_ID, privateProvider: privateProvider() },
        ]);

        const { result } = await route(
          user,
          organizationId,
          `${PRIVATE_PROVIDER_ID}/acme/coder`,
          options
        );

        const routes = await onlyRoute(result);
        expect(routes.userByok?.[0]?.providerId).toBe(PRIVATE_PROVIDER_ID);
        expect(routes.kiloCreditsFallback).toBeUndefined();
      });
    }
  );

  test('never reports a request the private provider pays for as free, whatever the model id', async () => {
    const user = await insertTestUser();
    const base = privateProvider();
    const organizationId = await organizationWithKeys(user, [
      {
        providerId: PRIVATE_PROVIDER_ID,
        privateProvider: privateProvider({
          models: [{ ...base.models[0], id: 'acme/coder-free' }],
        }),
      },
    ]);

    const { result, decision } = await route(
      user,
      organizationId,
      `${PRIVATE_PROVIDER_ID}/acme/coder-free`
    );

    expect(await onlyRoute(result)).toMatchObject({ isFree: false });
    expect(decision.result).toMatchObject({ is_free: false });
  });

  test.each([
    {
      name: 'a personal request',
      keys: [{ providerId: PRIVATE_PROVIDER_ID, privateProvider: privateProvider() }],
      personal: true,
      model: `${PRIVATE_PROVIDER_ID}/acme/coder`,
      reason: 'no-organization',
    },
    {
      name: 'a private provider the organization does not have',
      keys: [{ providerId: OTHER_PRIVATE_PROVIDER_ID, privateProvider: privateProvider() }],
      model: `${PRIVATE_PROVIDER_ID}/acme/coder`,
      reason: 'no-key',
    },
    {
      name: 'a disabled private provider',
      keys: [
        { providerId: PRIVATE_PROVIDER_ID, privateProvider: privateProvider(), isEnabled: false },
      ],
      model: `${PRIVATE_PROVIDER_ID}/acme/coder`,
      reason: 'disabled',
    },
    {
      name: 'a model the private provider does not list',
      keys: [{ providerId: PRIVATE_PROVIDER_ID, privateProvider: privateProvider() }],
      model: `${PRIVATE_PROVIDER_ID}/acme/other`,
      reason: 'unknown-model',
    },
    {
      name: 'credentials that do not parse',
      keys: [
        { providerId: PRIVATE_PROVIDER_ID, privateProvider: privateProvider(), secret: 'not json' },
      ],
      model: `${PRIVATE_PROVIDER_ID}/acme/coder`,
      reason: 'invalid-credentials',
    },
    {
      name: 'credentials of another type than the definition says',
      keys: [
        {
          providerId: PRIVATE_PROVIDER_ID,
          privateProvider: privateProvider(),
          secret: SERVICE_ACCOUNT_CREDENTIALS,
        },
      ],
      model: `${PRIVATE_PROVIDER_ID}/acme/coder`,
      reason: 'invalid-credentials',
    },
    {
      name: 'a stored definition of the old shape',
      keys: [
        {
          providerId: PRIVATE_PROVIDER_ID,
          privateProvider: {
            name: 'Acme',
            base_url: 'https://llm.acme.example/v1',
            api_kinds: ['chat_completions'],
            client_provider: 'openrouter',
            reasoning_format: 'reasoning-details',
            models: privateProvider().models,
          } as unknown as ByokPrivateProviderDefinition,
        },
      ],
      model: `${PRIVATE_PROVIDER_ID}/acme/coder`,
      reason: 'no-key',
    },
    {
      name: 'a stored definition of a removed provider type',
      keys: [
        {
          providerId: PRIVATE_PROVIDER_ID,
          privateProvider: {
            ...privateProvider(),
            type: 'openai-compatible',
          } as unknown as ByokPrivateProviderDefinition,
        },
      ],
      model: `${PRIVATE_PROVIDER_ID}/acme/coder`,
      reason: 'no-key',
    },
    {
      name: 'a stored standard definition without send_max_completion_tokens',
      keys: [
        {
          providerId: PRIVATE_PROVIDER_ID,
          privateProvider: (({ send_max_completion_tokens: _unset, ...rest }) =>
            rest as unknown as ByokPrivateProviderDefinition)(privateProvider()),
        },
      ],
      model: `${PRIVATE_PROVIDER_ID}/acme/coder`,
      reason: 'no-key',
    },
    {
      name: 'a stored definition that no longer parses',
      keys: [
        {
          providerId: PRIVATE_PROVIDER_ID,
          privateProvider: { name: 'Broken' } as unknown as ByokPrivateProviderDefinition,
        },
      ],
      model: `${PRIVATE_PROVIDER_ID}/acme/coder`,
      reason: 'no-key',
    },
  ])('answers $name like an unknown model, never with another route', async testCase => {
    const user = await insertTestUser();
    const organizationId = await organizationWithKeys(user, [
      ...testCase.keys,
      { providerId: 'openrouter' },
    ]);
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});

    const { result, decision } = await route(
      user,
      testCase.personal ? undefined : organizationId,
      testCase.model
    );

    error.mockRestore();
    expect(result).toEqual({ kind: 'byok-private-provider-unavailable' });
    expect(privateProviderSteps(decision)).toEqual([
      {
        step: 'direct-byok-model',
        outcome: 'rejected',
        provider_id: PRIVATE_PROVIDER_ID,
        reason: testCase.reason,
      },
    ]);
    expect(decision.result).toEqual({ kind: 'byok-private-provider-unavailable' });
  });

  test('serves the credential and URL of one saved definition while an update is in flight', async () => {
    const user = await insertTestUser();
    const organizationId = await organizationWithKeys(user, [
      { providerId: PRIVATE_PROVIDER_ID, privateProvider: privateProvider() },
    ]);
    const rotated = JSON.stringify({ type: 'api_key', api_key: 'rotated-secret' });
    // The update commits after routing read the definition, before it decrypts the credential.
    jest.mocked(getDirectByokModel).mockImplementationOnce(async (...args) => {
      await db
        .update(byok_api_keys)
        .set({
          encrypted_api_key_envelope: testByokEnvelope(rotated),
          settings: {
            serve_catalog_models: false,
            private_provider: privateProvider({ base_url: 'https://llm.moved.example/v1' }),
          },
        })
        .where(
          and(
            eq(byok_api_keys.organization_id, organizationId),
            eq(byok_api_keys.provider_id, PRIVATE_PROVIDER_ID)
          )
        );
      return actualDirectByok.getDirectByokModel(...args);
    });

    const { result } = await route(user, organizationId, `${PRIVATE_PROVIDER_ID}/acme/coder`);

    expect(await onlyRoute(result)).toMatchObject({
      provider: { apiUrl: 'https://llm.acme.example/v1', apiKey: 'private-provider-secret' },
      userByok: [{ decryptedAPIKey: CREDENTIALS }],
    });
  });

  test.each([false, true])(
    'serves Vertex AI Claude on its rawPredict URL and Gemini on the OpenAI-compatible endpoint (stream: %s)',
    async stream => {
      jest.mocked(getGoogleServiceAccountAccessToken).mockResolvedValue('vertex-access-token');
      const locationUrl =
        'https://aiplatform.googleapis.com/v1/projects/acme-project/locations/global';
      const user = await insertTestUser();
      const organizationId = await organizationWithKeys(user, [
        {
          providerId: PRIVATE_PROVIDER_ID,
          secret: SERVICE_ACCOUNT_CREDENTIALS,
          privateProvider: {
            type: 'vertex',
            credentials_type: 'service_account',
            name: 'Acme',
            project: 'acme-project',
            location: 'global',
            models: [
              {
                id: 'claude',
                internal_id: 'claude-sonnet-4-5@20250929',
                endpoint: 'raw-predict-messages',
                context_length: 1000,
                max_completion_tokens: 10,
              },
              {
                id: 'gemini',
                internal_id: 'gemini-3.5-flash',
                endpoint: 'openapi-chat-and-generate-content',
                context_length: 1000,
                max_completion_tokens: 10,
              },
            ],
          },
        },
      ]);

      const serve = async (id: string, apiKind: GatewayChatApiKind) => {
        const model = `${PRIVATE_PROVIDER_ID}/${id}`;
        const requested = request(model, apiKind);
        requested.body.stream = stream;
        return onlyRoute(
          await getProvider(
            getProviderInput({
              requestedModel: model,
              request: requested,
              user,
              organizationId,
              isDirectByokProviderAllowed: async () => true,
            })
          )
        );
      };

      expect(await serve('claude', 'messages')).toMatchObject({
        provider: {
          type: 'direct-byok',
          apiUrl: `${locationUrl}/publishers/anthropic/models/claude-sonnet-4-5@20250929:${stream ? 'streamRawPredict' : 'rawPredict'}`,
          disableUrlSuffix: true,
          apiKey: 'vertex-access-token',
          supportedChatApis: ['messages'],
        },
      });
      expect(await serve('gemini', 'chat_completions')).toMatchObject({
        provider: {
          type: 'direct-byok',
          apiUrl: `${locationUrl}/endpoints/openapi`,
          apiUrlOverrides: { generate_content: locationUrl },
          disableUrlSuffix: false,
          apiKey: 'vertex-access-token',
          supportedChatApis: ['chat_completions', 'generate_content'],
        },
      });
      jest.mocked(getGoogleServiceAccountAccessToken).mockReset();
    }
  );

  test('serves a Bedrock model from its endpoint in the region of the provider', async () => {
    const user = await insertTestUser();
    const organizationId = await organizationWithKeys(user, [
      {
        providerId: PRIVATE_PROVIDER_ID,
        secret: JSON.stringify({
          type: 'aws_bedrock',
          access_key_id: 'AKIA',
          secret_access_key: 'secret',
        }),
        privateProvider: {
          type: 'bedrock',
          credentials_type: 'aws_bedrock',
          name: 'Acme',
          region: 'eu-west-1',
          models: [
            {
              id: 'claude',
              internal_id: 'global.anthropic.claude-sonnet-4-6',
              endpoint: 'runtime-messages',
              context_length: 1000,
              max_completion_tokens: 10,
            },
          ],
        },
      },
    ]);

    const { result } = await route(user, organizationId, `${PRIVATE_PROVIDER_ID}/claude`, {
      apiKind: 'messages',
    });

    expect(await onlyRoute(result)).toMatchObject({
      provider: {
        type: 'direct-byok',
        apiUrl: 'https://bedrock-runtime.eu-west-1.amazonaws.com/anthropic/v1',
        awsBedrock: { access_key_id: 'AKIA', region: 'eu-west-1' },
        supportedChatApis: ['messages'],
      },
    });
  });

  test('refuses a bespoke id of a catalog-mode private provider, naming the catalog id', async () => {
    const user = await insertTestUser();
    const organizationId = await organizationWithKeys(user, [
      { providerId: PRIVATE_PROVIDER_ID, privateProvider: privateProvider(), catalogMode: true },
    ]);

    const catalog = await route(user, organizationId, `${PRIVATE_PROVIDER_ID}/${CATALOG_MODEL}`);
    const bespoke = await route(user, organizationId, `${PRIVATE_PROVIDER_ID}/acme/coder`);

    expect(catalog.result).toEqual({
      kind: 'direct-byok-catalog-only',
      keyLabel: 'Acme private provider',
      catalogModelId: CATALOG_MODEL,
    });
    expect(bespoke.result).toEqual({
      kind: 'direct-byok-catalog-only',
      keyLabel: 'Acme private provider',
      catalogModelId: null,
    });
    expect(privateProviderSteps(catalog.decision)).toEqual([
      {
        step: 'direct-byok-model',
        outcome: 'rejected',
        provider_id: PRIVATE_PROVIDER_ID,
        reason: 'catalog-only',
        catalog_model_id: CATALOG_MODEL,
      },
    ]);
  });

  test('applies the stored request URL, headers and body options', async () => {
    const user = await insertTestUser();
    const url =
      'https://acme.openai.azure.com/openai/deployments/coder/chat/completions?api-version=2025-04-01';
    const organizationId = await organizationWithKeys(user, [
      {
        providerId: PRIVATE_PROVIDER_ID,
        privateProvider: {
          ...privateProvider({
            extra_headers: { 'OpenAI-Project': 'proj-1' },
            extra_body: { temperature: 0.2 },
            remove_from_body: ['stream_options'],
            reasoning_effort_map: { xhigh: 'high' },
          }),
          base_url: url,
          disable_url_suffix: true,
        },
      },
    ]);

    const { result } = await route(user, organizationId, `${PRIVATE_PROVIDER_ID}/acme/coder`);

    const served = await onlyRoute(result);
    expect(served.provider).toMatchObject({
      apiUrl: url,
      apiUrlOverrides: {},
      disableUrlSuffix: true,
    });
    const body: Record<string, unknown> = {
      model: `${PRIVATE_PROVIDER_ID}/acme/coder`,
      messages: [],
      stream_options: { include_usage: true },
      reasoning: { effort: 'xhigh' },
      user: 'kilo-user-hash',
    };
    const extraHeaders: Record<string, string> = {};
    await served.provider.transformRequest({
      provider: served.provider,
      model: `${PRIVATE_PROVIDER_ID}/acme/coder`,
      request: { kind: 'chat_completions', body } as unknown as GatewayRequest,
      originalHeaders: EmptyFraudDetectionHeaders,
      extraHeaders,
      userByok: served.userByok,
      kilo_user_id: user.id,
      organization_id: organizationId,
      session_id: null,
    });
    expect(body).toEqual({
      model: 'coder-v2',
      messages: [],
      reasoning: { effort: 'high' },
      temperature: 0.2,
    });
    expect(extraHeaders).toEqual({ 'openai-project': 'proj-1' });
  });

  test('renames max_tokens only for a provider that sends max_completion_tokens', async () => {
    const user = await insertTestUser();
    const served = async (privateProviders: ByokPrivateProviderDefinition) => {
      const organizationId = await organizationWithKeys(user, [
        { providerId: PRIVATE_PROVIDER_ID, privateProvider: privateProviders },
      ]);
      const { result } = await route(user, organizationId, `${PRIVATE_PROVIDER_ID}/acme/coder`);
      const provider = (await onlyRoute(result)).provider;
      const body: Record<string, unknown> = { model: 'x', messages: [], max_tokens: 16 };
      await provider.transformRequest({
        provider,
        model: `${PRIVATE_PROVIDER_ID}/acme/coder`,
        request: { kind: 'chat_completions', body } as unknown as GatewayRequest,
        originalHeaders: EmptyFraudDetectionHeaders,
        extraHeaders: {},
        userByok: null,
        kilo_user_id: user.id,
        organization_id: organizationId,
        session_id: null,
      });
      return body;
    };

    expect(await served(privateProvider({ send_max_completion_tokens: true }))).toMatchObject({
      max_completion_tokens: 16,
    });
    expect(await served(privateProvider({ send_max_completion_tokens: false }))).toMatchObject({
      max_tokens: 16,
    });
  });
});

describe('getProvider for private provider models that set their own catalog mode', () => {
  function mixedProvider() {
    const base = privateProvider();
    return privateProvider({
      models: [base.models[0], { ...base.models[1], serve_catalog_models: true }],
    });
  }

  test('serves a catalog-mode model under its catalog id only, and the others under their bespoke ids', async () => {
    const user = await insertTestUser();
    const organizationId = await organizationWithKeys(user, [
      { providerId: PRIVATE_PROVIDER_ID, privateProvider: mixedProvider() },
    ]);

    const catalog = await route(user, organizationId, CATALOG_MODEL);
    const catalogBespoke = await route(
      user,
      organizationId,
      `${PRIVATE_PROVIDER_ID}/${CATALOG_MODEL}`
    );
    const bespoke = await route(user, organizationId, `${PRIVATE_PROVIDER_ID}/acme/coder`);

    expect(await onlyRoute(catalog.result)).toMatchObject({
      provider: { type: 'direct-byok', apiUrl: 'https://llm.acme.example/v1' },
      bypassAccessCheck: false,
    });
    expect(catalogBespoke.result).toEqual({
      kind: 'direct-byok-catalog-only',
      keyLabel: 'Acme private provider',
      catalogModelId: CATALOG_MODEL,
    });
    expect(await onlyRoute(bespoke.result)).toMatchObject({
      provider: { type: 'direct-byok', apiUrl: 'https://llm.acme.example/v1' },
      bypassAccessCheck: true,
    });
  });

  test('serves a model outside catalog mode under its bespoke id when the key is in catalog mode', async () => {
    const user = await insertTestUser();
    const base = privateProvider();
    const organizationId = await organizationWithKeys(user, [
      {
        providerId: PRIVATE_PROVIDER_ID,
        privateProvider: privateProvider({
          models: [base.models[0], { ...base.models[1], serve_catalog_models: false }],
        }),
        catalogMode: true,
      },
    ]);

    const catalog = await route(user, organizationId, CATALOG_MODEL);
    const catalogBespoke = await route(
      user,
      organizationId,
      `${PRIVATE_PROVIDER_ID}/${CATALOG_MODEL}`
    );
    const bespoke = await route(user, organizationId, `${PRIVATE_PROVIDER_ID}/acme/coder`);

    expect(await onlyRoute(catalog.result)).not.toMatchObject({
      provider: { type: 'direct-byok' },
    });
    expect(catalog.decision.byok_candidates).toEqual([
      expect.objectContaining({
        provider_id: PRIVATE_PROVIDER_ID,
        outcome: 'skipped',
        reason: 'not-catalog-mode',
      }),
    ]);
    expect(await onlyRoute(catalogBespoke.result)).toMatchObject({
      provider: { type: 'direct-byok' },
      bypassAccessCheck: true,
    });
    expect(bespoke.result).toEqual({
      kind: 'direct-byok-catalog-only',
      keyLabel: 'Acme private provider',
      catalogModelId: null,
    });
  });
});

describe('getProvider for a catalog id a private provider serves in catalog mode', () => {
  test('serves it with the private provider ahead of other keys by default, failing over to them', async () => {
    const user = await insertTestUser();
    const organizationId = await organizationWithKeys(user, [
      { providerId: 'openrouter' },
      { providerId: PRIVATE_PROVIDER_ID, privateProvider: privateProvider(), catalogMode: true },
    ]);

    const { result, decision } = await route(user, organizationId, CATALOG_MODEL);

    expectProviderResult(result);
    expect(result.routes).toHaveLength(2);
    expect(await result.routes[0]()).toMatchObject({
      provider: { type: 'direct-byok', inferenceProviderId: PRIVATE_PROVIDER_ID },
      userByok: [{ providerId: PRIVATE_PROVIDER_ID }],
      bypassAccessCheck: false,
    });
    expect(await result.routes[1]?.()).toMatchObject({ userByok: [{ providerId: 'openrouter' }] });
    expect(decision.byok_candidates).toEqual([
      expect.objectContaining({
        route: 'direct-byok',
        provider_id: PRIVATE_PROVIDER_ID,
        default_rank: -1,
        outcome: 'selected',
      }),
      expect.objectContaining({ route: 'gateway-byok', provider_id: 'openrouter' }),
    ]);
  });

  test('follows the owner priority over the default rank', async () => {
    const user = await insertTestUser();
    const organizationId = await organizationWithKeys(user, [
      { providerId: 'openrouter', priority: 0 },
      {
        providerId: PRIVATE_PROVIDER_ID,
        privateProvider: privateProvider(),
        catalogMode: true,
        priority: 1,
      },
    ]);

    const { result } = await route(user, organizationId, CATALOG_MODEL);

    expect(await firstRoute(result)).toMatchObject({ userByok: [{ providerId: 'openrouter' }] });
  });

  test('skips the private provider when the organization model policy does not admit the model', async () => {
    const user = await insertTestUser();
    const organizationId = await organizationWithKeys(user, [
      { providerId: 'openrouter' },
      { providerId: PRIVATE_PROVIDER_ID, privateProvider: privateProvider(), catalogMode: true },
    ]);

    const { result, decision } = await route(user, organizationId, CATALOG_MODEL, {
      privateModelAllowed: false,
    });

    expect(await onlyRoute(result)).toMatchObject({ userByok: [{ providerId: 'openrouter' }] });
    expect(decision.steps).toContainEqual({
      step: 'organization-policy',
      excluded_provider_ids: [PRIVATE_PROVIDER_ID],
    });
  });

  test('ignores private providers outside catalog mode and models they do not list', async () => {
    const user = await insertTestUser();
    const organizationId = await organizationWithKeys(user, [
      { providerId: PRIVATE_PROVIDER_ID, privateProvider: privateProvider() },
      {
        providerId: OTHER_PRIVATE_PROVIDER_ID,
        privateProvider: privateProvider({ models: [privateProvider().models[0]] }),
        catalogMode: true,
      },
    ]);
    jest.mocked(getModelGatewayUserByokProviders).mockResolvedValue([]);

    const { result } = await route(user, organizationId, CATALOG_MODEL);

    expect(await onlyRoute(result)).toMatchObject({ userByok: null });
  });

  test('fails over to the next key when authenticating with the first upstream fails', async () => {
    const user = await insertTestUser();
    const organizationId = await organizationWithKeys(user, [
      {
        providerId: PRIVATE_PROVIDER_ID,
        privateProvider: serviceAccountProvider(),
        catalogMode: true,
        priority: 0,
        secret: SERVICE_ACCOUNT_CREDENTIALS,
      },
      { providerId: 'openrouter', priority: 1 },
    ]);
    jest
      .mocked(getGoogleServiceAccountAccessToken)
      .mockRejectedValueOnce(new Error('token exchange failed'));
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});

    const { result, decision } = await route(user, organizationId, CATALOG_MODEL);

    error.mockRestore();
    expect(getGoogleServiceAccountAccessToken).toHaveBeenCalledTimes(1);
    expect(await onlyRoute(result)).toMatchObject({ userByok: [{ providerId: 'openrouter' }] });
    expect(decision.byok_candidates).toEqual([
      expect.objectContaining({
        provider_id: PRIVATE_PROVIDER_ID,
        outcome: 'skipped',
        reason: 'unusable-credential',
      }),
      expect.objectContaining({ provider_id: 'openrouter', outcome: 'selected' }),
    ]);
    expect(decision.result).toMatchObject({ byok_provider_ids: ['openrouter'] });
  });

  test('routes catalog requests only over the ordered APIs of the private model', async () => {
    const user = await insertTestUser();
    const privateProvider = serviceAccountProvider({
      api_kinds: ['chat_completions', 'messages', 'generate_content'],
    });
    const model = privateProvider.models.find(model => model.id === CATALOG_MODEL);
    if (!model) throw new Error('expected a catalog model');
    model.api_kinds = ['generate_content', 'chat_completions'];
    const organizationId = await organizationWithKeys(user, [
      {
        providerId: PRIVATE_PROVIDER_ID,
        privateProvider,
        catalogMode: true,
        secret: SERVICE_ACCOUNT_CREDENTIALS,
      },
    ]);
    jest.mocked(getModelGatewayUserByokProviders).mockResolvedValue([]);
    jest.mocked(getGoogleServiceAccountAccessToken).mockClear();

    const { result, decision } = await route(user, organizationId, CATALOG_MODEL, {
      apiKind: 'messages',
    });

    // The mismatch is known from the definition, so routing never authenticates with the upstream.
    expect(getGoogleServiceAccountAccessToken).not.toHaveBeenCalled();
    expect(result).toEqual({
      kind: 'direct-byok-unsupported-api-kind',
      providerId: PRIVATE_PROVIDER_ID,
      keyLabel: 'Acme private provider',
      supportedApiKinds: ['generate_content', 'chat_completions'],
    });
    expect(decision.result).toMatchObject({
      route: 'unsupported-api-kind',
      provider_type: 'direct-byok',
      byok_provider_ids: [PRIVATE_PROVIDER_ID],
    });
    expect(decision.steps).toContainEqual({
      step: 'unsupported-api-kind',
      outcome: 'selected',
      provider_id: PRIVATE_PROVIDER_ID,
      supported_api_kinds: ['generate_content', 'chat_completions'],
    });

    for (const apiKind of ['generate_content', 'chat_completions'] as const) {
      jest.mocked(getGoogleServiceAccountAccessToken).mockResolvedValueOnce('access-token');
      const allowed = await route(user, organizationId, CATALOG_MODEL, { apiKind });
      expect(await onlyRoute(allowed.result)).toMatchObject({
        provider: {
          type: 'direct-byok',
          inferenceProviderId: PRIVATE_PROVIDER_ID,
          apiKey: 'access-token',
          apiUrlOverrides: { generate_content: privateProvider.base_url },
          supportedChatApis: ['generate_content', 'chat_completions'],
        },
      });
    }
  });

  test("serves a latest alias with the private provider model of the alias's target", async () => {
    const user = await insertTestUser();
    const organizationId = await organizationWithKeys(user, [
      { providerId: PRIVATE_PROVIDER_ID, privateProvider: privateProvider(), catalogMode: true },
    ]);
    jest.mocked(getModelGatewayUserByokProviders).mockResolvedValue([]);
    jest
      .mocked(isValidOpenRouterModelId)
      .mockImplementation(async id => id === CATALOG_MODEL || id === LATEST_ALIAS);

    const { result } = await route(user, organizationId, LATEST_ALIAS);

    const served = await onlyRoute(result);
    expect(served).toMatchObject({ userByok: [{ providerId: PRIVATE_PROVIDER_ID }] });
    const body = { model: LATEST_ALIAS, messages: [] };
    await served.provider.transformRequest({
      provider: served.provider,
      model: LATEST_ALIAS,
      request: { kind: 'chat_completions', body },
      originalHeaders: EmptyFraudDetectionHeaders,
      extraHeaders: {},
      userByok: served.userByok,
      kilo_user_id: user.id,
      organization_id: organizationId,
      session_id: null,
    });
    expect(body.model).toBe('kimi');
  });

  test('never applies to a personal request', async () => {
    const user = await insertTestUser();
    await organizationWithKeys(user, [
      { providerId: PRIVATE_PROVIDER_ID, privateProvider: privateProvider(), catalogMode: true },
    ]);
    jest.mocked(getModelGatewayUserByokProviders).mockResolvedValue([]);

    const { result } = await route(user, undefined, CATALOG_MODEL);

    expect(await onlyRoute(result)).toMatchObject({ userByok: null });
  });
});

describe('previewByokRouting with private providers', () => {
  test.each([
    { apiKind: 'chat_completions' as const, outcome: 'used', reason: 'serves' },
    { apiKind: 'messages' as const, outcome: 'skipped', reason: 'unsupported-api-kind' },
  ])('shows a catalog-mode private provider for $apiKind', async ({ apiKind, outcome, reason }) => {
    const user = await insertTestUser();
    const organizationId = await organizationWithKeys(user, [
      { providerId: 'openrouter' },
      { providerId: PRIVATE_PROVIDER_ID, privateProvider: privateProvider(), catalogMode: true },
    ]);

    const preview = await previewByokRouting({
      kiloCreditsFallback: false,
      fromDb: db,
      owner: { type: 'organization', id: organizationId },
      requestedModel: CATALOG_MODEL,
      apiKind,
    });

    expect(preview).toMatchObject({ kind: 'routes' });
    if (preview.kind !== 'routes') throw new Error('expected routes');
    expect(preview.steps[0]).toEqual({
      route: 'direct-byok',
      outcome,
      providerId: PRIVATE_PROVIDER_ID,
      reason,
      supportedApiKinds: ['chat_completions'],
    });
  });

  test('explains a private provider outside catalog mode that lists the catalog id', async () => {
    const user = await insertTestUser();
    const organizationId = await organizationWithKeys(user, [
      { providerId: PRIVATE_PROVIDER_ID, privateProvider: privateProvider() },
    ]);

    const preview = await previewByokRouting({
      kiloCreditsFallback: false,
      fromDb: db,
      owner: { type: 'organization', id: organizationId },
      requestedModel: CATALOG_MODEL,
      apiKind: 'chat_completions',
    });

    if (preview.kind !== 'routes') throw new Error('expected routes');
    expect(preview.steps[0]).toEqual({
      route: 'direct-byok',
      outcome: 'skipped',
      providerId: PRIVATE_PROVIDER_ID,
      reason: 'not-catalog-mode',
      supportedApiKinds: ['chat_completions'],
    });
  });

  test('treats a private provider model id as outside the catalog', async () => {
    const user = await insertTestUser();
    const organizationId = await organizationWithKeys(user, [
      { providerId: PRIVATE_PROVIDER_ID, privateProvider: privateProvider() },
    ]);

    const preview = await previewByokRouting({
      kiloCreditsFallback: false,
      fromDb: db,
      owner: { type: 'organization', id: organizationId },
      requestedModel: `${PRIVATE_PROVIDER_ID}/acme/coder`,
      apiKind: 'chat_completions',
    });

    expect(preview).toEqual({ kind: 'not-catalog-model' });
  });
});
