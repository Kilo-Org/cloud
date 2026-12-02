jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store', () => ({
  readOpenAiChatGptStoredConnection: jest.fn(),
  openAiChatGptOwnerKey: (
    jest.requireActual('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store') as {
      openAiChatGptOwnerKey: unknown;
    }
  ).openAiChatGptOwnerKey,
  openAiChatGptSharedServicesOwner: (organizationId: string) => ({
    organizationId,
    scope: 'shared_services',
  }),
}));
jest.mock('./upstream', () => {
  const actual = jest.requireActual<typeof upstreamModule>('./upstream');
  return { ...actual, readOpenAiChatGptPartnerKey: jest.fn(actual.readOpenAiChatGptPartnerKey) };
});
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector', () => ({
  openAiChatGptConnectorGone: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/served-models', () => ({
  isOpenAiModelServed: jest.fn().mockResolvedValue(true),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => {
  const aliasTargets: Record<string, string> = {
    '~openai/gpt-luna-latest': 'openai/gpt-5.6-luna',
    '~openai/gpt-oss-latest': 'openai/gpt-oss-120b',
    '~anthropic/claude-sonnet-latest': 'anthropic/claude-sonnet-5',
  };
  return {
    resolveOpenRouterModelAlias: jest.fn(
      async (modelId: string) => aliasTargets[modelId] ?? modelId
    ),
  };
});
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/refresh', () => ({
  resolveOpenAiChatGptAccessToken: jest.fn(),
  OPENAI_CHATGPT_RECONNECT_MESSAGE: 'Your ChatGPT connection has expired. Reconnect to continue.',
}));
jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...(jest.requireActual('@kilocode/web-shared/lib/utils.server') as Record<string, unknown>),
  logExceptInTest: jest.fn(),
}));
// `upstreamRequest` schedules its timeout-listener cleanup through `next/server`'s
// `after()` post-response hook, which only works in a request context.
jest.mock('next/server', () => ({
  ...(jest.requireActual('next/server') as Record<string, unknown>),
  after: jest.fn((work: Promise<unknown> | (() => Promise<unknown>)) => {
    void (typeof work === 'function' ? work() : work);
  }),
}));

import { afterAll, beforeEach, describe, expect, it } from '@jest/globals';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { resolveOpenAiChatGptAccessToken } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/refresh';
import { readOpenAiChatGptStoredConnection } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import { openAiChatGptConnectorGone } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector';
import { isOpenAiModelServed } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/served-models';
import type {
  GatewayRequest,
  GatewayResponsesRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import {
  UPSTREAM_DURATION_BUDGET_MS,
  upstreamRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-request';
import { EmptyFraudDetectionHeaders } from '@kilocode/web-shared/lib/fraud-detection-headers';
import {
  buildOpenAiChatGptProvider,
  checkOpenAiChatGptByok,
  checkOpenAiChatGptUnsupportedApi,
  getOpenAiChatGptByokModelIds,
  openAiChatGptOwnerCandidates,
  OPENAI_ON_BEHALF_OF_TOKEN_HEADER,
  tagOpenAiChatGptByokModels,
  type OpenAiChatGptRoutingInput,
} from './routing';
import type { OpenAiChatGptConnection } from './types';
import type {
  OpenAiChatGptOwner,
  OpenAiChatGptStoredConnection,
  OpenAiChatGptStoredConnectionRead,
} from './store';
import { OPENAI_CHATGPT_API_URL, readOpenAiChatGptPartnerKey } from './upstream';
import type * as upstreamModule from './upstream';
import { resetReportWindowsForTest } from '@kilocode/web-shared/lib/ai-gateway/report-window';
import { APP_URL } from '@kilocode/web-shared/lib/constants';

const PARTNER_KEY = 'partner-project-key';
const DELEGATED_TOKEN = 'delegated-access-token';
const DELEGATED_CREDENTIAL_KEY_ID = 'delegated-credential-key-id';
const REQUESTED_MODEL = 'openai/gpt-5-nano';
const USER_ID = 'user-1';
const ORG_ID = '00000000-0000-4000-8000-000000000001';
const USER_OWNER: OpenAiChatGptOwner = { kiloUserId: USER_ID, organizationId: null };
const ORG_OWNER: OpenAiChatGptOwner = { kiloUserId: USER_ID, organizationId: ORG_ID };
const CONNECTOR_ID = 'connector-user';

const originalOpenAiChatGptApiKey = process.env.OPENAI_CHATGPT_API_KEY;
const originalFetch = global.fetch;

function connectedConnection(): OpenAiChatGptConnection {
  return {
    access_token: 'stored-access-token',
    refresh_token: 'stored-refresh-token',
    expires_at: 1_800_000_000,
    scope: 'openid profile email offline_access',
    token_type: 'Bearer',
    issuer: 'https://auth.openai.com',
    client_id: 'client-id',
    subject: 'subject-1',
    email: 'user@example.com',
    connected_at: '2026-09-16T00:00:00.000Z',
    status: 'connected',
  };
}

/** How the routing reader reports the owner's row; it reads a disabled row as none. */
function storedConnection(
  overrides: Partial<OpenAiChatGptStoredConnection> = {}
): OpenAiChatGptStoredConnectionRead {
  if (overrides.isEnabled === false) return NO_CONNECTION;
  return {
    kind: 'stored',
    stored: {
      connection: connectedConnection(),
      isEnabled: true,
      createdBy: CONNECTOR_ID,
      ...overrides,
    },
  };
}

const NO_CONNECTION: OpenAiChatGptStoredConnectionRead = { kind: 'none' };

function responsesRequest(model: string): GatewayRequest {
  return {
    kind: 'responses',
    body: { model, input: 'hello', store: true, conversation: 'conv-1', background: true },
  };
}

function chatCompletionsRequest(model: string): GatewayRequest {
  return {
    kind: 'chat_completions',
    body: { model, messages: [{ role: 'user', content: 'hello' }] },
  };
}

function routingInput(
  overrides: Partial<OpenAiChatGptRoutingInput> = {}
): OpenAiChatGptRoutingInput {
  return {
    request: responsesRequest(REQUESTED_MODEL),
    requestedModel: REQUESTED_MODEL,
    userId: USER_ID,
    organizationId: undefined,
    ...overrides,
  };
}

async function buildProviderForTest(requestedModel = REQUESTED_MODEL) {
  const result = await checkOpenAiChatGptByok(routingInput({ requestedModel }));
  if (result?.kind !== 'provider') {
    throw new Error('expected an openai-chatgpt provider');
  }
  return result.provider;
}

async function transformResponsesRequest(
  provider: Awaited<ReturnType<typeof buildProviderForTest>>,
  body: GatewayResponsesRequest,
  sessionId: string | null = null
): Promise<Record<string, string>> {
  const extraHeaders: Record<string, string> = {};
  await provider.transformRequest({
    provider,
    model: REQUESTED_MODEL,
    request: { kind: 'responses', body },
    originalHeaders: EmptyFraudDetectionHeaders,
    extraHeaders,
    userByok: null,
    kilo_user_id: USER_ID,
    organization_id: null,
    session_id: sessionId,
  });
  return extraHeaders;
}

beforeEach(() => {
  jest.mocked(logExceptInTest).mockClear();
  resetReportWindowsForTest();
  process.env.OPENAI_CHATGPT_API_KEY = PARTNER_KEY;
  jest.mocked(readOpenAiChatGptStoredConnection).mockReset().mockResolvedValue(storedConnection());
  jest.mocked(openAiChatGptConnectorGone).mockReset().mockResolvedValue(false);
  jest.mocked(resolveOpenAiChatGptAccessToken).mockReset().mockResolvedValue({
    kind: 'access_token',
    accessToken: DELEGATED_TOKEN,
    credentialKeyId: DELEGATED_CREDENTIAL_KEY_ID,
  });
  jest.mocked(isOpenAiModelServed).mockReset().mockResolvedValue(true);
});

afterAll(() => {
  if (originalOpenAiChatGptApiKey === undefined) {
    delete process.env.OPENAI_CHATGPT_API_KEY;
  } else {
    process.env.OPENAI_CHATGPT_API_KEY = originalOpenAiChatGptApiKey;
  }
  global.fetch = originalFetch;
});

describe('getOpenAiChatGptByokModelIds', () => {
  it('tags only the served OpenAI models among the candidates', async () => {
    jest.mocked(isOpenAiModelServed).mockImplementation(async modelId => {
      return modelId === 'gpt-5-nano';
    });

    await expect(
      getOpenAiChatGptByokModelIds(USER_OWNER, [
        'openai/gpt-5-nano',
        'openai/gpt-5.6-luna-pro',
        'anthropic/claude-sonnet-5',
      ])
    ).resolves.toEqual(new Set(['openai/gpt-5-nano']));
    expect(readOpenAiChatGptStoredConnection).toHaveBeenCalledWith(USER_OWNER);
    expect(isOpenAiModelServed).toHaveBeenCalledWith('gpt-5-nano');
    expect(isOpenAiModelServed).toHaveBeenCalledWith('gpt-5.6-luna-pro');
  });

  it('returns null without a usable connection so the list stays untouched', async () => {
    jest.mocked(readOpenAiChatGptStoredConnection).mockResolvedValue(NO_CONNECTION);
    await expect(
      getOpenAiChatGptByokModelIds(USER_OWNER, ['openai/gpt-5-nano'])
    ).resolves.toBeNull();

    jest
      .mocked(readOpenAiChatGptStoredConnection)
      .mockResolvedValue(storedConnection({ isEnabled: false }));
    await expect(
      getOpenAiChatGptByokModelIds(USER_OWNER, ['openai/gpt-5-nano'])
    ).resolves.toBeNull();

    jest
      .mocked(readOpenAiChatGptStoredConnection)
      .mockResolvedValue(
        storedConnection({ connection: { ...connectedConnection(), status: 'error' } })
      );
    await expect(
      getOpenAiChatGptByokModelIds(USER_OWNER, ['openai/gpt-5-nano'])
    ).resolves.toBeNull();
  });

  it('returns null without the deployment partner key', async () => {
    process.env.OPENAI_CHATGPT_API_KEY = '';

    await expect(
      getOpenAiChatGptByokModelIds(USER_OWNER, ['openai/gpt-5-nano'])
    ).resolves.toBeNull();
    // The key decides first, as in routing: an unconfigured deployment must not
    // read and decrypt the stored row to learn it cannot tag anything.
    expect(readOpenAiChatGptStoredConnection).not.toHaveBeenCalled();
  });

  it('never tags a gpt-oss model', async () => {
    await expect(getOpenAiChatGptByokModelIds(USER_OWNER, ['openai/gpt-oss-20b'])).resolves.toEqual(
      new Set()
    );
    expect(isOpenAiModelServed).not.toHaveBeenCalled();
  });
});

describe('openAiChatGptOwnerCandidates', () => {
  it('lists the organization’s shared connection before the user’s own for a service run', () => {
    expect(
      openAiChatGptOwnerCandidates({ userId: 'user-1', organizationId: 'org-1', botId: 'bot-1' })
    ).toEqual([
      { organizationId: 'org-1', scope: 'shared_services' },
      { kiloUserId: 'user-1', organizationId: 'org-1' },
    ]);
  });

  it('lists only the user’s own connection without a bot', () => {
    expect(openAiChatGptOwnerCandidates({ userId: 'user-1', organizationId: 'org-1' })).toEqual([
      { kiloUserId: 'user-1', organizationId: 'org-1' },
    ]);
  });

  it('keeps a personal owner for a user outside any organization', () => {
    expect(openAiChatGptOwnerCandidates({ userId: 'user-1', organizationId: undefined })).toEqual([
      { kiloUserId: 'user-1', organizationId: null },
    ]);
  });

  it('has no shared connection to use outside an organization, even for a bot', () => {
    expect(
      openAiChatGptOwnerCandidates({ userId: 'user-1', organizationId: undefined, botId: 'bot-1' })
    ).toEqual([{ kiloUserId: 'user-1', organizationId: null }]);
  });

  it('lists no owner without a user or a bot organization', () => {
    expect(openAiChatGptOwnerCandidates({ userId: null, organizationId: undefined })).toEqual([]);
    expect(
      openAiChatGptOwnerCandidates({ userId: null, organizationId: 'org-1', botId: 'bot-1' })
    ).toEqual([{ organizationId: 'org-1', scope: 'shared_services' }]);
  });
});

describe('tagOpenAiChatGptByokModels', () => {
  it('marks the served models and leaves the rest untouched', async () => {
    jest.mocked(isOpenAiModelServed).mockImplementation(async modelId => {
      return modelId === 'gpt-5-nano';
    });

    await expect(
      tagOpenAiChatGptByokModels(USER_OWNER, [
        { id: 'openai/gpt-5-nano' },
        { id: 'anthropic/claude-sonnet-5' },
        { id: 'openai/gpt-5-nano', hasUserByokAvailable: false },
      ])
    ).resolves.toEqual([
      { id: 'openai/gpt-5-nano', hasUserByokAvailable: true, isFree: false },
      { id: 'anthropic/claude-sonnet-5' },
      { id: 'openai/gpt-5-nano', hasUserByokAvailable: true, isFree: false },
    ]);
  });

  it('clears the free flag for new and existing BYOK models without changing other models', async () => {
    jest.mocked(isOpenAiModelServed).mockResolvedValue(true);
    const models = [
      { id: 'openai/gpt-5-nano', isFree: true },
      { id: 'anthropic/byok-model', hasUserByokAvailable: true, isFree: true },
      { id: 'anthropic/free-model', hasUserByokAvailable: false, isFree: true },
    ];

    await expect(tagOpenAiChatGptByokModels(USER_OWNER, models)).resolves.toEqual([
      { ...models[0], hasUserByokAvailable: true, isFree: false },
      { ...models[1], isFree: false },
      models[2],
    ]);
    expect(models[0].isFree).toBe(true);
    expect(models[1].isFree).toBe(true);
  });

  it('returns the same list when there is no usable connection', async () => {
    jest.mocked(readOpenAiChatGptStoredConnection).mockResolvedValue(NO_CONNECTION);
    const models = [{ id: 'openai/gpt-5-nano' }];

    await expect(tagOpenAiChatGptByokModels(USER_OWNER, models)).resolves.toBe(models);
  });
});

describe('latest-model aliases', () => {
  const ALIAS = '~openai/gpt-luna-latest';

  function aliasInput(modelId: string): OpenAiChatGptRoutingInput {
    return routingInput({ request: responsesRequest(modelId), requestedModel: modelId });
  }

  it('is eligible when the alias targets a served OpenAI model', async () => {
    await expect(checkOpenAiChatGptByok(aliasInput(ALIAS))).resolves.toMatchObject({
      kind: 'provider',
    });
    expect(isOpenAiModelServed).toHaveBeenCalledWith('gpt-5.6-luna');
  });

  it.each(['~openai/gpt-oss-latest', '~anthropic/claude-sonnet-latest', '~openai/unknown-latest'])(
    'is not eligible for %s',
    async modelId => {
      await expect(checkOpenAiChatGptByok(aliasInput(modelId))).resolves.toBeNull();
      expect(isOpenAiModelServed).not.toHaveBeenCalled();
    }
  );

  it('is not eligible when the project does not serve the alias target', async () => {
    jest.mocked(isOpenAiModelServed).mockResolvedValue(false);

    await expect(checkOpenAiChatGptByok(aliasInput(ALIAS))).resolves.toBeNull();
  });

  it('sends the alias target upstream', async () => {
    const result = await checkOpenAiChatGptByok(aliasInput(ALIAS));
    if (result?.kind !== 'provider') throw new Error('expected an openai-chatgpt provider');
    const body: GatewayResponsesRequest = { model: ALIAS, input: 'hello' };

    await transformResponsesRequest(result.provider, body);

    expect(body.model).toBe('gpt-5.6-luna');
  });

  it('tags the alias BYOK-available when its target is served', async () => {
    await expect(
      getOpenAiChatGptByokModelIds(USER_OWNER, [ALIAS, '~anthropic/claude-sonnet-latest'])
    ).resolves.toEqual(new Set([ALIAS]));
  });
});

describe('checkOpenAiChatGptByok', () => {
  it('builds a stateless responses provider carrying the delegated token', async () => {
    const result = await checkOpenAiChatGptByok(routingInput());

    expect(result).toMatchObject({
      kind: 'provider',
      userByok: null,
      bypassAccessCheck: false,
      skipBalanceCheck: true,
      provider: {
        type: 'openai-chatgpt',
        inferenceProviderId: 'openai-chatgpt',
        apiUrl: OPENAI_CHATGPT_API_URL,
        apiKey: PARTNER_KEY,
        // A null apiKeyHeader makes `upstream-request.ts` send the partner key
        // as `Authorization: Bearer <key>`.
        apiKeyHeader: null,
        supportedChatApis: ['responses'],
      },
    });

    const provider = await buildProviderForTest();
    const body: GatewayResponsesRequest = {
      model: 'OpenAI/gpt-5-nano',
      input: 'hello',
      store: true,
      conversation: 'conv-1',
      background: true,
      // The gateway-only routing object must not reach api.openai.com.
      provider: { only: ['openai'] },
    };

    const extraHeaders = await transformResponsesRequest(provider, body);

    expect(extraHeaders[OPENAI_ON_BEHALF_OF_TOKEN_HEADER]).toBe(DELEGATED_TOKEN);
    expect(body.model).toBe('gpt-5-nano');
    expect(body.store).toBe(false);
    expect('conversation' in body).toBe(false);
    expect('background' in body).toBe(false);
    expect('provider' in body).toBe(false);
    // OpenAI requires the traceability metadata on every delegated request.
    expect(body.metadata).toEqual({
      subscription_sharing_activity: 'coding_agent',
      subscription_sharing_purpose: "Run the user's coding task in Kilo Code.",
    });
  });

  it('reports the run id and keeps caller metadata when a session is present', async () => {
    const provider = await buildProviderForTest();
    const body: GatewayResponsesRequest = {
      model: 'openai/gpt-5-nano',
      input: 'hello',
      metadata: { user_key: 'user_value' },
    };

    await transformResponsesRequest(provider, body, 'sess_abc');

    expect(body.metadata).toEqual({
      user_key: 'user_value',
      subscription_sharing_activity: 'coding_agent',
      subscription_sharing_purpose: "Run the user's coding task in Kilo Code.",
      subscription_sharing_activity_id: 'sess_abc',
    });
  });

  it('keeps the required metadata keys when caller metadata fills the entry limit', async () => {
    const provider = await buildProviderForTest();
    const metadata = Object.fromEntries(
      Array.from({ length: 16 }, (_, index) => [`k${index}`, `v${index}`])
    );
    const body: GatewayResponsesRequest = { model: 'openai/gpt-5-nano', input: 'hello', metadata };

    await transformResponsesRequest(provider, body, 'sess_limit');

    const result = body.metadata as Record<string, string>;
    expect(Object.keys(result)).toHaveLength(16);
    expect(result.subscription_sharing_activity).toBe('coding_agent');
    expect(result.subscription_sharing_purpose).toBe("Run the user's coding task in Kilo Code.");
    expect(result.subscription_sharing_activity_id).toBe('sess_limit');
  });

  it('trims a large caller metadata map in one pass, keeping the last entries', async () => {
    const provider = await buildProviderForTest();
    const metadata = Object.fromEntries(
      Array.from({ length: 200 }, (_, index) => [`k${index}`, `v${index}`])
    );
    const body: GatewayResponsesRequest = { model: 'openai/gpt-5-nano', input: 'hello', metadata };

    await transformResponsesRequest(provider, body, 'sess_large');

    const result = body.metadata as Record<string, string>;
    expect(Object.keys(result)).toHaveLength(16);
    expect(result.subscription_sharing_activity).toBe('coding_agent');
    expect(result.subscription_sharing_purpose).toBe("Run the user's coding task in Kilo Code.");
    expect(result.subscription_sharing_activity_id).toBe('sess_large');
    expect(result.k0).toBeUndefined();
    expect(result.k1).toBeUndefined();
    expect(result.k186).toBeUndefined();
    for (let index = 187; index < 200; index += 1) {
      expect(result[`k${index}`]).toBe(`v${index}`);
    }
  });

  it.each(['auto', 'default', 'flex', 'priority', 'scale', null] as const)(
    'drops service_tier %s',
    async serviceTier => {
      const provider = await buildProviderForTest();
      const body: GatewayResponsesRequest = {
        model: 'openai/gpt-5-nano',
        input: 'hello',
        service_tier: serviceTier,
      };

      await transformResponsesRequest(provider, body);

      expect('service_tier' in body).toBe(false);
    }
  );

  it('drops the sampling parameters', async () => {
    const provider = await buildProviderForTest();
    const body: GatewayResponsesRequest = {
      model: 'openai/gpt-5-nano',
      input: 'hello',
      temperature: 0.2,
      top_p: 0.9,
    };

    await transformResponsesRequest(provider, body);

    expect('temperature' in body).toBe(false);
    expect('top_p' in body).toBe(false);
  });

  it.each([
    { label: 'omitted', strictField: {} },
    { label: 'undefined', strictField: { strict: undefined } },
  ])('defaults $label function-tool strict without rewriting schemas', async ({ strictField }) => {
    const provider = await buildProviderForTest();
    const parameters = {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'integer', default: 10 },
        labels: { type: 'object', additionalProperties: { type: 'string' } },
      },
      required: ['query'],
    };
    const text: GatewayResponsesRequest['text'] = {
      format: { type: 'json_schema', name: 'result', schema: { type: 'object' } },
    };
    const originalParameters = structuredClone(parameters);
    const originalText = structuredClone(text);
    const tool = { type: 'function' as const, name: 'search', parameters, strict: false };
    // Incoming JSON can omit strict even though the SDK's function-tool type requires it.
    Reflect.deleteProperty(tool, 'strict');
    Object.assign(tool, strictField);
    const body: GatewayResponsesRequest = {
      model: REQUESTED_MODEL,
      input: 'hello',
      tools: [tool],
      parallel_tool_calls: true,
      text,
    };

    await transformResponsesRequest(provider, body);

    expect(body.tools).toEqual([
      { type: 'function', name: 'search', parameters: originalParameters, strict: false },
    ]);
    expect(body.parallel_tool_calls).toBe(true);
    expect(body.text).toEqual(originalText);
  });

  it.each([true, false, null])('preserves explicit function-tool strict %p', async strict => {
    const provider = await buildProviderForTest();
    const tools: GatewayResponsesRequest['tools'] = [
      { type: 'function', name: 'search', parameters: { type: 'object' }, strict },
    ];
    const originalTools = structuredClone(tools);
    const body: GatewayResponsesRequest = { model: REQUESTED_MODEL, input: 'hello', tools };

    await transformResponsesRequest(provider, body);

    expect(body.tools).toEqual(originalTools);
  });

  it('leaves hosted and custom tools untouched', async () => {
    const provider = await buildProviderForTest();
    const tools: GatewayResponsesRequest['tools'] = [
      { type: 'web_search' },
      { type: 'custom', name: 'emit_text', format: { type: 'text' } },
    ];
    const originalTools = structuredClone(tools);
    const body: GatewayResponsesRequest = { model: REQUESTED_MODEL, input: 'hello', tools };

    await transformResponsesRequest(provider, body);

    expect(body.tools).toEqual(originalTools);
  });

  it.each([null, {}, [null]])(
    'leaves malformed tool definitions %p for upstream validation',
    async tools => {
      const provider = await buildProviderForTest();
      const body = JSON.parse(
        JSON.stringify({ model: REQUESTED_MODEL, input: 'hello', tools })
      ) as GatewayResponsesRequest;

      await transformResponsesRequest(provider, body);

      expect(body.tools).toEqual(tools);
    }
  );

  it.each([true, false, undefined])(
    'leaves absent tools and parallel_tool_calls %p unchanged',
    async parallelToolCalls => {
      const provider = await buildProviderForTest();
      const body: GatewayResponsesRequest = {
        model: REQUESTED_MODEL,
        input: 'hello',
        ...(parallelToolCalls === undefined ? {} : { parallel_tool_calls: parallelToolCalls }),
      };

      await transformResponsesRequest(provider, body);

      expect(body).not.toHaveProperty('tools');
      expect(body.parallel_tool_calls).toBe(parallelToolCalls);
      if (parallelToolCalls === undefined) {
        expect(body).not.toHaveProperty('parallel_tool_calls');
      }
    }
  );

  it('keeps only the reasoning fields OpenAI accepts', async () => {
    const provider = await buildProviderForTest();
    const body: GatewayResponsesRequest = {
      model: 'openai/gpt-5-nano',
      input: 'hello',
      reasoning: {
        effort: 'high',
        summary: 'auto',
        generate_summary: 'detailed',
        ...{ enabled: true, exclude: false, max_tokens: 2000 },
      },
    };

    await transformResponsesRequest(provider, body);

    expect(body.reasoning).toEqual({ effort: 'high', summary: 'auto' });
  });

  it('leaves an absent reasoning object absent', async () => {
    const provider = await buildProviderForTest();
    const body: GatewayResponsesRequest = { model: 'openai/gpt-5-nano', input: 'hello' };

    await transformResponsesRequest(provider, body);

    expect('reasoning' in body).toBe(false);
  });

  it('promotes a replayed effort update without changing conversation items', async () => {
    const provider = await buildProviderForTest();
    const history = [
      { type: 'message', role: 'user', content: 'Inspect the code.' },
      { type: 'reasoning', summary: [], encrypted_content: 'opaque-reasoning' },
      { type: 'function_call', call_id: 'call-1', name: 'read', arguments: '{}' },
      {
        type: 'function_call_output',
        call_id: 'call-1',
        output: [
          { type: 'input_text', text: 'Tool output' },
          { type: 'input_text', text: 'Exit code: 0' },
        ],
      },
    ];
    const followUp = { type: 'message', role: 'user', content: 'Review the changes.' };
    const body = {
      model: 'openai/gpt-6.1-sol',
      input: [
        ...history,
        { type: 'configuration_update', reasoning: { effort: 'high' } },
        followUp,
      ],
      reasoning: { effort: 'medium', summary: 'auto' },
    } as GatewayResponsesRequest;

    await transformResponsesRequest(provider, body);

    expect(body.reasoning).toEqual({ effort: 'high', summary: 'auto' });
    expect(body.input).toEqual([...history, followUp]);
    expect(body.input?.[0]).toBe(history[0]);
  });

  it.each(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const)(
    'uses the latest effort update %s when reasoning was absent',
    async effort => {
      const provider = await buildProviderForTest();
      const body = {
        model: 'openai/gpt-6.1-sol',
        input: [
          { type: 'configuration_update', reasoning: { effort: 'high' } },
          { role: 'user', content: 'First turn.' },
          { type: 'configuration_update', id: 'update-2', reasoning: { effort } },
          { role: 'user', content: 'Next turn.' },
        ],
      } as GatewayResponsesRequest;

      await transformResponsesRequest(provider, body);

      expect(body.reasoning).toEqual({ effort });
      expect(body.input).toEqual([
        { role: 'user', content: 'First turn.' },
        { role: 'user', content: 'Next turn.' },
      ]);
    }
  );

  it.each([
    { type: 'configuration_update', reasoning: { effort: 'unsupported' } },
    { type: 'configuration_update', reasoning: { effort: null } },
    { type: 'configuration_update', reasoning: {} },
    { type: 'configuration_update', reasoning: { effort: 'high', summary: 'detailed' } },
    { type: 'configuration_update', reasoning: { effort: 'high', future_option: true } },
    { type: 'configuration_update', reasoning: { effort: 'high' }, future_option: true },
    {
      type: 'configuration_update',
      reasoning: { effort: 'high' },
      text: { format: { type: 'text' } },
    },
    { type: 'configuration_update', text: { format: { type: 'text' } } },
  ])('preserves an update that cannot be translated safely: %j', async update => {
    const provider = await buildProviderForTest();
    const body = {
      model: 'openai/gpt-6.1-sol',
      input: [update, { role: 'user', content: 'Continue.' }],
      reasoning: { effort: 'medium', summary: 'auto' },
    } as GatewayResponsesRequest;

    await transformResponsesRequest(provider, body);

    expect(body.input).toEqual([update, { role: 'user', content: 'Continue.' }]);
    expect(body.reasoning).toEqual({ effort: 'medium', summary: 'auto' });
  });

  it('preserves untranslatable updates interleaved with recognized effort updates', async () => {
    const provider = await buildProviderForTest();
    const reset = { type: 'configuration_update', reasoning: { effort: null } };
    const unknown = { type: 'configuration_update', text: { format: { type: 'text' } } };
    const message = { role: 'user', content: 'Continue.' };
    const body = {
      model: 'openai/gpt-6.1-sol',
      input: [
        { type: 'configuration_update', reasoning: { effort: 'high' } },
        reset,
        message,
        unknown,
        { type: 'configuration_update', reasoning: { effort: 'low' } },
      ],
      reasoning: { effort: 'medium', summary: 'auto' },
    } as GatewayResponsesRequest;

    await transformResponsesRequest(provider, body);

    expect(body.input).toEqual([reset, message, unknown]);
    expect(body.reasoning).toEqual({ effort: 'low', summary: 'auto' });
  });

  it('does not rewrite an input history without effort updates', async () => {
    const provider = await buildProviderForTest();
    const input = [{ role: 'user' as const, content: 'Continue.' }];
    const body: GatewayResponsesRequest = {
      model: 'openai/gpt-6.1-sol',
      input,
      reasoning: { effort: 'low', summary: 'auto' },
    };

    await transformResponsesRequest(provider, body);

    expect(body.input).toEqual(input);
    expect(body.reasoning).toEqual({ effort: 'low', summary: 'auto' });
  });

  it.each([
    [1, 16],
    [15, 16],
    [16, 16],
    [4096, 4096],
  ])('sends max_output_tokens %d as %d', async (requested, sent) => {
    const provider = await buildProviderForTest();
    const body: GatewayResponsesRequest = {
      model: 'openai/gpt-5-nano',
      input: 'hello',
      max_output_tokens: requested,
    };

    await transformResponsesRequest(provider, body);

    expect(body.max_output_tokens).toBe(sent);
  });

  it('leaves an absent max_output_tokens absent', async () => {
    const provider = await buildProviderForTest();
    const body: GatewayResponsesRequest = { model: 'openai/gpt-5-nano', input: 'hello' };

    await transformResponsesRequest(provider, body);

    expect('max_output_tokens' in body).toBe(false);
  });

  it('sends the partner key as Authorization and the delegated token upstream', async () => {
    const provider = await buildProviderForTest();
    const tool = {
      type: 'function' as const,
      name: 'search',
      parameters: { type: 'object' },
      strict: false,
    };
    Reflect.deleteProperty(tool, 'strict');
    const body: GatewayResponsesRequest = {
      model: 'openai/gpt-5-nano',
      input: 'hello',
      provider: { only: ['openai'] },
      tools: [tool],
    };
    const extraHeaders = await transformResponsesRequest(provider, body);

    const mockFetch = jest.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    global.fetch = mockFetch;

    const outcome = await upstreamRequest({
      chatApi: 'responses',
      search: '',
      method: 'POST',
      body,
      extraHeaders,
      provider,
      reasoningEffort: null,
      durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
    });

    expect(outcome.type).toBe('success');
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${OPENAI_CHATGPT_API_URL}/responses`);
    const headers = init.headers as Headers;
    expect(headers.get('Authorization')).toBe(`Bearer ${PARTNER_KEY}`);
    expect(headers.get(OPENAI_ON_BEHALF_OF_TOKEN_HEADER)).toBe(DELEGATED_TOKEN);
    const outgoingBody = JSON.parse(init.body as string);
    expect(outgoingBody.tools).toEqual([
      { type: 'function', name: 'search', parameters: { type: 'object' }, strict: false },
    ]);
    // api.openai.com rejects the gateway-only routing object.
    expect(outgoingBody).not.toHaveProperty('provider');
  });

  it('carries the resolved credential key id on the provider, for a refusal to name', async () => {
    const result = await checkOpenAiChatGptByok(routingInput());

    expect(result?.kind === 'provider' && result.provider.chatGptCredentialKeyId).toBe(
      DELEGATED_CREDENTIAL_KEY_ID
    );
  });

  it('resolves the organization credential for an organization request', async () => {
    const result = await checkOpenAiChatGptByok(routingInput({ organizationId: ORG_ID }));

    expect(result?.kind).toBe('provider');
    expect(resolveOpenAiChatGptAccessToken).toHaveBeenCalledWith(ORG_OWNER);
  });

  it('requires a reconnect instead of another billing path when the credential is terminal', async () => {
    jest.mocked(resolveOpenAiChatGptAccessToken).mockResolvedValue({ kind: 'terminal' });

    await expect(checkOpenAiChatGptByok(routingInput())).resolves.toEqual({
      kind: 'reconnect',
      message: 'Your ChatGPT connection has expired. Reconnect to continue.',
    });
  });

  it('returns no provider on a transient refresh failure', async () => {
    jest.mocked(resolveOpenAiChatGptAccessToken).mockResolvedValue({ kind: 'failed' });

    await expect(checkOpenAiChatGptByok(routingInput())).resolves.toBeNull();
  });

  it('returns no provider when the resolved token cannot build a provider', async () => {
    jest.mocked(resolveOpenAiChatGptAccessToken).mockResolvedValue({ kind: 'no_connection' });

    await expect(checkOpenAiChatGptByok(routingInput())).resolves.toBeNull();
  });

  it('returns no provider without the deployment partner key, without touching the stored connection', async () => {
    process.env.OPENAI_CHATGPT_API_KEY = '   ';

    await expect(checkOpenAiChatGptByok(routingInput())).resolves.toBeNull();
    expect(readOpenAiChatGptStoredConnection).not.toHaveBeenCalled();
    expect(resolveOpenAiChatGptAccessToken).not.toHaveBeenCalled();
  });

  it('builds no provider without the deployment partner key', () => {
    expect(buildOpenAiChatGptProvider('', DELEGATED_TOKEN, 'gpt-5-nano')).toBeNull();
  });

  it('returns no provider for an ineligible request without reading the connection', async () => {
    await expect(
      checkOpenAiChatGptByok(routingInput({ request: chatCompletionsRequest('openai/gpt-5-nano') }))
    ).resolves.toBeNull();
    expect(readOpenAiChatGptStoredConnection).not.toHaveBeenCalled();
    expect(resolveOpenAiChatGptAccessToken).not.toHaveBeenCalled();
  });

  it('returns no provider for an anonymous caller', async () => {
    await expect(checkOpenAiChatGptByok(routingInput({ userId: null }))).resolves.toBeNull();
    expect(resolveOpenAiChatGptAccessToken).not.toHaveBeenCalled();
  });

  // The former `isOpenAiChatGptEligible` pre-flight lived here; these cases
  // keep its coverage on the live candidate walk it duplicated, so there is
  // one answer to "would this request take the delegated route".

  it('builds the provider for a responses request for a prefixed OpenAI model', async () => {
    await expect(checkOpenAiChatGptByok(routingInput())).resolves.toMatchObject({
      kind: 'provider',
    });
    expect(readOpenAiChatGptStoredConnection).toHaveBeenCalledWith(USER_OWNER);
  });

  it('reads the organization connection for an organization request and never the personal one', async () => {
    await expect(
      checkOpenAiChatGptByok(routingInput({ organizationId: ORG_ID }))
    ).resolves.toMatchObject({ kind: 'provider' });
    expect(readOpenAiChatGptStoredConnection).toHaveBeenCalledWith(ORG_OWNER);
    expect(readOpenAiChatGptStoredConnection).not.toHaveBeenCalledWith(USER_OWNER);
  });

  it('matches and strips the model id case-insensitively, ignoring surrounding whitespace', async () => {
    await expect(
      checkOpenAiChatGptByok(routingInput({ requestedModel: '  OpenAI/gpt-5-nano  ' }))
    ).resolves.toMatchObject({ kind: 'provider' });
  });

  it.each([
    {
      label: 'a gpt-oss open-weight model',
      overrides: {
        request: responsesRequest('openai/gpt-oss-20b'),
        requestedModel: 'openai/gpt-oss-20b',
      },
    },
    {
      label: 'a non-OpenAI model',
      overrides: {
        request: responsesRequest('anthropic/claude-sonnet-5'),
        requestedModel: 'anthropic/claude-sonnet-5',
      },
    },
  ] satisfies Array<{ label: string; overrides: Partial<OpenAiChatGptRoutingInput> }>)(
    'serves no provider for $label',
    async ({ overrides }) => {
      await expect(checkOpenAiChatGptByok(routingInput(overrides))).resolves.toBeNull();
    }
  );

  it('is not eligible when the project does not serve the model', async () => {
    jest.mocked(isOpenAiModelServed).mockResolvedValue(false);

    await expect(checkOpenAiChatGptByok(routingInput())).resolves.toBeNull();
    expect(isOpenAiModelServed).toHaveBeenCalledWith('gpt-5-nano');
  });

  it('keeps a `-pro` reasoning-mode slug off the delegated route', async () => {
    // `pro` is a reasoning mode on the base model, not an API model id, so the
    // project does not serve `gpt-5.6-luna-pro`.
    jest.mocked(isOpenAiModelServed).mockResolvedValue(false);

    await expect(
      checkOpenAiChatGptByok(
        routingInput({
          request: responsesRequest('openai/gpt-5.6-luna-pro'),
          requestedModel: 'openai/gpt-5.6-luna-pro',
        })
      )
    ).resolves.toBeNull();
    expect(isOpenAiModelServed).toHaveBeenCalledWith('gpt-5.6-luna-pro');
  });

  it('is not eligible when no connection is stored', async () => {
    jest.mocked(readOpenAiChatGptStoredConnection).mockResolvedValue(NO_CONNECTION);

    await expect(checkOpenAiChatGptByok(routingInput())).resolves.toBeNull();
  });

  it('is not eligible when the connection is disabled after a failed refresh', async () => {
    jest.mocked(readOpenAiChatGptStoredConnection).mockResolvedValue(
      storedConnection({
        connection: { ...connectedConnection(), status: 'error', error_message: 'expired' },
        isEnabled: false,
      })
    );

    await expect(checkOpenAiChatGptByok(routingInput())).resolves.toBeNull();
  });

  it('is not eligible when the row is disabled while the payload still says connected', async () => {
    jest
      .mocked(readOpenAiChatGptStoredConnection)
      .mockResolvedValue(storedConnection({ isEnabled: false }));

    await expect(checkOpenAiChatGptByok(routingInput())).resolves.toBeNull();
  });

  describe('when the KMS service cannot open the stored payload', () => {
    const kmsFailure = {
      error: new Error('BYOK KMS /decrypt failed: stored-refresh-token'),
      retryable: true,
    };

    function unreadable(
      overrides: Partial<{ isEnabled: boolean; createdBy: string }> = {}
    ): OpenAiChatGptStoredConnectionRead {
      const { isEnabled = true, createdBy = CONNECTOR_ID } = overrides;
      return isEnabled ? { kind: 'unreadable', createdBy, failure: kmsFailure } : NO_CONNECTION;
    }

    async function withLoggedErrors<T>(run: () => Promise<T>): Promise<[T, string]> {
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const result = await run();
        return [result, JSON.stringify(errorSpy.mock.calls)];
      } finally {
        errorSpy.mockRestore();
      }
    }

    it('fails the request instead of moving it to another billing path, without refreshing', async () => {
      jest.mocked(readOpenAiChatGptStoredConnection).mockResolvedValue(unreadable());

      const [result] = await withLoggedErrors(() => checkOpenAiChatGptByok(routingInput()));

      expect(result).toEqual({ kind: 'credential-unavailable', failure: kmsFailure });
      expect(resolveOpenAiChatGptAccessToken).not.toHaveBeenCalled();
    });

    it('refuses an unsupported API the same way instead of leaving it to Kilo credits', async () => {
      jest.mocked(readOpenAiChatGptStoredConnection).mockResolvedValue(unreadable());

      const [result] = await withLoggedErrors(() =>
        checkOpenAiChatGptUnsupportedApi(
          routingInput({ request: chatCompletionsRequest(REQUESTED_MODEL) })
        )
      );

      expect(result).toEqual({ kind: 'credential-unavailable', failure: kmsFailure });
    });

    it('keeps the ordinary route for a disabled row it cannot open', async () => {
      jest
        .mocked(readOpenAiChatGptStoredConnection)
        .mockResolvedValue(unreadable({ isEnabled: false }));

      await expect(checkOpenAiChatGptByok(routingInput())).resolves.toBeNull();
      await expect(
        checkOpenAiChatGptUnsupportedApi(
          routingInput({ request: chatCompletionsRequest(REQUESTED_MODEL) })
        )
      ).resolves.toBeNull();
    });

    it('keeps the ordinary route for an ineligible request without reading the row', async () => {
      jest.mocked(readOpenAiChatGptStoredConnection).mockResolvedValue(unreadable());

      await expect(
        checkOpenAiChatGptByok(routingInput({ request: chatCompletionsRequest(REQUESTED_MODEL) }))
      ).resolves.toBeNull();
      expect(readOpenAiChatGptStoredConnection).not.toHaveBeenCalled();
    });

    it('skips a shared row it cannot open when its connector is gone, and serves the member', async () => {
      jest
        .mocked(readOpenAiChatGptStoredConnection)
        .mockImplementation(async owner =>
          owner.scope === 'shared_services' ? unreadable() : storedConnection()
        );
      jest.mocked(openAiChatGptConnectorGone).mockResolvedValue(true);

      const result = await checkOpenAiChatGptByok(
        routingInput({ organizationId: ORG_ID, botId: 'reviewer' })
      );

      expect(result?.kind).toBe('provider');
      expect(resolveOpenAiChatGptAccessToken).toHaveBeenCalledWith(ORG_OWNER);
    });

    it('fails when the token refresh cannot open or reseal the connection', async () => {
      jest
        .mocked(resolveOpenAiChatGptAccessToken)
        .mockResolvedValue({ kind: 'credential_unavailable', failure: kmsFailure });

      await expect(checkOpenAiChatGptByok(routingInput())).resolves.toEqual({
        kind: 'credential-unavailable',
        failure: kmsFailure,
      });
    });

    it('logs only the error name and the owner, never the message', async () => {
      jest.mocked(readOpenAiChatGptStoredConnection).mockResolvedValue(unreadable());

      const [, logged] = await withLoggedErrors(() => checkOpenAiChatGptByok(routingInput()));

      // The name of the underlying KMS failure, never its message.
      expect(logged).toContain('"Error"');
      expect(logged).toContain(`${USER_ID}:personal`);
      expect(logged).not.toContain('stored-refresh-token');
      expect(logged).not.toContain('/decrypt');
    });

    it('still fails the request when the database read fails, instead of changing who pays', async () => {
      const databaseFailure = new Error('connection timeout');
      jest.mocked(readOpenAiChatGptStoredConnection).mockRejectedValue(databaseFailure);

      await expect(checkOpenAiChatGptByok(routingInput())).rejects.toBe(databaseFailure);
      expect(resolveOpenAiChatGptAccessToken).not.toHaveBeenCalled();
    });

    it('offers no model set', async () => {
      jest.mocked(readOpenAiChatGptStoredConnection).mockResolvedValue(unreadable());

      const [modelIds] = await withLoggedErrors(() =>
        getOpenAiChatGptByokModelIds(USER_OWNER, [REQUESTED_MODEL])
      );

      expect(modelIds).toBeNull();
    });

    it('keeps its models as candidates for routing to refuse, but never tags them', async () => {
      jest.mocked(readOpenAiChatGptStoredConnection).mockResolvedValue(unreadable());

      const [candidates] = await withLoggedErrors(() =>
        getOpenAiChatGptByokModelIds(USER_OWNER, [REQUESTED_MODEL, 'anthropic/claude-sonnet-5'], {
          takesUnreadable: true,
        })
      );
      expect(candidates).toEqual(new Set([REQUESTED_MODEL]));

      jest
        .mocked(readOpenAiChatGptStoredConnection)
        .mockResolvedValue(unreadable({ isEnabled: false }));
      await expect(
        getOpenAiChatGptByokModelIds(USER_OWNER, [REQUESTED_MODEL], { takesUnreadable: true })
      ).resolves.toBeNull();
    });
  });
});

describe('delegated request normalization', () => {
  async function normalize(fields: Record<string, unknown>) {
    const provider = await buildProviderForTest(
      typeof fields.model === 'string' ? fields.model : REQUESTED_MODEL
    );
    const body = { model: REQUESTED_MODEL, input: 'hello', ...fields } as GatewayResponsesRequest;
    await transformResponsesRequest(provider, body);
    return body;
  }

  it('does not transform another API kind', async () => {
    const provider = await buildProviderForTest();
    const request = chatCompletionsRequest(REQUESTED_MODEL);
    const original = structuredClone(request);
    const extraHeaders = {};

    await provider.transformRequest({
      provider,
      model: REQUESTED_MODEL,
      request,
      extraHeaders,
      originalHeaders: EmptyFraudDetectionHeaders,
      userByok: null,
      kilo_user_id: USER_ID,
      organization_id: null,
      session_id: null,
    });

    expect(request).toEqual(original);
    expect(extraHeaders).toEqual({});
    expect(logExceptInTest).not.toHaveBeenCalled();
  });

  it('removes only stream_options.include_usage', async () => {
    const body = await normalize({
      stream_options: { include_usage: true, include_obfuscation: false, future_option: true },
    });

    expect(body.stream_options).toEqual({ include_obfuscation: false, future_option: true });
  });

  it.each([true, false])(
    'removes stream_options when include_usage=%s was its only key',
    async includeUsage => {
      const body = await normalize({ stream_options: { include_usage: includeUsage } });

      expect(body).not.toHaveProperty('stream_options');
    }
  );

  it.each([undefined, null, {}, { include_obfuscation: true }])(
    'preserves stream_options without include_usage: %p',
    async streamOptions => {
      const body = await normalize({ stream_options: streamOptions });

      expect(body.stream_options).toEqual(streamOptions);
    }
  );

  it('maps ultra effort to the documented gpt-6.1-sol maximum and preserves other reasoning fields', async () => {
    const body = await normalize({
      model: 'openai/gpt-6.1-sol',
      reasoning: { effort: 'ultra', summary: 'auto' },
    });

    expect(body.reasoning).toEqual({ effort: 'max', summary: 'auto' });
  });

  it.each(['openai/gpt-5-nano', 'openai/future-model'])(
    'does not invent an ultra replacement for %s',
    async model => {
      const body = await normalize({ model, reasoning: { effort: 'ultra', summary: 'auto' } });

      expect(body.reasoning).toEqual({ summary: 'auto' });
    }
  );

  it('normalizes a promoted ultra update before sending it upstream', async () => {
    const message = { role: 'user', content: 'Continue.' };
    const body = await normalize({
      model: 'openai/gpt-6.1-sol',
      input: [{ type: 'configuration_update', reasoning: { effort: 'ultra' } }, message],
      reasoning: { effort: 'medium', summary: 'auto' },
    });

    expect(body.reasoning).toEqual({ effort: 'max', summary: 'auto' });
    expect(body.input).toEqual([message]);
  });

  it.each(['unknown', '', null, 42, {}, false])('drops unknown effort %p only', async effort => {
    const body = await normalize({ reasoning: { effort, summary: 'auto' } });

    expect(body.reasoning).toEqual({ summary: 'auto' });
  });

  it.each(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])(
    'preserves valid effort %s',
    async effort => {
      const body = await normalize({ reasoning: { effort, summary: 'auto' } });

      expect(body.reasoning).toEqual({ effort, summary: 'auto' });
    }
  );

  it('does not add an absent effort', async () => {
    const body = await normalize({ reasoning: { summary: 'auto' } });

    expect(body.reasoning).toEqual({ summary: 'auto' });
  });

  it('preserves string input and string items without reordering or dropping items', async () => {
    expect((await normalize({ input: 'unchanged' })).input).toBe('unchanged');
    const input = ['unchanged', { type: 'future_item', content: 'private content' }, null, 42];

    expect((await normalize({ input })).input).toEqual(input);
  });

  it.each([
    { item: { type: 'reasoning', encrypted_content: 'opaque' }, added: true },
    { item: { type: 'reasoning', encrypted_content: '' }, added: true },
    { item: { type: 'reasoning' }, added: false },
    { item: { type: 'reasoning', encrypted_content: 'opaque', summary: [] }, added: false },
    { item: { type: 'reasoning', encrypted_content: 'opaque', summary: null }, added: false },
    {
      item: {
        type: 'reasoning',
        encrypted_content: 'opaque',
        summary: [{ type: 'summary_text', text: 'private' }],
      },
      added: false,
    },
    { item: { type: 'message', encrypted_content: 'opaque' }, added: false },
  ])('adds summary only for encrypted reasoning without summary: %j', async ({ item, added }) => {
    const original = structuredClone(item);
    const body = await normalize({ input: [item] });

    expect(body.input).toEqual([added ? { ...original, summary: [] } : original]);
  });

  const namespace = (name: string, toolName = 'read', toolType = 'function') => ({
    type: 'namespace',
    name,
    tools: [{ type: toolType, name: toolName, parameters: {}, strict: false }],
  });

  it.each([
    ['function_call', 'function'],
    ['custom_tool_call', 'custom'],
  ])('adds the only matching namespace for %s', async (type, toolType) => {
    const body = await normalize({
      input: [{ type, name: 'read', call_id: 'short' }],
      tools: [namespace('files', 'read', toolType), namespace('other', 'write', toolType)],
    });

    expect(body.input).toEqual([{ type, name: 'read', call_id: 'short', namespace: 'files' }]);
  });

  it.each([
    ['function_call', 'custom'],
    ['custom_tool_call', 'function'],
  ])('does not match %s to a nested %s tool', async (type, toolType) => {
    const input = [{ type, name: 'read', call_id: 'short' }];
    const original = structuredClone(input);

    expect(
      (await normalize({ input, tools: [namespace('files', 'read', toolType)] })).input
    ).toEqual(original);
  });

  it.each([
    ['function_call', 'function'],
    ['custom_tool_call', 'custom'],
  ])('does not namespace %s when a same-named top-level tool exists', async (type, toolType) => {
    const input = [{ type, name: 'read', call_id: 'short' }];
    const original = structuredClone(input);
    const tools = [namespace('files', 'read', toolType), { type: toolType, name: 'read' }];

    expect((await normalize({ input, tools })).input).toEqual(original);
  });

  it('ignores namespaces containing only a different tool type', async () => {
    const body = await normalize({
      input: [{ type: 'function_call', name: 'read', call_id: 'short' }],
      tools: [namespace('files'), namespace('custom', 'read', 'custom')],
    });

    expect(body.input).toEqual([
      { type: 'function_call', name: 'read', call_id: 'short', namespace: 'files' },
    ]);
  });

  it.each([
    undefined,
    [],
    [namespace('files', 'write')],
    [namespace('files'), namespace('other')],
    [{ type: 'function', name: 'read', parameters: {}, strict: false }],
    [null, { type: 'namespace', name: 'files', tools: null }],
  ])('does not guess a namespace from %j', async tools => {
    const input = [{ type: 'function_call', name: 'read', call_id: 'short' }];
    const original = structuredClone(input);

    expect((await normalize({ input, tools })).input).toEqual(original);
  });

  it('preserves explicit namespaces and does not namespace output items', async () => {
    const input = [
      { type: 'function_call', name: 'read', namespace: 'explicit' },
      { type: 'custom_tool_call', name: 'read', namespace: 'explicit' },
      { type: 'function_call_output', name: 'read' },
      { type: 'custom_tool_call_output', name: 'read' },
    ];
    const original = structuredClone(input);

    expect((await normalize({ input, tools: [namespace('files')] })).input).toEqual(original);
  });

  it('leaves items unchanged for a large tool tree with unmatched calls', async () => {
    const tools = Array.from({ length: 200 }, (_unused, namespaceIndex) => ({
      type: 'namespace',
      name: `namespace_${namespaceIndex}`,
      tools: Array.from({ length: 20 }, (_other, toolIndex) => ({
        type: toolIndex % 2 === 0 ? 'function' : 'custom',
        name: `tool_${namespaceIndex}_${toolIndex}`,
        parameters: {},
        strict: false,
      })),
    }));
    const input = [
      ...Array.from({ length: 500 }, (_unused, index) => ({
        type: 'function_call',
        name: `missing_function_${index}`,
        call_id: `call_function_${index}`,
        arguments: '{}',
      })),
      ...Array.from({ length: 500 }, (_unused, index) => ({
        type: 'custom_tool_call',
        name: `missing_custom_${index}`,
        call_id: `call_custom_${index}`,
        input: '{}',
      })),
    ];
    const original = structuredClone(input);

    expect((await normalize({ input, tools })).input).toEqual(original);
  });

  it('does not add a namespace when two entries share the name and the nested tool', async () => {
    const input = [{ type: 'function_call', name: 'read', call_id: 'short' }];
    const original = structuredClone(input);
    const tools = [namespace('files'), namespace('files')];

    expect((await normalize({ input, tools })).input).toEqual(original);
  });

  it('adds the namespace when one entry repeats the nested tool name', async () => {
    const body = await normalize({
      input: [{ type: 'function_call', name: 'read', call_id: 'short' }],
      tools: [
        {
          type: 'namespace',
          name: 'files',
          tools: [
            { type: 'function', name: 'read', parameters: {}, strict: false },
            { type: 'function', name: 'read', parameters: {}, strict: false },
          ],
        },
      ],
    });

    expect(body.input).toEqual([
      { type: 'function_call', name: 'read', call_id: 'short', namespace: 'files' },
    ]);
  });

  it('does not add a namespace when a same-named tool of another top-level type exists', async () => {
    const input = [{ type: 'function_call', name: 'read', call_id: 'short' }];
    const original = structuredClone(input);
    const tools = [namespace('files'), { type: 'web_search', name: 'read' }];

    expect((await normalize({ input, tools })).input).toEqual(original);
  });

  it('is deterministic and leaves a normalized body unchanged on its second pass', async () => {
    const fields = {
      model: 'openai/gpt-6.1-sol',
      stream_options: { include_usage: true, include_obfuscation: false },
      reasoning: { effort: 'ultra', summary: 'auto' },
      input: [
        'unchanged',
        { type: 'reasoning', encrypted_content: 'opaque' },
        { type: 'function_call', name: 'read', call_id: 'call_1', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'private output' },
      ],
      tools: [namespace('files')],
    };
    const body = await normalize(structuredClone(fields));
    const firstPass = JSON.stringify(body);
    expect(JSON.stringify(await normalize(structuredClone(fields)))).toBe(firstPass);
    jest.mocked(logExceptInTest).mockClear();

    await transformResponsesRequest(await buildProviderForTest('openai/gpt-6.1-sol'), body);

    expect(JSON.stringify(body)).toBe(firstPass);
    expect(logExceptInTest).not.toHaveBeenCalled();
  });

  it('logs one structured line with model and normalization names only', async () => {
    await normalize({
      model: 'openai/gpt-6.1-sol',
      input: [
        { type: 'reasoning', encrypted_content: 'private encrypted content' },
        {
          type: 'function_call',
          name: 'read',
          call_id: 'private-id',
          arguments: 'private arguments',
        },
        {
          type: 'function_call_output',
          call_id: 'private-id',
          output: 'private output',
        },
      ],
      tools: [namespace('files')],
      reasoning: { effort: 'ultra' },
      stream_options: { include_usage: true },
    });

    expect(logExceptInTest).toHaveBeenCalledTimes(1);
    expect(logExceptInTest).toHaveBeenCalledWith(
      JSON.stringify({
        type: 'openai_chatgpt_request_normalized',
        model: 'gpt-6.1-sol',
        normalizations: [
          'model_prefix_removed',
          'store_disabled',
          'stream_options_include_usage_removed',
          'reasoning_summary_added',
          'tool_namespace_added',
          'reasoning_effort_ultra_to_max',
          'traceability_metadata_added',
        ],
      })
    );
    expect(JSON.stringify(jest.mocked(logExceptInTest).mock.calls)).not.toMatch(
      /private|partner-project-key|delegated-access-token/
    );
  });
});

describe('OPENAI_CHATGPT_API_URL', () => {
  const originalApiUrl = process.env.OPENAI_CHATGPT_API_URL;

  afterAll(() => {
    if (originalApiUrl === undefined) {
      delete process.env.OPENAI_CHATGPT_API_URL;
    } else {
      process.env.OPENAI_CHATGPT_API_URL = originalApiUrl;
    }
  });

  function loadApiUrl(): string {
    let apiUrl = '';
    jest.isolateModules(() => {
      apiUrl = (jest.requireActual('./upstream') as { OPENAI_CHATGPT_API_URL: string })
        .OPENAI_CHATGPT_API_URL;
    });
    return apiUrl;
  }

  it('defaults to the production upstream', () => {
    delete process.env.OPENAI_CHATGPT_API_URL;

    expect(loadApiUrl()).toBe('https://api.openai.com/v1');
  });

  it('follows the environment override, like the OIDC endpoints', () => {
    process.env.OPENAI_CHATGPT_API_URL = ' http://localhost:8099/v1/ ';

    expect(loadApiUrl()).toBe('http://localhost:8099/v1');
  });
});

describe('shared-services routing', () => {
  const SHARED_OWNER: OpenAiChatGptOwner = { organizationId: ORG_ID, scope: 'shared_services' };

  it('serves a service request from the organization shared-services connection', async () => {
    const result = await checkOpenAiChatGptByok(
      routingInput({ organizationId: ORG_ID, botId: 'reviewer' })
    );

    expect(result?.kind).toBe('provider');
    expect(readOpenAiChatGptStoredConnection).toHaveBeenCalledWith(SHARED_OWNER);
    expect(resolveOpenAiChatGptAccessToken).toHaveBeenCalledWith(SHARED_OWNER);
  });

  it('returns no provider before consulting the shared connection without the deployment partner key', async () => {
    process.env.OPENAI_CHATGPT_API_KEY = '';

    await expect(
      checkOpenAiChatGptByok(routingInput({ organizationId: ORG_ID, botId: 'reviewer' }))
    ).resolves.toBeNull();
    expect(readOpenAiChatGptStoredConnection).not.toHaveBeenCalled();
    expect(resolveOpenAiChatGptAccessToken).not.toHaveBeenCalled();
  });

  it('falls back to the caller own connection when the organization has no shared connection', async () => {
    jest
      .mocked(readOpenAiChatGptStoredConnection)
      .mockImplementation(async owner =>
        owner.scope === 'shared_services' ? NO_CONNECTION : storedConnection()
      );

    const result = await checkOpenAiChatGptByok(
      routingInput({ organizationId: ORG_ID, botId: 'reviewer' })
    );

    expect(result?.kind).toBe('provider');
    expect(readOpenAiChatGptStoredConnection).toHaveBeenCalledWith(SHARED_OWNER);
    expect(readOpenAiChatGptStoredConnection).toHaveBeenCalledWith(ORG_OWNER);
    expect(resolveOpenAiChatGptAccessToken).toHaveBeenCalledWith(ORG_OWNER);
  });

  it('falls back to the caller own connection when the shared connection is disabled', async () => {
    jest
      .mocked(readOpenAiChatGptStoredConnection)
      .mockImplementation(async owner =>
        owner.scope === 'shared_services'
          ? storedConnection({ isEnabled: false })
          : storedConnection()
      );

    const result = await checkOpenAiChatGptByok(
      routingInput({ organizationId: ORG_ID, botId: 'reviewer' })
    );

    expect(result?.kind).toBe('provider');
    expect(resolveOpenAiChatGptAccessToken).toHaveBeenCalledWith(ORG_OWNER);
  });

  it('fails readably when the shared connection credential is terminally dead', async () => {
    jest
      .mocked(resolveOpenAiChatGptAccessToken)
      .mockResolvedValue({ kind: 'terminal' } as Awaited<
        ReturnType<typeof resolveOpenAiChatGptAccessToken>
      >);

    await expect(
      checkOpenAiChatGptByok(routingInput({ organizationId: ORG_ID, botId: 'reviewer' }))
    ).resolves.toEqual({
      kind: 'reconnect',
      message: 'Your ChatGPT connection has expired. Reconnect to continue.',
    });
    expect(resolveOpenAiChatGptAccessToken).toHaveBeenCalledWith(SHARED_OWNER);
  });

  it('keeps a member request on the member connection', async () => {
    const result = await checkOpenAiChatGptByok(routingInput({ organizationId: ORG_ID }));

    expect(result?.kind).toBe('provider');
    expect(readOpenAiChatGptStoredConnection).toHaveBeenCalledWith(ORG_OWNER);
    expect(readOpenAiChatGptStoredConnection).not.toHaveBeenCalledWith(SHARED_OWNER);
  });

  it('ignores a bot id without an organization', async () => {
    const result = await checkOpenAiChatGptByok(routingInput({ botId: 'reviewer' }));

    expect(result?.kind).toBe('provider');
    expect(readOpenAiChatGptStoredConnection).toHaveBeenCalledWith(USER_OWNER);
  });

  it('falls back to the caller own connection when the shared connection connector is gone', async () => {
    jest
      .mocked(readOpenAiChatGptStoredConnection)
      .mockImplementation(async owner =>
        owner.scope === 'shared_services'
          ? storedConnection({ createdBy: 'gone-connector' })
          : storedConnection({ createdBy: USER_ID })
      );
    jest.mocked(openAiChatGptConnectorGone).mockResolvedValue(true);

    const result = await checkOpenAiChatGptByok(
      routingInput({ organizationId: ORG_ID, botId: 'reviewer' })
    );

    expect(result?.kind).toBe('provider');
    expect(openAiChatGptConnectorGone).toHaveBeenCalledWith(
      expect.objectContaining({ createdBy: 'gone-connector' })
    );
    expect(resolveOpenAiChatGptAccessToken).toHaveBeenCalledWith(ORG_OWNER);
    expect(resolveOpenAiChatGptAccessToken).not.toHaveBeenCalledWith(SHARED_OWNER);
  });

  it('does not serve the organization when the shared connector is gone and the caller has no own connection', async () => {
    jest
      .mocked(readOpenAiChatGptStoredConnection)
      .mockImplementation(async owner =>
        owner.scope === 'shared_services' ? storedConnection() : NO_CONNECTION
      );
    jest.mocked(openAiChatGptConnectorGone).mockResolvedValue(true);

    await expect(
      checkOpenAiChatGptByok(routingInput({ organizationId: ORG_ID, botId: 'reviewer' }))
    ).resolves.toBeNull();
  });

  it('serves the organization shared connection while its connector resolves', async () => {
    jest.mocked(openAiChatGptConnectorGone).mockResolvedValue(false);

    const result = await checkOpenAiChatGptByok(
      routingInput({ organizationId: ORG_ID, botId: 'reviewer' })
    );

    expect(result?.kind).toBe('provider');
    expect(resolveOpenAiChatGptAccessToken).toHaveBeenCalledWith(SHARED_OWNER);
  });

  it('never consults the connector for a member request', async () => {
    const result = await checkOpenAiChatGptByok(routingInput({ organizationId: ORG_ID }));

    expect(result?.kind).toBe('provider');
    expect(openAiChatGptConnectorGone).not.toHaveBeenCalled();
  });

  it('reports a gone shared connector once per organization and connector in the window', async () => {
    function sharedConnectorGone(createdBy: string) {
      jest
        .mocked(readOpenAiChatGptStoredConnection)
        .mockImplementation(async owner =>
          owner.scope === 'shared_services' ? storedConnection({ createdBy }) : NO_CONNECTION
        );
      jest.mocked(openAiChatGptConnectorGone).mockResolvedValue(true);
    }

    function goneLines() {
      return jest
        .mocked(logExceptInTest)
        .mock.calls.map(([line]) => String(line))
        .filter(line => line.includes('openai_chatgpt_shared_connector_gone'));
    }

    const input = routingInput({ organizationId: ORG_ID, botId: 'reviewer' });
    const expectedLine = JSON.stringify({
      type: 'openai_chatgpt_shared_connector_gone',
      organizationId: ORG_ID,
      connectorId: 'gone-connector',
    });
    const otherConnectorLine = JSON.stringify({
      type: 'openai_chatgpt_shared_connector_gone',
      organizationId: ORG_ID,
      connectorId: 'other-connector',
    });

    sharedConnectorGone('gone-connector');
    await expect(checkOpenAiChatGptByok(input)).resolves.toBeNull();
    await expect(checkOpenAiChatGptByok(input)).resolves.toBeNull();
    expect(goneLines()).toEqual([expectedLine]);

    // A different connector on the same organization is a separate report.
    sharedConnectorGone('other-connector');
    await checkOpenAiChatGptByok(input);
    expect(goneLines()).toEqual([expectedLine, otherConnectorLine]);

    // Once the window is cleared, the same connector reports again.
    resetReportWindowsForTest();
    sharedConnectorGone('gone-connector');
    await checkOpenAiChatGptByok(input);
    expect(goneLines()).toEqual([expectedLine, otherConnectorLine, expectedLine]);
  });
});

describe('checkOpenAiChatGptUnsupportedApi', () => {
  const SHARED_OWNER: OpenAiChatGptOwner = { organizationId: ORG_ID, scope: 'shared_services' };
  const chatInput = (overrides: Partial<OpenAiChatGptRoutingInput> = {}) =>
    routingInput({ request: chatCompletionsRequest(REQUESTED_MODEL), ...overrides });

  it('refuses a Chat Completions request the connection would serve over Responses, without refreshing', async () => {
    await expect(checkOpenAiChatGptUnsupportedApi(chatInput())).resolves.toEqual({
      kind: 'unsupported-api-kind',
      supportedApiKinds: ['responses'],
      message: `A connected ChatGPT subscription pays for requests to ${REQUESTED_MODEL}, and it serves them only through the Responses API (/responses). This request used the Chat Completions API (/chat/completions), so it was refused rather than run on Kilo credits. Send it with the Responses API (/responses). Manage the ChatGPT connection at ${APP_URL}/byok.`,
    });
    expect(readOpenAiChatGptStoredConnection).toHaveBeenCalledWith(USER_OWNER);
    expect(resolveOpenAiChatGptAccessToken).not.toHaveBeenCalled();
  });

  it('refuses a Messages request for an eligible OpenAI model', async () => {
    const result = await checkOpenAiChatGptUnsupportedApi(
      routingInput({
        request: {
          kind: 'messages',
          body: { model: REQUESTED_MODEL, max_tokens: 20, messages: [] },
        } as GatewayRequest,
      })
    );
    expect(result).toMatchObject({
      kind: 'unsupported-api-kind',
      supportedApiKinds: ['responses'],
    });
    if (result?.kind !== 'unsupported-api-kind') throw new Error('expected a refusal');
    expect(result.message).toContain('Anthropic Messages API (/messages)');
  });

  it('refuses for a latest alias whose target the connection serves', async () => {
    await expect(
      checkOpenAiChatGptUnsupportedApi(
        chatInput({
          request: chatCompletionsRequest('~openai/gpt-luna-latest'),
          requestedModel: '~openai/gpt-luna-latest',
        })
      )
    ).resolves.toMatchObject({ kind: 'unsupported-api-kind' });
    expect(isOpenAiModelServed).toHaveBeenCalledWith('gpt-5.6-luna');
  });

  it('refuses even when the stored credential would fail to refresh', async () => {
    jest.mocked(resolveOpenAiChatGptAccessToken).mockResolvedValue({ kind: 'terminal' });

    await expect(checkOpenAiChatGptUnsupportedApi(chatInput())).resolves.toMatchObject({
      kind: 'unsupported-api-kind',
    });
    expect(resolveOpenAiChatGptAccessToken).not.toHaveBeenCalled();
  });

  it('never refuses a Responses request, which the connection serves', async () => {
    await expect(checkOpenAiChatGptUnsupportedApi(routingInput())).resolves.toBeNull();
    expect(readOpenAiChatGptStoredConnection).not.toHaveBeenCalled();
  });

  it.each([
    ['a gpt-oss model', 'openai/gpt-oss-120b'],
    ['a gpt-oss alias', '~openai/gpt-oss-latest'],
    ['a non-OpenAI model', 'anthropic/claude-sonnet-5'],
  ])('leaves %s on its existing route without reading the connection', async (_name, model) => {
    await expect(
      checkOpenAiChatGptUnsupportedApi(
        chatInput({ request: chatCompletionsRequest(model), requestedModel: model })
      )
    ).resolves.toBeNull();
    expect(readOpenAiChatGptStoredConnection).not.toHaveBeenCalled();
  });

  it('never reads the partner key for a model or caller no connection could serve', async () => {
    jest.mocked(readOpenAiChatGptPartnerKey).mockClear();
    for (const input of [
      chatInput({
        request: chatCompletionsRequest('anthropic/claude-sonnet-5'),
        requestedModel: 'anthropic/claude-sonnet-5',
      }),
      chatInput({ userId: null }),
    ]) {
      await expect(checkOpenAiChatGptUnsupportedApi(input)).resolves.toBeNull();
    }
    expect(readOpenAiChatGptPartnerKey).not.toHaveBeenCalled();
  });

  it('leaves a model the project does not serve on its existing route', async () => {
    jest.mocked(isOpenAiModelServed).mockResolvedValue(false);

    await expect(checkOpenAiChatGptUnsupportedApi(chatInput())).resolves.toBeNull();
    expect(readOpenAiChatGptStoredConnection).not.toHaveBeenCalled();
  });

  it('leaves the request on its existing route without the deployment partner key', async () => {
    process.env.OPENAI_CHATGPT_API_KEY = '';

    await expect(checkOpenAiChatGptUnsupportedApi(chatInput())).resolves.toBeNull();
    expect(readOpenAiChatGptStoredConnection).not.toHaveBeenCalled();
  });

  it.each([
    ['no stored connection', NO_CONNECTION],
    ['a disabled connection', storedConnection({ isEnabled: false })],
    [
      'a connection marked as failed',
      storedConnection({ connection: { ...connectedConnection(), status: 'error' } }),
    ],
  ] as const)('leaves the request on its existing route with %s', async (_name, stored) => {
    jest.mocked(readOpenAiChatGptStoredConnection).mockResolvedValue(stored);

    await expect(checkOpenAiChatGptUnsupportedApi(chatInput())).resolves.toBeNull();
  });

  it('leaves an anonymous caller on its existing route', async () => {
    await expect(checkOpenAiChatGptUnsupportedApi(chatInput({ userId: null }))).resolves.toBeNull();
    expect(readOpenAiChatGptStoredConnection).not.toHaveBeenCalled();
  });

  it('reads only the member connection for an organization member request', async () => {
    jest
      .mocked(readOpenAiChatGptStoredConnection)
      .mockImplementation(async owner =>
        'kiloUserId' in owner && owner.organizationId === null ? storedConnection() : NO_CONNECTION
      );

    // The member's personal connection never takes the organization's requests.
    await expect(
      checkOpenAiChatGptUnsupportedApi(chatInput({ organizationId: ORG_ID }))
    ).resolves.toBeNull();
    expect(readOpenAiChatGptStoredConnection).toHaveBeenCalledWith(ORG_OWNER);
    expect(readOpenAiChatGptStoredConnection).not.toHaveBeenCalledWith(USER_OWNER);
    expect(readOpenAiChatGptStoredConnection).not.toHaveBeenCalledWith(SHARED_OWNER);
  });

  it('refuses a service request the organization shared-services connection would serve', async () => {
    jest
      .mocked(readOpenAiChatGptStoredConnection)
      .mockImplementation(async owner =>
        owner.scope === 'shared_services' ? storedConnection() : NO_CONNECTION
      );

    await expect(
      checkOpenAiChatGptUnsupportedApi(chatInput({ organizationId: ORG_ID, botId: 'reviewer' }))
    ).resolves.toMatchObject({ kind: 'unsupported-api-kind' });
    expect(readOpenAiChatGptStoredConnection).toHaveBeenCalledWith(SHARED_OWNER);
    expect(resolveOpenAiChatGptAccessToken).not.toHaveBeenCalled();
  });

  it('falls back to the caller own connection when the shared connector is gone', async () => {
    jest
      .mocked(readOpenAiChatGptStoredConnection)
      .mockImplementation(async owner =>
        owner.scope === 'shared_services' ? storedConnection() : NO_CONNECTION
      );
    jest.mocked(openAiChatGptConnectorGone).mockResolvedValue(true);

    await expect(
      checkOpenAiChatGptUnsupportedApi(chatInput({ organizationId: ORG_ID, botId: 'reviewer' }))
    ).resolves.toBeNull();
    expect(readOpenAiChatGptStoredConnection).toHaveBeenCalledWith(ORG_OWNER);
  });
});
