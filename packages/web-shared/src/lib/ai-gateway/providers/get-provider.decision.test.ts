import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import {
  getProvider,
  type GetProviderProviderResult,
  type GetProviderResult,
} from '@kilocode/web-shared/lib/ai-gateway/providers/get-provider';
import { isFreeModel } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import { getProviderInput } from '@kilocode/web-shared/tests/helpers/get-provider-input.helper';
import {
  expectProviderResult,
  onlyRoute,
} from '@kilocode/web-shared/tests/helpers/get-provider-result.helper';
import {
  KiloRoutingDecisionRecordSchema,
  type ProviderRoutingDecision,
} from '@kilocode/web-shared/lib/ai-gateway/providers/routing-decision';
import {
  findDirectByokCatalogModels,
  getDirectByokCatalogModelId,
  getDirectByokModel,
  type DirectByokCatalogModel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import { apiKeyUpstream } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';
import syntheticDefinition from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/synthetic';
import zaiCodingDefinition from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/zai-coding';
import neuralwattDefinition from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/neuralwatt';
import {
  getModelGatewayUserByokProviders,
  getModelInferenceUserByokProviders,
  getStoredByokKeys,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import type * as byokModule from '@kilocode/web-shared/lib/ai-gateway/byok';
import type * as directByokModule from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import type * as encryptionModule from '@kilocode/web-shared/lib/ai-gateway/byok/encryption';
import { decryptApiKey } from '@kilocode/web-shared/lib/ai-gateway/byok/encryption';
import { getByokKeyDefaultRank } from '@kilocode/web-shared/lib/ai-gateway/byok/route-order';
import {
  checkOpenAiChatGptByok,
  checkOpenAiChatGptUnsupportedApi,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing';
import type * as chatGptRoutingModule from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing';
import {
  canRouteToVercel,
  shouldRouteToVercel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/vercel';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type { GatewayChatApiKind } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import type { UserByokProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  byok_api_keys,
  claude_billing_connections,
  kilocode_users,
  type User,
} from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { isAnonymousContext } from '@kilocode/web-shared/lib/anonymous';
import {
  testByokEnvelope,
  useFakeByokKms,
} from '@kilocode/web-shared/tests/helpers/byok-kms.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  insertCustomLlmForTest,
  testCustomLlmCredentialsEnvelope,
} from '@kilocode/web-shared/tests/helpers/custom-llm.helper';
import type { CustomLlmDefinition } from '@kilocode/db/schema-types';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => {
  const actual = jest.requireActual<typeof directByokModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok'
  );
  return {
    ...actual,
    findDirectByokCatalogModels: jest.fn(),
    getDirectByokModel: jest.fn(actual.getDirectByokModel),
    getDirectByokCatalogModelId: jest.fn(),
  };
});
jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => {
  const actual = jest.requireActual<typeof byokModule>('@kilocode/web-shared/lib/ai-gateway/byok');
  return {
    ...actual,
    getModelInferenceUserByokProviders: jest.fn(),
    getModelGatewayUserByokProviders: jest.fn(),
    getStoredByokKeys: jest.fn(actual.getStoredByokKeys),
  };
});
jest.mock('@kilocode/web-shared/lib/ai-gateway/byok/encryption', () => {
  const actual = jest.requireActual<typeof encryptionModule>(
    '@kilocode/web-shared/lib/ai-gateway/byok/encryption'
  );
  return { ...actual, decryptApiKey: jest.fn(actual.decryptApiKey) };
});
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing', () => ({
  ...jest.requireActual<typeof chatGptRoutingModule>(
    '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing'
  ),
  checkOpenAiChatGptByok: jest.fn(),
  checkOpenAiChatGptUnsupportedApi: jest.fn(),
  getOpenAiChatGptCandidateModel: jest.fn(async (apiKind: GatewayChatApiKind) =>
    apiKind === 'responses' ? 'gpt-test' : null
  ),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/vercel', () => ({
  canRouteToVercel: jest.fn(),
  shouldRouteToVercel: jest.fn(),
}));

const MODEL = 'moonshotai/kimi-k2.6';

function catalogModel(
  id: 'synthetic' | 'zai-coding',
  supportedChatApis: GatewayChatApiKind[]
): DirectByokCatalogModel {
  return {
    provider: {
      id,
      models_dev_id: id,
      ...(id === 'zai-coding'
        ? { openrouter_inference_provider_id: 'z-ai' as const }
        : { provider_listing: syntheticDefinition.provider_listing }),
      ...apiKeyUpstream({
        apiUrl: `https://${id}.example/v1`,
        supportedChatApis,
        responseTransforms: null,
      }),
      models: async () => [],
    },
    model: { id: 'kimi-k2.6', name: 'Kimi K2.6', context_length: 1, max_completion_tokens: 1 },
  };
}

function request(apiKind: GatewayChatApiKind, ignore?: string[]): GatewayRequest {
  const provider = ignore ? { ignore } : undefined;
  switch (apiKind) {
    case 'chat_completions':
      return { kind: apiKind, body: { model: MODEL, messages: [], provider } };
    case 'responses':
      return { kind: apiKind, body: { model: MODEL, input: 'hello', provider } };
    case 'messages':
      return { kind: apiKind, body: { model: MODEL, messages: [], max_tokens: 16, provider } };
  }
}

type KeyFixture = {
  providerId: UserByokProviderId;
  catalogMode?: boolean;
  priority?: number;
  isEnabled?: boolean;
  undecryptable?: boolean;
};

const OTHER_BYOK_DATA_KEY = Buffer.alloc(32, 9).toString('base64');

async function insertKeys(user: User, keys: KeyFixture[], organizationId?: string): Promise<void> {
  if (keys.length === 0) return;
  await db.insert(byok_api_keys).values(
    keys.map(({ providerId, catalogMode = false, priority, isEnabled = true, undecryptable }) => ({
      ...(organizationId ? { organization_id: organizationId } : { kilo_user_id: user.id }),
      provider_id: providerId,
      encrypted_api_key_envelope: undecryptable
        ? testByokEnvelope(`${providerId}-secret`, OTHER_BYOK_DATA_KEY)
        : testByokEnvelope(`${providerId}-secret`),
      created_by: user.id,
      is_enabled: isEnabled,
      settings: { serve_catalog_models: catalogMode, priority },
    }))
  );
}

async function routeWithDecision(
  input: Omit<Parameters<typeof getProviderInput>[0], 'onDecision'>
): Promise<{ decision: ProviderRoutingDecision; result: GetProviderResult }> {
  const decisions: ProviderRoutingDecision[] = [];
  const result = await getProvider(
    getProviderInput({ ...input, onDecision: decision => decisions.push(decision) })
  );
  expect(decisions).toHaveLength(1);
  const [decision] = decisions;
  const serialized = JSON.stringify(decision);
  expect(
    KiloRoutingDecisionRecordSchema.parse({
      schema_version: 1,
      usage_id: crypto.randomUUID(),
      created_at: new Date().toISOString(),
      ...JSON.parse(serialized),
    })
  ).toMatchObject(decision);
  expect(serialized).not.toMatch(/secret|hello|upstream-key/);
  if (input.organizationId) expect(serialized).not.toContain(input.organizationId);
  if (!isAnonymousContext(input.user)) {
    expect(serialized).not.toContain(input.user.id);
    expect(serialized).not.toContain(input.user.google_user_email);
  }
  return { decision, result };
}

async function routeAndRecord(
  input: Omit<Parameters<typeof getProviderInput>[0], 'onDecision'>
): Promise<ProviderRoutingDecision> {
  return (await routeWithDecision(input)).decision;
}

function candidate(
  route: 'direct-byok' | 'vercel-byok' | 'gateway-byok',
  providerId: UserByokProviderId,
  routeOrder: number,
  outcome: 'selected' | 'skipped' | 'unreached',
  extra: { priority?: number; reason?: string } = {}
) {
  return {
    route,
    provider_id: providerId,
    priority: extra.priority ?? null,
    default_rank: getByokKeyDefaultRank(providerId),
    route_order: routeOrder,
    outcome,
    ...(extra.reason ? { reason: extra.reason } : {}),
  };
}

const NO_CUSTOM_LLM = { step: 'custom-llm', outcome: 'skipped', reason: 'no-match' } as const;
const NO_DIRECT_BYOK_MODEL = {
  step: 'direct-byok-model',
  outcome: 'skipped',
  reason: 'no-match',
} as const;
const CHATGPT_UNAVAILABLE = { step: 'chatgpt', outcome: 'skipped', reason: 'unavailable' } as const;

useFakeByokKms();

beforeEach(() => {
  jest.mocked(findDirectByokCatalogModels).mockResolvedValue([]);
  jest.mocked(getModelInferenceUserByokProviders).mockResolvedValue(['moonshotai', 'anthropic']);
  jest.mocked(getModelGatewayUserByokProviders).mockResolvedValue(['openrouter']);
  jest.mocked(checkOpenAiChatGptByok).mockReset().mockResolvedValue(null);
  jest.mocked(checkOpenAiChatGptUnsupportedApi).mockReset().mockResolvedValue(null);
  jest.mocked(canRouteToVercel).mockResolvedValue(true);
  jest.mocked(shouldRouteToVercel).mockResolvedValue(true);
  jest.mocked(decryptApiKey).mockClear();
  jest.spyOn(console, 'debug').mockImplementation(() => {});
});

afterEach(() => {
  for (const method of ['debug', 'warn', 'error'] as const) {
    const logger = console[method];
    if (jest.isMockFunction(logger)) logger.mockRestore();
  }
});

describe('getProvider routing decision', () => {
  test('never falls back from a connected personal Claude payer that cannot bill', async () => {
    const user = await insertTestUser({ google_user_email: 'requester-personal@example.com' });
    await db.insert(claude_billing_connections).values({
      kilo_user_id: user.id,
      organization_id: null,
      user_profile_id: `uprof_${user.id}`,
      status: 'connected',
      connection_id: `ocon_${user.id}`,
      created_by: user.id,
    });
    await insertKeys(user, [{ providerId: 'anthropic' }], undefined);
    jest.mocked(getStoredByokKeys).mockClear();
    const model = 'anthropic/claude-sonnet-4.6';
    const result = await getProvider(
      getProviderInput({
        user,
        organizationId: undefined,
        requestedModel: model,
        request: {
          kind: 'messages',
          body: { model, messages: [], max_tokens: 16 },
        },
      })
    );
    expect(result).toMatchObject({ kind: 'claude-billing-unavailable' });
    expect(getStoredByokKeys).not.toHaveBeenCalled();
    expect(decryptApiKey).not.toHaveBeenCalled();
    expect(checkOpenAiChatGptByok).not.toHaveBeenCalled();
  });

  test('never falls back from the organization Claude connection that cannot bill', async () => {
    const requester = await insertTestUser({
      google_user_email: 'requester-org@example.com',
    });
    const connector = await insertTestUser({ google_user_email: 'connector-org@kilocode.ai' });
    const org = await createTestOrganization('Claude connector gate', requester.id, 0);
    await db.insert(claude_billing_connections).values({
      kilo_user_id: null,
      organization_id: org.id,
      user_profile_id: `uprof_${crypto.randomUUID()}`,
      status: 'connected',
      connection_id: `ocon_${crypto.randomUUID()}`,
      connected_at: new Date().toISOString(),
      created_by: connector.id,
    });
    await insertKeys(requester, [{ providerId: 'anthropic' }], org.id);
    jest.mocked(getStoredByokKeys).mockClear();
    const model = 'anthropic/claude-sonnet-4.6';
    const result = await getProvider(
      getProviderInput({
        user: requester,
        organizationId: org.id,
        requestedModel: model,
        request: {
          kind: 'messages',
          body: { model, messages: [], max_tokens: 16 },
        },
      })
    );
    expect(result).toMatchObject({ kind: 'claude-billing-unavailable' });
    expect(getStoredByokKeys).not.toHaveBeenCalled();
    expect(decryptApiKey).not.toHaveBeenCalled();
    expect(checkOpenAiChatGptByok).not.toHaveBeenCalled();
  });

  test('reports a reconnect for a service run whose organization connection lost its connector', async () => {
    const requester = await insertTestUser({
      google_user_email: `service-runner-${crypto.randomUUID()}@example.com`,
    });
    const connector = await insertTestUser({
      google_user_email: `shared-connector-${crypto.randomUUID()}@kilocode.ai`,
    });
    const org = await createTestOrganization('Claude shared reconnect', requester.id, 0);
    await db.insert(claude_billing_connections).values({
      kilo_user_id: null,
      organization_id: org.id,
      user_profile_id: `uprof_${crypto.randomUUID()}`,
      status: 'connected',
      connection_id: `ocon_${crypto.randomUUID()}`,
      connected_at: new Date().toISOString(),
      created_by: connector.id,
    });
    await db
      .update(kilocode_users)
      .set({
        google_user_email: `deleted+${connector.id}@deleted.invalid`,
        blocked_reason: `soft-deleted at ${new Date().toISOString()}`,
      })
      .where(eq(kilocode_users.id, connector.id));
    const model = 'anthropic/claude-sonnet-4.6';

    const result = await getProvider(
      getProviderInput({
        user: requester,
        organizationId: org.id,
        botId: 'reviewer',
        requestedModel: model,
        request: { kind: 'messages', body: { model, messages: [], max_tokens: 16 } },
      })
    );

    expect(result).toMatchObject({ kind: 'claude-billing-reconnect' });
    expect(getStoredByokKeys).not.toHaveBeenCalled();
  });

  test('keeps normal routing for a Claude request without a connection', async () => {
    const user = await insertTestUser();
    const model = 'anthropic/claude-sonnet-4.6';
    const result = await getProvider(
      getProviderInput({
        user,
        organizationId: undefined,
        requestedModel: model,
        request: {
          kind: 'messages',
          body: { model, messages: [], max_tokens: 16 },
        },
      })
    );
    expect((await onlyRoute(result)).provider.type).not.toBe('claude-billing');
  });

  describe.each([
    { provider: zaiCodingDefinition, inferenceProviderId: 'z-ai' },
    { provider: neuralwattDefinition, inferenceProviderId: 'neuralwatt' },
  ])('$provider.id inference provider attribution', ({ provider, inferenceProviderId }) => {
    test.each([false, true])('uses the policy ID with catalog mode=%s', async catalogMode => {
      const user = await insertTestUser();
      await insertKeys(user, [{ providerId: provider.id, catalogMode }]);
      const model = {
        id: 'upstream-model',
        name: 'Model',
        context_length: 1,
        max_completion_tokens: 1,
      };
      const requestedModel = catalogMode ? MODEL : `${provider.id}/${model.id}`;
      if (catalogMode) {
        jest.mocked(findDirectByokCatalogModels).mockResolvedValue([{ provider, model }]);
      } else {
        jest.mocked(getDirectByokModel).mockResolvedValueOnce({ provider, model });
      }

      const result = await getProvider(
        getProviderInput({
          requestedModel,
          request: { kind: 'chat_completions', body: { model: requestedModel, messages: [] } },
          user,
          organizationId: undefined,
        })
      );

      expect(await onlyRoute(result)).toMatchObject({
        provider: { type: 'direct-byok', inferenceProviderId },
        userByok: [{ providerId: provider.id }],
      });
    });
  });

  describe('with the caller’s stored keys supplied', () => {
    async function setUpCatalogKey() {
      const user = await insertTestUser();
      await insertKeys(user, [{ providerId: 'zai-coding', catalogMode: true }]);
      jest
        .mocked(findDirectByokCatalogModels)
        .mockResolvedValue([catalogModel('zai-coding', ['chat_completions'])]);
      return user;
    }

    test('routes from them without reading the keys again', async () => {
      const user = await setUpCatalogKey();
      const stored = await jest
        .requireActual<typeof byokModule>('@kilocode/web-shared/lib/ai-gateway/byok')
        .getStoredByokKeys(db, { type: 'user', id: user.id });
      jest.mocked(getStoredByokKeys).mockClear();
      const loadStoredByokKeys = jest.fn(async () => stored);

      const result = await getProvider(
        getProviderInput({
          requestedModel: MODEL,
          request: request('chat_completions'),
          user,
          organizationId: undefined,
          loadStoredByokKeys,
        })
      );

      expect(await onlyRoute(result)).toMatchObject({
        provider: { type: 'direct-byok' },
        userByok: [{ providerId: 'zai-coding' }],
      });
      expect(loadStoredByokKeys).toHaveBeenCalledTimes(1);
      expect(getStoredByokKeys).not.toHaveBeenCalled();
    });

    test('routes by the supplied keys, not the stored rows', async () => {
      const user = await setUpCatalogKey();
      jest.mocked(getStoredByokKeys).mockClear();
      const loadStoredByokKeys = jest.fn(async () => ({
        keys: [],
        decrypt: async (providerId: UserByokProviderId) => {
          throw new Error(`No enabled BYOK key for ${providerId}`);
        },
      }));

      const result = await getProvider(
        getProviderInput({
          requestedModel: MODEL,
          request: request('chat_completions'),
          user,
          organizationId: undefined,
          loadStoredByokKeys,
        })
      );

      expect((await onlyRoute(result)).userByok).toBeNull();
      expect(getStoredByokKeys).not.toHaveBeenCalled();
    });

    test('reads the keys itself, once, when none are supplied', async () => {
      const user = await setUpCatalogKey();
      jest.mocked(getStoredByokKeys).mockClear();

      const result = await getProvider(
        getProviderInput({
          requestedModel: MODEL,
          request: request('chat_completions'),
          user,
          organizationId: undefined,
        })
      );

      expect(await onlyRoute(result)).toMatchObject({ userByok: [{ providerId: 'zai-coding' }] });
      expect(getStoredByokKeys).toHaveBeenCalledTimes(1);
    });
  });

  test('records a catalog key that serves ahead of a lower-ranked provider key', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [
      { providerId: 'zai-coding', catalogMode: true, priority: 0 },
      { providerId: 'moonshotai', priority: 1 },
    ]);
    jest
      .mocked(findDirectByokCatalogModels)
      .mockResolvedValue([catalogModel('zai-coding', ['chat_completions'])]);

    const decision = await routeAndRecord({
      requestedModel: MODEL,
      request: request('chat_completions'),
      user,
      organizationId: undefined,
    });

    expect(decision).toEqual({
      requested_model: MODEL,
      api_kind: 'chat_completions',
      owner_type: 'user',
      steps: [
        NO_CUSTOM_LLM,
        NO_DIRECT_BYOK_MODEL,
        { step: 'byok-key', outcome: 'selected', route: 'direct-byok', provider_id: 'zai-coding' },
      ],
      byok_candidates: [
        candidate('direct-byok', 'zai-coding', 0, 'selected', { priority: 0 }),
        candidate('vercel-byok', 'moonshotai', 1, 'unreached', { priority: 1 }),
      ],
      result: {
        kind: 'provider',
        route: 'direct-byok',
        provider_type: 'direct-byok',
        byok_provider_ids: ['zai-coding'],
        payer: 'owner-byok-key',
        is_free: false,
      },
    });
    expect(decryptApiKey).toHaveBeenCalledTimes(1);
  });

  test('records a provider key sent through Vercel', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [{ providerId: 'moonshotai' }]);

    const decision = await routeAndRecord({
      requestedModel: MODEL,
      request: request('chat_completions'),
      user,
      organizationId: undefined,
    });

    expect(decision.steps).toEqual([
      NO_CUSTOM_LLM,
      NO_DIRECT_BYOK_MODEL,
      { step: 'byok-key', outcome: 'selected', route: 'vercel-byok', provider_id: 'moonshotai' },
    ]);
    expect(decision.byok_candidates).toEqual([
      candidate('vercel-byok', 'moonshotai', 0, 'selected'),
    ]);
    expect(decision.result).toEqual({
      kind: 'provider',
      route: 'vercel-byok',
      provider_type: 'vercel',
      byok_provider_ids: ['moonshotai'],
      payer: 'owner-byok-key',
      is_free: false,
    });
  });

  test('records a gateway key and why a higher-ranked gateway key was skipped', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [
      { providerId: 'vercel-ai-gateway', priority: 0 },
      { providerId: 'openrouter', priority: 1 },
      { providerId: 'moonshotai', priority: 2 },
    ]);
    jest
      .mocked(getModelGatewayUserByokProviders)
      .mockResolvedValue(['vercel-ai-gateway', 'openrouter']);
    jest.mocked(canRouteToVercel).mockResolvedValue(false);

    const decision = await routeAndRecord({
      requestedModel: MODEL,
      request: request('chat_completions'),
      user,
      organizationId: undefined,
    });

    expect(decision.byok_candidates).toEqual([
      candidate('gateway-byok', 'vercel-ai-gateway', 0, 'skipped', {
        priority: 0,
        reason: 'provider-settings',
      }),
      candidate('gateway-byok', 'openrouter', 1, 'selected', { priority: 1 }),
      candidate('vercel-byok', 'moonshotai', 2, 'unreached', { priority: 2 }),
    ]);
    expect(decision.steps.at(-1)).toEqual({
      step: 'byok-key',
      outcome: 'selected',
      route: 'gateway-byok',
      provider_id: 'openrouter',
    });
    expect(decision.result).toMatchObject({
      route: 'gateway-byok',
      provider_type: 'openrouter',
      byok_provider_ids: ['openrouter'],
      payer: 'owner-byok-key',
    });
    expect(decryptApiKey).toHaveBeenCalledTimes(1);
  });

  test('records the key the request ignores when no other key serves', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [{ providerId: 'anthropic' }]);
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    const decision = await routeAndRecord({
      requestedModel: MODEL,
      request: request('chat_completions', ['anthropic']),
      user,
      organizationId: undefined,
    });

    expect(decision.byok_candidates).toEqual([
      candidate('vercel-byok', 'anthropic', 0, 'selected', { reason: 'ignored-by-request' }),
    ]);
    expect(decision.result).toMatchObject({
      route: 'vercel-byok',
      byok_provider_ids: ['anthropic'],
    });
  });

  test('records an ignored key passed over for the next key that serves', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [
      { providerId: 'anthropic', priority: 0 },
      { providerId: 'moonshotai', priority: 1 },
    ]);

    const decision = await routeAndRecord({
      requestedModel: MODEL,
      request: request('chat_completions', ['anthropic']),
      user,
      organizationId: undefined,
    });

    expect(decision.byok_candidates).toEqual([
      candidate('vercel-byok', 'anthropic', 0, 'skipped', {
        priority: 0,
        reason: 'ignored-by-request',
      }),
      candidate('vercel-byok', 'moonshotai', 1, 'selected', { priority: 1 }),
    ]);
  });

  test('records a ChatGPT connection that takes the request ahead of the keys', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [{ providerId: 'moonshotai' }]);
    jest.mocked(checkOpenAiChatGptByok).mockResolvedValue({
      kind: 'provider',
      provider: { ...OPENROUTER, type: 'openai-chatgpt' },
      userByok: null,
      bypassAccessCheck: false,
      skipBalanceCheck: true,
    });

    const decision = await routeAndRecord({
      requestedModel: MODEL,
      request: request('responses'),
      user,
      organizationId: undefined,
    });

    expect(decision).toEqual({
      requested_model: MODEL,
      api_kind: 'responses',
      owner_type: 'user',
      steps: [NO_CUSTOM_LLM, NO_DIRECT_BYOK_MODEL, { step: 'chatgpt', outcome: 'selected' }],
      byok_candidates: [candidate('vercel-byok', 'moonshotai', 0, 'unreached')],
      result: {
        kind: 'provider',
        route: 'chatgpt',
        provider_type: 'openai-chatgpt',
        byok_provider_ids: [],
        payer: 'chatgpt-subscription',
        is_free: false,
      },
    });
  });

  test('records a ChatGPT connection that must be reconnected', async () => {
    const user = await insertTestUser();
    jest
      .mocked(checkOpenAiChatGptByok)
      .mockResolvedValue({ kind: 'reconnect', message: 'Reconnect ChatGPT' });

    const decision = await routeAndRecord({
      requestedModel: MODEL,
      request: request('responses'),
      user,
      organizationId: undefined,
    });

    expect(decision.steps.at(-1)).toEqual({
      step: 'chatgpt',
      outcome: 'rejected',
      reason: 'reconnect',
    });
    expect(decision.result).toEqual({ kind: 'chatgpt-reconnect' });
  });

  test('records the Kilo-paid fallback with its spend bound and provider exclusions', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(
      `Decision ${crypto.randomUUID()}`,
      user.id,
      0
    );
    jest.mocked(shouldRouteToVercel).mockResolvedValue(false);

    const decision = await routeAndRecord({
      requestedModel: MODEL,
      request: request('chat_completions'),
      user,
      organizationId: organization.id,
      boundedSpending: true,
      kiloIgnoredProviders: ['deepinfra'],
    });

    expect(decision).toEqual({
      requested_model: MODEL,
      api_kind: 'chat_completions',
      owner_type: 'organization',
      steps: [
        NO_CUSTOM_LLM,
        NO_DIRECT_BYOK_MODEL,
        { step: 'byok-key', outcome: 'skipped', reason: 'no-candidates' },
        {
          step: 'kilo',
          outcome: 'selected',
          gateway: 'openrouter',
          bounded_spending: true,
          kilo_ignored_providers: ['deepinfra'],
        },
      ],
      byok_candidates: [],
      result: {
        kind: 'provider',
        route: 'kilo',
        provider_type: 'openrouter',
        byok_provider_ids: [],
        payer: 'kilo',
        is_free: false,
      },
    });
    expect(shouldRouteToVercel).toHaveBeenCalledWith(
      expect.objectContaining({ requestedModel: MODEL, boundedSpending: true }),
      expect.any(Function)
    );
  });

  test('tells the Vercel routing decision that OpenRouter is disabled', async () => {
    const user = await insertTestUser();
    jest.mocked(shouldRouteToVercel).mockResolvedValue(true);

    const decision = await routeAndRecord({
      requestedModel: MODEL,
      request: request('chat_completions'),
      user,
      organizationId: undefined,
      openRouterDisabled: true,
    });

    expect(decision.steps).toContainEqual(
      expect.objectContaining({ step: 'kilo', outcome: 'selected', gateway: 'vercel' })
    );
    expect(shouldRouteToVercel).toHaveBeenCalledWith(
      expect.objectContaining({ requestedModel: MODEL, openRouterDisabled: true }),
      expect.any(Function)
    );
  });

  test('records provider keys the organization policy excludes', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(
      `Decision ${crypto.randomUUID()}`,
      user.id,
      0
    );
    await insertKeys(user, [{ providerId: 'moonshotai' }], organization.id);
    jest.mocked(getModelInferenceUserByokProviders).mockResolvedValue(['moonshotai']);
    jest.mocked(getModelGatewayUserByokProviders).mockResolvedValue([]);

    const decision = await routeAndRecord({
      requestedModel: MODEL,
      request: request('chat_completions'),
      user,
      organizationId: organization.id,
      getAllowedProviders: async () => new Set(['anthropic']),
    });

    expect(decision.steps).toContainEqual({
      step: 'organization-policy',
      excluded_provider_ids: ['moonshotai'],
    });
    expect(decision.byok_candidates).toEqual([]);
    expect(decision.result).toMatchObject({ route: 'kilo', payer: 'kilo' });
  });

  test('records a catalog key that serves the model only over another API kind', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [{ providerId: 'synthetic', catalogMode: true }]);
    jest
      .mocked(findDirectByokCatalogModels)
      .mockResolvedValue([catalogModel('synthetic', ['chat_completions'])]);

    const decision = await routeAndRecord({
      requestedModel: MODEL,
      request: request('responses'),
      user,
      organizationId: undefined,
    });

    expect(decision.byok_candidates).toEqual([
      candidate('direct-byok', 'synthetic', 0, 'selected', { reason: 'unsupported-api-kind' }),
    ]);
    expect(decision.steps.slice(-2)).toEqual([
      { step: 'byok-key', outcome: 'skipped', reason: 'none-served' },
      {
        step: 'unsupported-api-kind',
        outcome: 'selected',
        provider_id: 'synthetic',
        supported_api_kinds: ['chat_completions'],
      },
    ]);
    expect(decision.result).toMatchObject({
      route: 'unsupported-api-kind',
      payer: 'owner-byok-key',
    });
  });

  test('records a provider model id whose key serves only catalog ids', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [{ providerId: 'zai-coding', catalogMode: true }]);
    const { provider, model } = catalogModel('zai-coding', ['chat_completions']);
    jest.mocked(getDirectByokModel).mockResolvedValueOnce({ provider, model });
    jest.mocked(getDirectByokCatalogModelId).mockResolvedValueOnce('z-ai/glm-5');

    const decision = await routeAndRecord({
      requestedModel: 'zai-coding/kimi-k2.6',
      request: request('chat_completions'),
      user,
      organizationId: undefined,
    });

    expect(decision.steps).toEqual([
      NO_CUSTOM_LLM,
      {
        step: 'direct-byok-model',
        outcome: 'rejected',
        provider_id: 'zai-coding',
        reason: 'catalog-only',
        catalog_model_id: 'z-ai/glm-5',
      },
    ]);
    expect(decision.result).toEqual({ kind: 'direct-byok-catalog-only' });
  });

  test('records a provider model id served by its own key', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [{ providerId: 'zai-coding' }]);
    const { provider, model } = catalogModel('zai-coding', ['chat_completions']);
    jest.mocked(getDirectByokModel).mockResolvedValueOnce({ provider, model });

    const decision = await routeAndRecord({
      requestedModel: 'zai-coding/kimi-k2.6',
      request: request('chat_completions'),
      user,
      organizationId: undefined,
    });

    expect(decision.steps).toEqual([
      NO_CUSTOM_LLM,
      { step: 'direct-byok-model', outcome: 'selected', provider_id: 'zai-coding' },
    ]);
    expect(decision.result).toEqual({
      kind: 'provider',
      route: 'direct-byok-model',
      provider_type: 'direct-byok',
      byok_provider_ids: ['zai-coding'],
      payer: 'owner-byok-key',
      is_free: false,
    });
  });

  test('never reports a provider model id its own key pays for as free', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [{ providerId: 'zai-coding' }]);
    const { provider, model } = catalogModel('zai-coding', ['chat_completions']);
    jest.mocked(getDirectByokModel).mockResolvedValueOnce({
      provider,
      model: { ...model, id: 'kimi-k2.6-free' },
    });
    const requestedModel = 'zai-coding/kimi-k2.6-free';
    expect(isFreeModel(requestedModel)).toBe(true);
    const decisions: ProviderRoutingDecision[] = [];

    const result = await getProvider(
      getProviderInput({
        requestedModel,
        request: request('chat_completions'),
        user,
        organizationId: undefined,
        onDecision: decision => decisions.push(decision),
      })
    );

    expect(await onlyRoute(result)).toMatchObject({ isFree: false });
    expect(decisions).toHaveLength(1);
    expect(decisions[0].result).toMatchObject({ route: 'direct-byok-model', is_free: false });
  });

  test('records a provider model id without a key before the later steps', async () => {
    const user = await insertTestUser();
    const { provider, model } = catalogModel('zai-coding', ['chat_completions']);
    jest.mocked(getDirectByokModel).mockResolvedValueOnce({ provider, model });
    jest.mocked(shouldRouteToVercel).mockResolvedValue(false);

    const decision = await routeAndRecord({
      requestedModel: 'zai-coding/kimi-k2.6',
      request: request('chat_completions'),
      user,
      organizationId: undefined,
    });

    expect(decision.steps.slice(0, 3)).toEqual([
      NO_CUSTOM_LLM,
      {
        step: 'direct-byok-model',
        outcome: 'skipped',
        provider_id: 'zai-coding',
        reason: 'no-key',
      },
      { step: 'byok-key', outcome: 'skipped', reason: 'no-candidates' },
    ]);
    expect(decision.result).toMatchObject({ route: 'kilo', payer: 'kilo' });
  });

  test('records a ChatGPT connection ahead of both gateway and catalog keys', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [
      { providerId: 'openrouter', priority: 0 },
      { providerId: 'zai-coding', catalogMode: true, priority: 1 },
    ]);
    jest
      .mocked(findDirectByokCatalogModels)
      .mockResolvedValue([catalogModel('zai-coding', ['chat_completions', 'responses'])]);
    jest.mocked(checkOpenAiChatGptByok).mockResolvedValue({
      kind: 'provider',
      provider: { ...OPENROUTER, type: 'openai-chatgpt' },
      userByok: null,
      bypassAccessCheck: false,
      skipBalanceCheck: true,
    });

    const decision = await routeAndRecord({
      requestedModel: MODEL,
      request: request('responses'),
      user,
      organizationId: undefined,
    });

    expect(decision.steps.slice(2)).toEqual([{ step: 'chatgpt', outcome: 'selected' }]);
    expect(decision.byok_candidates).toEqual([
      candidate('gateway-byok', 'openrouter', 0, 'unreached', { priority: 0 }),
      candidate('direct-byok', 'zai-coding', 1, 'unreached', { priority: 1 }),
    ]);
    expect(decision.result).toMatchObject({ route: 'chatgpt', payer: 'chatgpt-subscription' });
  });

  test('records catalog keys the organization policy excludes', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(
      `Decision ${crypto.randomUUID()}`,
      user.id,
      0
    );
    await insertKeys(user, [{ providerId: 'zai-coding', catalogMode: true }], organization.id);
    jest
      .mocked(findDirectByokCatalogModels)
      .mockResolvedValue([catalogModel('zai-coding', ['chat_completions'])]);
    jest.mocked(getModelGatewayUserByokProviders).mockResolvedValue([]);

    const decision = await routeAndRecord({
      requestedModel: MODEL,
      request: request('chat_completions'),
      user,
      organizationId: organization.id,
      isDirectByokProviderAllowed: async () => false,
    });

    expect(decision.steps).toContainEqual({
      step: 'organization-policy',
      excluded_provider_ids: ['zai-coding'],
    });
    expect(decision.byok_candidates).toEqual([]);
  });

  test('returns the route even when the decision callback throws', async () => {
    const user = await insertTestUser();
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});

    const result = await getProvider(
      getProviderInput({
        requestedModel: MODEL,
        request: request('chat_completions'),
        user,
        organizationId: undefined,
        onDecision: () => {
          throw new TypeError('archive failed');
        },
      })
    );

    expect(await onlyRoute(result)).toMatchObject({ userByok: null });
    expect(error).toHaveBeenCalledWith('[getProvider] failed to report the routing decision', {
      errorType: 'TypeError',
    });
  });
});

describe('getProvider route order with a ChatGPT connection', () => {
  const chatGptProvider = {
    kind: 'provider',
    provider: { ...OPENROUTER, type: 'openai-chatgpt' },
    userByok: null,
    bypassAccessCheck: false,
    skipBalanceCheck: true,
  } as const;

  function deleteKeysAfterTheyAreRead(user: User) {
    const actual = jest.requireActual<typeof byokModule>(
      '@kilocode/web-shared/lib/ai-gateway/byok'
    );
    jest.mocked(getStoredByokKeys).mockImplementationOnce(async (fromDb, owner) => {
      const stored = await actual.getStoredByokKeys(fromDb, owner);
      await db.delete(byok_api_keys).where(eq(byok_api_keys.kilo_user_id, user.id));
      return stored;
    });
  }

  describe.each([false, true])('organization=%s', organization => {
    test.each(['connected', 'unavailable', 'reconnect'] as const)(
      'checks a %s ChatGPT connection before the highest-priority catalog key',
      async status => {
        const user = await insertTestUser();
        const org = organization
          ? await createTestOrganization('ChatGPT routing', user.id, 0)
          : null;
        await insertKeys(
          user,
          [
            { providerId: 'zai-coding', catalogMode: true, priority: 0 },
            { providerId: 'moonshotai', priority: 1 },
            { providerId: 'openrouter', priority: 2 },
          ],
          org?.id
        );
        jest
          .mocked(findDirectByokCatalogModels)
          .mockResolvedValue([catalogModel('zai-coding', ['responses'])]);
        jest
          .mocked(checkOpenAiChatGptByok)
          .mockResolvedValue(
            status === 'connected'
              ? chatGptProvider
              : status === 'reconnect'
                ? { kind: 'reconnect', message: 'Reconnect ChatGPT' }
                : null
          );

        const decision = await routeAndRecord({
          requestedModel: MODEL,
          request: request('responses'),
          user,
          organizationId: org?.id,
        });

        expect(checkOpenAiChatGptByok).toHaveBeenCalledTimes(1);
        expect(checkOpenAiChatGptByok).toHaveBeenCalledWith(
          expect.objectContaining({ userId: user.id, organizationId: org?.id })
        );
        expect(decision.byok_candidates).toEqual([
          candidate(
            'direct-byok',
            'zai-coding',
            0,
            status === 'unavailable' ? 'selected' : 'unreached',
            {
              priority: 0,
            }
          ),
          candidate('vercel-byok', 'moonshotai', 1, 'unreached', { priority: 1 }),
          candidate('gateway-byok', 'openrouter', 2, 'unreached', { priority: 2 }),
        ]);
        if (status === 'unavailable') {
          expect(decision.steps.slice(2)).toEqual([
            CHATGPT_UNAVAILABLE,
            {
              step: 'byok-key',
              outcome: 'selected',
              route: 'direct-byok',
              provider_id: 'zai-coding',
            },
          ]);
          expect(decision.result).toMatchObject({ route: 'direct-byok', payer: 'owner-byok-key' });
          expect(decryptApiKey).toHaveBeenCalledTimes(1);
        } else {
          expect(decision.result).toMatchObject(
            status === 'connected'
              ? { route: 'chatgpt', payer: 'chatgpt-subscription' }
              : { kind: 'chatgpt-reconnect' }
          );
          expect(decryptApiKey).not.toHaveBeenCalled();
        }
      }
    );
  });

  test('serves a ranked catalog key whose row is deleted before decryption, never Kilo', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [{ providerId: 'zai-coding', catalogMode: true }]);
    jest
      .mocked(findDirectByokCatalogModels)
      .mockResolvedValue([catalogModel('zai-coding', ['chat_completions', 'responses'])]);
    deleteKeysAfterTheyAreRead(user);

    const decision = await routeAndRecord({
      requestedModel: MODEL,
      request: request('responses'),
      user,
      organizationId: undefined,
    });

    expect(decision.result).toMatchObject({ route: 'direct-byok', payer: 'owner-byok-key' });
    expect(decision.steps.slice(2)).toEqual([
      CHATGPT_UNAVAILABLE,
      { step: 'byok-key', outcome: 'selected', route: 'direct-byok', provider_id: 'zai-coding' },
    ]);
    expect(decision.byok_candidates).toEqual([
      candidate('direct-byok', 'zai-coding', 0, 'selected'),
    ]);
    expect(checkOpenAiChatGptByok).toHaveBeenCalledTimes(1);
  });

  test.each([
    { chatGpt: 'connected', route: 'chatgpt' },
    { chatGpt: 'unavailable', route: 'direct-byok' },
  ] as const)(
    'checks a $chatGpt ChatGPT connection ahead of a catalog key when an ignored provider key ranks first',
    async ({ chatGpt, route }) => {
      const user = await insertTestUser();
      await insertKeys(user, [
        { providerId: 'anthropic', priority: 0 },
        { providerId: 'zai-coding', catalogMode: true, priority: 1 },
      ]);
      jest
        .mocked(findDirectByokCatalogModels)
        .mockResolvedValue([catalogModel('zai-coding', ['chat_completions', 'responses'])]);
      jest
        .mocked(checkOpenAiChatGptByok)
        .mockResolvedValue(chatGpt === 'connected' ? chatGptProvider : null);

      const decision = await routeAndRecord({
        requestedModel: MODEL,
        request: request('responses', ['anthropic']),
        user,
        organizationId: undefined,
      });

      expect(checkOpenAiChatGptByok).toHaveBeenCalledTimes(1);
      expect(decision.result).toMatchObject({ route });
      expect(decision.byok_candidates).toEqual(
        chatGpt === 'connected'
          ? [
              candidate('vercel-byok', 'anthropic', 0, 'unreached', { priority: 0 }),
              candidate('direct-byok', 'zai-coding', 1, 'unreached', { priority: 1 }),
            ]
          : [
              candidate('vercel-byok', 'anthropic', 0, 'skipped', {
                priority: 0,
                reason: 'ignored-by-request',
              }),
              candidate('direct-byok', 'zai-coding', 1, 'selected', { priority: 1 }),
            ]
      );
    }
  );

  test('keeps ChatGPT first when a gateway key ranked above a serving catalog key cannot serve', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [
      { providerId: 'openrouter', priority: 0 },
      { providerId: 'zai-coding', catalogMode: true, priority: 1 },
    ]);
    jest
      .mocked(findDirectByokCatalogModels)
      .mockResolvedValue([catalogModel('zai-coding', ['chat_completions', 'responses'])]);
    jest.mocked(getModelGatewayUserByokProviders).mockResolvedValue([]);
    jest.mocked(checkOpenAiChatGptByok).mockResolvedValue(chatGptProvider);

    const decision = await routeAndRecord({
      requestedModel: MODEL,
      request: request('responses'),
      user,
      organizationId: undefined,
    });

    expect(checkOpenAiChatGptByok).toHaveBeenCalledTimes(1);
    expect(decision.result).toMatchObject({ route: 'chatgpt', payer: 'chatgpt-subscription' });
    expect(decision.byok_candidates).toEqual([
      candidate('gateway-byok', 'openrouter', 0, 'unreached', { priority: 0 }),
      candidate('direct-byok', 'zai-coding', 1, 'unreached', { priority: 1 }),
    ]);
  });

  test('checks the ChatGPT connection once, even when the keys ranked below it are deleted', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [
      { providerId: 'anthropic', priority: 0 },
      { providerId: 'moonshotai', priority: 1 },
      { providerId: 'zai-coding', catalogMode: true, priority: 2 },
    ]);
    jest
      .mocked(findDirectByokCatalogModels)
      .mockResolvedValue([catalogModel('zai-coding', ['chat_completions', 'responses'])]);
    deleteKeysAfterTheyAreRead(user);

    const decision = await routeAndRecord({
      requestedModel: MODEL,
      request: request('responses'),
      user,
      organizationId: undefined,
    });

    expect(checkOpenAiChatGptByok).toHaveBeenCalledTimes(1);
    expect(decision.steps.slice(2)).toEqual([
      CHATGPT_UNAVAILABLE,
      { step: 'byok-key', outcome: 'selected', route: 'vercel-byok', provider_id: 'anthropic' },
    ]);
  });

  test('records a disabled key and a key outside catalog mode as skipped', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [
      { providerId: 'synthetic', priority: 0 },
      { providerId: 'zai-coding', catalogMode: true, priority: 1, isEnabled: false },
      { providerId: 'moonshotai', priority: 2 },
    ]);
    jest
      .mocked(findDirectByokCatalogModels)
      .mockResolvedValue([
        catalogModel('synthetic', ['chat_completions']),
        catalogModel('zai-coding', ['chat_completions']),
      ]);

    const decision = await routeAndRecord({
      requestedModel: MODEL,
      request: request('chat_completions'),
      user,
      organizationId: undefined,
    });

    expect(decision.byok_candidates).toEqual([
      candidate('direct-byok', 'synthetic', 0, 'skipped', {
        priority: 0,
        reason: 'not-catalog-mode',
      }),
      candidate('direct-byok', 'zai-coding', 1, 'skipped', { priority: 1, reason: 'disabled' }),
      candidate('vercel-byok', 'moonshotai', 2, 'selected', { priority: 2 }),
    ]);
  });
});

describe('getProvider with a delegated billing link over an unsupported API', () => {
  const OPENAI_MODEL = 'openai/gpt-test';
  const chatGptRefusal = {
    kind: 'unsupported-api-kind',
    supportedApiKinds: ['responses'],
    message: 'Use the Responses API with this ChatGPT subscription.',
  } as const;

  function openAiChatRequest(): GatewayRequest {
    return { kind: 'chat_completions', body: { model: OPENAI_MODEL, messages: [] } };
  }

  test.each([false, true])(
    'refuses instead of reaching Kilo-paid inference (organization=%s)',
    async organization => {
      const user = await insertTestUser();
      const org = organization ? await createTestOrganization('ChatGPT API', user.id, 0) : null;
      jest.mocked(checkOpenAiChatGptUnsupportedApi).mockResolvedValue(chatGptRefusal);
      jest.mocked(shouldRouteToVercel).mockClear();
      const decisions: ProviderRoutingDecision[] = [];

      const result = await getProvider(
        getProviderInput({
          requestedModel: OPENAI_MODEL,
          request: openAiChatRequest(),
          user,
          organizationId: org?.id,
          botId: organization ? 'reviewer' : undefined,
          onDecision: decision => decisions.push(decision),
        })
      );

      expect(result).toEqual({
        kind: 'delegated-billing-unsupported-api-kind',
        message: chatGptRefusal.message,
      });
      expect(checkOpenAiChatGptUnsupportedApi).toHaveBeenCalledWith(
        expect.objectContaining({
          requestedModel: OPENAI_MODEL,
          userId: user.id,
          organizationId: org?.id,
          botId: organization ? 'reviewer' : undefined,
        })
      );
      expect(checkOpenAiChatGptByok).not.toHaveBeenCalled();
      expect(shouldRouteToVercel).not.toHaveBeenCalled();
      expect(decisions).toHaveLength(1);
      expect(decisions[0].steps.at(-1)).toEqual({
        step: 'chatgpt',
        outcome: 'rejected',
        reason: 'unsupported-api-kind',
        supported_api_kinds: ['responses'],
      });
      expect(decisions[0].result).toEqual({ kind: 'delegated-billing-unsupported-api-kind' });
      expect(
        KiloRoutingDecisionRecordSchema.safeParse({
          schema_version: 1,
          usage_id: crypto.randomUUID(),
          created_at: new Date().toISOString(),
          ...decisions[0],
        }).success
      ).toBe(true);
    }
  );

  test.each([
    ['would serve over Responses', chatGptRefusal],
    [
      'cannot be read',
      {
        kind: 'credential-unavailable',
        failure: { error: new Error('BYOK KMS /decrypt failed'), retryable: true },
      },
    ],
  ] as const)(
    'serves an auto-routed request on Kilo’s route when the connection %s',
    async (_name, refusal) => {
      const user = await insertTestUser();
      jest.mocked(checkOpenAiChatGptUnsupportedApi).mockResolvedValue(refusal);
      jest.mocked(shouldRouteToVercel).mockClear();
      const decisions: ProviderRoutingDecision[] = [];

      const result = await getProvider(
        getProviderInput({
          requestedModel: OPENAI_MODEL,
          request: openAiChatRequest(),
          user,
          organizationId: undefined,
          autoRouted: true,
          onDecision: decision => decisions.push(decision),
        })
      );

      expect((await onlyRoute(result)).userByok).toBeNull();
      expect(shouldRouteToVercel).toHaveBeenCalled();
      expect(decisions[0].steps).toContainEqual({
        step: 'chatgpt',
        outcome: 'skipped',
        reason: 'auto-routed',
      });
      expect(decisions[0].result).toMatchObject({ route: 'kilo', payer: 'kilo' });
    }
  );

  test('still serves an auto-routed Responses request through the ChatGPT connection', async () => {
    const user = await insertTestUser();
    jest.mocked(checkOpenAiChatGptByok).mockResolvedValue({
      kind: 'provider',
      provider: { ...OPENROUTER, type: 'openai-chatgpt' },
      userByok: null,
      bypassAccessCheck: false,
      skipBalanceCheck: true,
    });

    const result = await getProvider(
      getProviderInput({
        requestedModel: OPENAI_MODEL,
        request: { kind: 'responses', body: { model: OPENAI_MODEL, input: 'hi' } },
        user,
        organizationId: undefined,
        autoRouted: true,
      })
    );

    expect((await onlyRoute(result)).provider.type).toBe('openai-chatgpt');
  });

  test('keeps the Kilo route when no ChatGPT connection would serve the request', async () => {
    const user = await insertTestUser();
    jest.mocked(shouldRouteToVercel).mockClear();

    const result = await getProvider(
      getProviderInput({
        requestedModel: OPENAI_MODEL,
        request: openAiChatRequest(),
        user,
        organizationId: undefined,
      })
    );

    expect(checkOpenAiChatGptUnsupportedApi).toHaveBeenCalledTimes(1);
    expect((await onlyRoute(result)).userByok).toBeNull();
    expect(shouldRouteToVercel).toHaveBeenCalled();
  });

  test('serves the request with a key the owner pays for, never consulting the refusal', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [{ providerId: 'moonshotai' }]);
    jest.mocked(checkOpenAiChatGptUnsupportedApi).mockResolvedValue(chatGptRefusal);

    const result = await getProvider(
      getProviderInput({
        requestedModel: OPENAI_MODEL,
        request: openAiChatRequest(),
        user,
        organizationId: undefined,
      })
    );

    expect(await onlyRoute(result)).toMatchObject({ userByok: [{ providerId: 'moonshotai' }] });
    expect(checkOpenAiChatGptUnsupportedApi).not.toHaveBeenCalled();
  });

  test('keeps the BYOK key error when a catalog-mode key serves the model over another API', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [{ providerId: 'zai-coding', catalogMode: true }]);
    jest
      .mocked(findDirectByokCatalogModels)
      .mockResolvedValue([catalogModel('zai-coding', ['responses'])]);
    jest.mocked(checkOpenAiChatGptUnsupportedApi).mockResolvedValue(chatGptRefusal);

    const result = await getProvider(
      getProviderInput({
        requestedModel: OPENAI_MODEL,
        request: openAiChatRequest(),
        user,
        organizationId: undefined,
      })
    );

    expect(result).toMatchObject({
      kind: 'direct-byok-unsupported-api-kind',
      providerId: 'zai-coding',
    });
    expect(checkOpenAiChatGptUnsupportedApi).not.toHaveBeenCalled();
  });

  test('keeps a managed-only measurement on Kilo’s route', async () => {
    const user = await insertTestUser();
    jest.mocked(checkOpenAiChatGptUnsupportedApi).mockResolvedValue(chatGptRefusal);

    const result = await getProvider(
      getProviderInput({
        requestedModel: OPENAI_MODEL,
        request: openAiChatRequest(),
        user,
        organizationId: undefined,
        managedRoutesOnly: true,
      })
    );

    expect((await onlyRoute(result)).userByok).toBeNull();
    expect(checkOpenAiChatGptUnsupportedApi).not.toHaveBeenCalled();
  });

  test('still serves a Responses request through the ChatGPT connection', async () => {
    const user = await insertTestUser();
    jest.mocked(checkOpenAiChatGptByok).mockResolvedValue({
      kind: 'provider',
      provider: { ...OPENROUTER, type: 'openai-chatgpt' },
      userByok: null,
      bypassAccessCheck: false,
      skipBalanceCheck: true,
    });

    const result = await getProvider(
      getProviderInput({
        requestedModel: OPENAI_MODEL,
        request: { kind: 'responses', body: { model: OPENAI_MODEL, input: 'hi' } },
        user,
        organizationId: undefined,
      })
    );

    expect((await onlyRoute(result)).provider.type).toBe('openai-chatgpt');
    expect(checkOpenAiChatGptUnsupportedApi).not.toHaveBeenCalled();
  });

  test.each([false, true])(
    'refuses a Chat Completions request for a connected Claude link before keys or Kilo (organization=%s)',
    async organization => {
      const user = await insertTestUser({
        google_user_email: `claude-chat-${crypto.randomUUID()}@example.com`,
      });
      const org = organization ? await createTestOrganization('Claude API', user.id, 0) : null;
      await db.insert(claude_billing_connections).values({
        kilo_user_id: org ? null : user.id,
        organization_id: org?.id ?? null,
        user_profile_id: `uprof_${crypto.randomUUID()}`,
        status: 'connected',
        connection_id: `ocon_${crypto.randomUUID()}`,
        connected_at: new Date().toISOString(),
        created_by: user.id,
      });
      await insertKeys(user, [{ providerId: 'anthropic' }], org?.id);
      jest.mocked(getStoredByokKeys).mockClear();
      jest.mocked(shouldRouteToVercel).mockClear();
      const model = 'anthropic/claude-sonnet-4.6';
      const decisions: ProviderRoutingDecision[] = [];

      const result = await getProvider(
        getProviderInput({
          requestedModel: model,
          request: { kind: 'chat_completions', body: { model, messages: [] } },
          user,
          organizationId: org?.id,
          onDecision: decision => decisions.push(decision),
        })
      );

      expect(result).toMatchObject({
        kind: 'delegated-billing-unsupported-api-kind',
        message: expect.stringContaining('Anthropic Messages API (/messages)'),
      });
      expect(decisions[0].steps.at(-1)).toEqual({
        step: 'claude-billing',
        outcome: 'rejected',
        reason: 'unsupported-api-kind',
        supported_api_kinds: ['messages'],
      });
      expect(getStoredByokKeys).not.toHaveBeenCalled();
      expect(decryptApiKey).not.toHaveBeenCalled();
      expect(shouldRouteToVercel).not.toHaveBeenCalled();
    }
  );

  test('keeps a Chat Completions Claude request on its route for an organization without a link', async () => {
    const user = await insertTestUser();
    const org = await createTestOrganization('Claude no link', user.id, 0);
    // The member's personal link never takes the organization's requests.
    await db.insert(claude_billing_connections).values({
      kilo_user_id: user.id,
      organization_id: null,
      user_profile_id: `uprof_${crypto.randomUUID()}`,
      status: 'connected',
      connection_id: `ocon_${crypto.randomUUID()}`,
      connected_at: new Date().toISOString(),
      created_by: user.id,
    });
    const model = 'anthropic/claude-sonnet-4.6';

    const result = await getProvider(
      getProviderInput({
        requestedModel: model,
        request: { kind: 'chat_completions', body: { model, messages: [] } },
        user,
        organizationId: org.id,
      })
    );

    expect((await onlyRoute(result)).provider.type).not.toBe('claude-billing');
  });
});

describe('getProvider BYOK failover candidates', () => {
  async function routeProvider(
    input: Omit<Parameters<typeof getProviderInput>[0], 'onDecision'>
  ): Promise<GetProviderProviderResult> {
    const result = await getProvider(getProviderInput(input));
    expectProviderResult(result);
    return result;
  }

  async function byokProviderIds(result: GetProviderProviderResult) {
    return (await result.routes[0]()).userByok?.map(byok => byok.providerId);
  }

  async function failoverProviderIds(result: GetProviderProviderResult) {
    const providerIds = [];
    for (const resolveRoute of result.routes.slice(1)) {
      providerIds.push((await resolveRoute())?.userByok?.[0]?.providerId);
    }
    return providerIds;
  }

  test('lists the later serving keys in route order, skipping disabled and passed-over keys', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [
      { providerId: 'zai-coding', catalogMode: true, priority: 0 },
      { providerId: 'vercel-ai-gateway', priority: 1 },
      { providerId: 'moonshotai', priority: 2, isEnabled: false },
      { providerId: 'anthropic', priority: 3 },
      { providerId: 'openrouter', priority: 4 },
    ]);
    jest
      .mocked(findDirectByokCatalogModels)
      .mockResolvedValue([catalogModel('zai-coding', ['chat_completions'])]);
    jest
      .mocked(getModelGatewayUserByokProviders)
      .mockResolvedValue(['vercel-ai-gateway', 'openrouter']);
    jest.mocked(canRouteToVercel).mockResolvedValue(false);
    jest.mocked(shouldRouteToVercel).mockResolvedValue(false);
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await routeProvider({
      requestedModel: MODEL,
      request: request('chat_completions', ['anthropic']),
      user,
      organizationId: undefined,
    });

    expect(await byokProviderIds(result)).toEqual(['zai-coding']);
    expect(await failoverProviderIds(result)).toEqual(['openrouter', 'anthropic']);
  });

  test('decrypts a failover key only when failover reaches it', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [
      { providerId: 'moonshotai', priority: 0 },
      { providerId: 'openrouter', priority: 1 },
      { providerId: 'anthropic', priority: 2 },
    ]);

    const result = await routeProvider({
      requestedModel: MODEL,
      request: request('chat_completions'),
      user,
      organizationId: undefined,
    });

    expect(decryptApiKey).toHaveBeenCalledTimes(1);
    expect(await byokProviderIds(result)).toEqual(['moonshotai']);
    expect(decryptApiKey).toHaveBeenCalledTimes(1);

    const [, resolveOpenrouterRoute, resolveAnthropicRoute, ...rest] = result.routes;
    expect(rest).toEqual([]);
    expect(await resolveOpenrouterRoute?.()).toMatchObject({
      provider: { type: 'openrouter', apiKey: 'openrouter-secret' },
      userByok: [{ providerId: 'openrouter', decryptedAPIKey: 'openrouter-secret' }],
      isFree: false,
      bypassAccessCheck: false,
    });
    expect(decryptApiKey).toHaveBeenCalledTimes(2);

    expect(await resolveAnthropicRoute?.()).toMatchObject({
      provider: { type: 'vercel' },
      userByok: [{ providerId: 'anthropic', decryptedAPIKey: 'anthropic-secret' }],
    });
    expect(decryptApiKey).toHaveBeenCalledTimes(3);
  });

  test('lists a key that cannot be decrypted as a route that resolves to null, followed by the next key', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [
      { providerId: 'moonshotai', priority: 0 },
      { providerId: 'openrouter', priority: 1, undecryptable: true },
      { providerId: 'anthropic', priority: 2 },
    ]);

    const result = await routeProvider({
      requestedModel: MODEL,
      request: request('chat_completions'),
      user,
      organizationId: undefined,
    });

    expect(await byokProviderIds(result)).toEqual(['moonshotai']);
    const [, resolveOpenrouterRoute, resolveAnthropicRoute, ...rest] = result.routes;
    expect(rest).toEqual([]);
    await expect(resolveOpenrouterRoute?.()).resolves.toBeNull();
    expect(await resolveAnthropicRoute?.()).toMatchObject({
      provider: { type: 'vercel' },
      userByok: [{ providerId: 'anthropic', decryptedAPIKey: 'anthropic-secret' }],
    });
  });

  test('lists an undecryptable last key as a route that resolves to null', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [
      { providerId: 'moonshotai', priority: 0 },
      { providerId: 'openrouter', priority: 1, undecryptable: true },
    ]);

    const result = await routeProvider({
      requestedModel: MODEL,
      request: request('chat_completions'),
      user,
      organizationId: undefined,
    });

    expect(await byokProviderIds(result)).toEqual(['moonshotai']);
    expect(result.routes).toHaveLength(2);
    await expect(result.routes[1]?.()).resolves.toBeNull();
  });

  test('resolves a catalog-mode key to its direct BYOK provider', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [
      { providerId: 'moonshotai', priority: 0 },
      { providerId: 'zai-coding', catalogMode: true, priority: 1 },
    ]);
    jest
      .mocked(findDirectByokCatalogModels)
      .mockResolvedValue([catalogModel('zai-coding', ['chat_completions'])]);

    const result = await routeProvider({
      requestedModel: MODEL,
      request: request('chat_completions'),
      user,
      organizationId: undefined,
    });

    expect(result.routes).toHaveLength(2);
    expect(await result.routes[1]?.()).toMatchObject({
      provider: { type: 'direct-byok' },
      userByok: [{ providerId: 'zai-coding', decryptedAPIKey: 'zai-coding-secret' }],
    });
  });

  test('never lists an unavailable ChatGPT connection among the failover keys', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [
      { providerId: 'zai-coding', catalogMode: true, priority: 0 },
      { providerId: 'moonshotai', priority: 1 },
    ]);
    jest
      .mocked(findDirectByokCatalogModels)
      .mockResolvedValue([catalogModel('zai-coding', ['chat_completions', 'responses'])]);
    jest.mocked(checkOpenAiChatGptByok).mockResolvedValue(null);

    const result = await routeProvider({
      requestedModel: MODEL,
      request: request('responses'),
      user,
      organizationId: undefined,
    });

    expect(await byokProviderIds(result)).toEqual(['zai-coding']);
    expect(await failoverProviderIds(result)).toEqual(['moonshotai']);
    expect(checkOpenAiChatGptByok).toHaveBeenCalledTimes(1);
  });

  test('has no later key when the only serving key is selected', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [{ providerId: 'moonshotai' }]);

    const result = await routeProvider({
      requestedModel: MODEL,
      request: request('chat_completions'),
      user,
      organizationId: undefined,
    });

    expect(result.routes).toHaveLength(1);
  });

  test('has no later key when the request is served by the key it ignores', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [
      { providerId: 'anthropic', priority: 0 },
      { providerId: 'moonshotai', priority: 1, isEnabled: false },
    ]);
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await routeProvider({
      requestedModel: MODEL,
      request: request('chat_completions', ['anthropic']),
      user,
      organizationId: undefined,
    });

    expect(await byokProviderIds(result)).toEqual(['anthropic']);
    expect(result.routes).toHaveLength(1);
  });

  test('gives the ChatGPT connection no failover route', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [{ providerId: 'moonshotai' }]);
    jest.mocked(checkOpenAiChatGptByok).mockResolvedValue({
      kind: 'provider',
      provider: { ...OPENROUTER, type: 'openai-chatgpt' },
      userByok: null,
      bypassAccessCheck: false,
      skipBalanceCheck: true,
    });

    const result = await routeProvider({
      requestedModel: MODEL,
      request: request('responses'),
      user,
      organizationId: undefined,
    });

    expect((await result.routes[0]()).provider.type).toBe('openai-chatgpt');
    expect(result.routes).toHaveLength(1);
  });

  test('gives Kilo-paid routing no failover route', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [{ providerId: 'moonshotai', isEnabled: false }]);
    jest.mocked(shouldRouteToVercel).mockResolvedValue(false);

    const result = await routeProvider({
      requestedModel: MODEL,
      request: request('chat_completions'),
      user,
      organizationId: undefined,
    });

    expect(await result.routes[0]()).toMatchObject({
      provider: { type: 'openrouter' },
      userByok: null,
    });
    expect(result.routes).toHaveLength(1);
  });

  test('answers a catalog key served over another API kind with the mismatch, not a route', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [{ providerId: 'synthetic', catalogMode: true }]);
    jest
      .mocked(findDirectByokCatalogModels)
      .mockResolvedValue([catalogModel('synthetic', ['chat_completions'])]);

    const result = await getProvider(
      getProviderInput({
        requestedModel: MODEL,
        request: request('responses'),
        user,
        organizationId: undefined,
      })
    );

    expect(result).toEqual({
      kind: 'direct-byok-unsupported-api-kind',
      providerId: 'synthetic',
      keyLabel: 'Synthetic key',
      supportedApiKinds: ['chat_completions'],
    });
  });

  test('gives a provider model id served by its own key no failover route', async () => {
    const user = await insertTestUser();
    await insertKeys(user, [{ providerId: 'zai-coding' }, { providerId: 'moonshotai' }]);
    const { provider, model } = catalogModel('zai-coding', ['chat_completions']);
    jest.mocked(getDirectByokModel).mockResolvedValueOnce({ provider, model });

    const result = await routeProvider({
      requestedModel: 'zai-coding/kimi-k2.6',
      request: request('chat_completions'),
      user,
      organizationId: undefined,
    });

    expect(await byokProviderIds(result)).toEqual(['zai-coding']);
    expect(result.routes).toHaveLength(1);
  });
});

describe('getProvider routing decision for custom LLMs', () => {
  async function routeCustomLlm({
    countryCode = null,
    member = true,
    credentials = JSON.stringify({ type: 'api_key', api_key: 'upstream-key' }),
    undecryptable = false,
  }: {
    countryCode?: string | null;
    member?: boolean;
    credentials?: string;
    undecryptable?: boolean;
  } = {}) {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`Custom ${crypto.randomUUID()}`, user.id, 0);
    const publicId = `acme/decision-${crypto.randomUUID()}-free`;
    const definition: CustomLlmDefinition = {
      internal_id: 'upstream-model',
      display_name: 'Decision model',
      context_length: 128_000,
      max_completion_tokens: 4096,
      base_url: 'https://custom.example.com/v1',
      organization_ids: [organization.id],
      country_deny_list: ['KP'],
    };
    const envelope = testCustomLlmCredentialsEnvelope(credentials);
    await insertCustomLlmForTest(
      publicId,
      definition,
      undecryptable
        ? {
            ...envelope,
            encrypted_data: testByokEnvelope(credentials, OTHER_BYOK_DATA_KEY).encrypted_data,
          }
        : envelope
    );
    return routeAndRecord({
      requestedModel: publicId,
      request: { kind: 'chat_completions', body: { model: publicId, messages: [] } },
      user,
      organizationId: member ? organization.id : undefined,
      countryCode,
    });
  }

  test('records a private custom LLM served on its own credential', async () => {
    const decision = await routeCustomLlm();

    expect(decision.steps).toEqual([
      { step: 'custom-llm', outcome: 'selected', visibility: 'private' },
    ]);
    expect(decision.result).toEqual({
      kind: 'provider',
      route: 'custom-llm',
      provider_type: 'custom',
      byok_provider_ids: [],
      payer: 'custom-llm-credential',
      is_free: true,
    });
  });

  test.each([
    { reason: 'country-denied', options: { countryCode: 'KP' } },
    { reason: 'not-eligible', options: { member: false } },
    { reason: 'invalid-credentials', options: { credentials: 'not json' } },
  ] as const)('records a custom LLM rejected as $reason', async ({ reason, options }) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});

    const decision = await routeCustomLlm(options);

    expect(decision.steps).toEqual([
      { step: 'custom-llm', outcome: 'rejected', visibility: 'private', reason },
    ]);
    expect(decision.result).toEqual({ kind: 'custom-llm-unavailable' });
  });

  test('records a custom LLM whose credentials the KMS service does not open, not an unknown model', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});

    const decision = await routeCustomLlm({ undecryptable: true });

    expect(decision.steps).toEqual([
      {
        step: 'custom-llm',
        outcome: 'rejected',
        visibility: 'private',
        reason: 'credential-unavailable',
      },
    ]);
    expect(decision.result).toEqual({ kind: 'credential-unavailable' });
  });
});

describe('getProvider with a stored key the KMS service does not open', () => {
  async function routeKeys(keys: KeyFixture[], requestedModel = MODEL) {
    const user = await insertTestUser();
    await insertKeys(user, keys);
    jest.mocked(shouldRouteToVercel).mockClear();
    return routeWithDecision({
      requestedModel,
      request: request('chat_completions'),
      user,
      organizationId: undefined,
    });
  }

  test('answers credential-unavailable for a provider model id, never an unknown model', async () => {
    const { provider, model } = catalogModel('zai-coding', ['chat_completions']);
    jest.mocked(getDirectByokModel).mockResolvedValueOnce({ provider, model });

    const { decision, result } = await routeKeys(
      [{ providerId: 'zai-coding', undecryptable: true }],
      'zai-coding/kimi-k2.6'
    );

    expect(result).toMatchObject({
      kind: 'credential-unavailable',
      credential: 'byok-key',
      failure: { retryable: false },
    });
    expect(decision.steps).toEqual([
      NO_CUSTOM_LLM,
      {
        step: 'direct-byok-model',
        outcome: 'rejected',
        provider_id: 'zai-coding',
        reason: 'credential-unavailable',
      },
    ]);
    expect(decision.result).toEqual({ kind: 'credential-unavailable' });
    expect(shouldRouteToVercel).not.toHaveBeenCalled();
  });

  test('moves to the owner’s next serving key', async () => {
    const { decision, result } = await routeKeys([
      { providerId: 'moonshotai', priority: 0, undecryptable: true },
      { providerId: 'anthropic', priority: 1 },
    ]);

    expectProviderResult(result);
    expect(result.routes).toHaveLength(1);
    expect(await result.routes[0]()).toMatchObject({
      userByok: [{ providerId: 'anthropic', decryptedAPIKey: 'anthropic-secret' }],
    });
    expect(decision.byok_candidates).toEqual([
      candidate('vercel-byok', 'moonshotai', 0, 'skipped', {
        priority: 0,
        reason: 'unusable-credential',
      }),
      candidate('vercel-byok', 'anthropic', 1, 'selected', { priority: 1 }),
    ]);
  });

  test('answers credential-unavailable without reaching Kilo’s route when no key opens', async () => {
    const { decision, result } = await routeKeys([
      { providerId: 'moonshotai', priority: 0, undecryptable: true },
      { providerId: 'anthropic', priority: 1, undecryptable: true },
    ]);

    expect(result).toMatchObject({
      kind: 'credential-unavailable',
      credential: 'byok-key',
      failure: { retryable: false },
    });
    expect(decision.steps).toEqual([
      NO_CUSTOM_LLM,
      NO_DIRECT_BYOK_MODEL,
      { step: 'byok-key', outcome: 'rejected', reason: 'credential-unavailable' },
    ]);
    expect(decision.byok_candidates).toEqual([
      candidate('vercel-byok', 'moonshotai', 0, 'skipped', {
        priority: 0,
        reason: 'unusable-credential',
      }),
      candidate('vercel-byok', 'anthropic', 1, 'skipped', {
        priority: 1,
        reason: 'unusable-credential',
      }),
    ]);
    expect(decision.result).toEqual({ kind: 'credential-unavailable' });
    expect(shouldRouteToVercel).not.toHaveBeenCalled();
  });
});
