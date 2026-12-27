import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModel } from 'ai';
import { z } from 'zod';
import { logger } from './logger.js';

const CATALOG_TIMEOUT_MS = 10_000;
const CATALOG_ATTEMPTS = 2;
const MAX_MESSAGES_OUTPUT_TOKENS = 16_000;

const CatalogSchema = z.object({ data: z.array(z.looseObject({ id: z.string() })) });

const CatalogModelSchema = z.object({
  opencode: z
    .object({ ai_sdk_provider: z.string().nullish().catch(undefined) })
    .nullish()
    .catch(undefined),
  top_provider: z
    .object({ max_completion_tokens: z.number().int().positive().nullish().catch(undefined) })
    .nullish()
    .catch(undefined),
});

type CatalogModel = z.infer<typeof CatalogModelSchema>;

export type GatewayApi = 'chat_completions' | 'messages' | 'responses';

export type GatewayConnection = {
  backendBaseUrl: string;
  authToken: string;
  /** Sent with the catalog and the model request, so both resolve the same payer. */
  headers: Record<string, string>;
};

export type GatewayModel = {
  api: GatewayApi;
  languageModel: LanguageModel;
  maxOutputTokens: number | undefined;
};

class CatalogStatusError extends Error {
  constructor(readonly status: number) {
    super(`Model catalog returned ${status}`);
  }
}

async function fetchCatalogModel(
  model: string,
  connection: GatewayConnection
): Promise<CatalogModel | null> {
  const response = await fetch(`${connection.backendBaseUrl}/api/openrouter/models`, {
    headers: { ...connection.headers, Authorization: `Bearer ${connection.authToken}` },
    redirect: 'manual',
    signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new CatalogStatusError(response.status);
  }
  const catalog = CatalogSchema.parse(await response.json());
  const entry = catalog.data.find(candidate => candidate.id === model);
  return entry ? CatalogModelSchema.parse(entry) : null;
}

/** The caller's catalog entry for a model, or null when it is not listed or cannot be read. */
async function readCatalogModel(
  model: string,
  connection: GatewayConnection
): Promise<CatalogModel | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      const entry = await fetchCatalogModel(model, connection);
      if (!entry) {
        logger.warn('Model is not in the catalog, using Chat Completions', { model });
      }
      return entry;
    } catch (error) {
      const isRefusal =
        error instanceof CatalogStatusError &&
        error.status < 500 &&
        error.status !== 408 &&
        error.status !== 429;
      if (!isRefusal && attempt < CATALOG_ATTEMPTS) continue;
      logger.warn('Model catalog unavailable, using Chat Completions', {
        model,
        attempts: attempt,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }
}

/** Like Kilo clients, treats a value without a known provider (such as `google`) as the default. */
function getApi(aiSdkProvider: string | null | undefined): GatewayApi {
  switch (aiSdkProvider) {
    case 'anthropic':
      return 'messages';
    case 'openai':
      return 'responses';
    default:
      return 'chat_completions';
  }
}

/**
 * Builds the model with the AI SDK provider that the caller's catalog names for it
 * (`opencode.ai_sdk_provider`), so the request uses an API that its route supports.
 */
export async function createGatewayModel(
  model: string,
  connection: GatewayConnection
): Promise<GatewayModel> {
  const entry = await readCatalogModel(model, connection);
  const api = getApi(entry?.opencode?.ai_sdk_provider);
  const { authToken, headers } = connection;
  const baseURL = `${connection.backendBaseUrl}/api/openrouter`;
  switch (api) {
    case 'messages':
      return {
        api,
        languageModel: createAnthropic({ baseURL, headers, authToken })(model),
        // The Messages API requires a limit, and the SDK's 4096 for models it does not know can be
        // used up by reasoning alone.
        maxOutputTokens: Math.min(
          entry?.top_provider?.max_completion_tokens ?? MAX_MESSAGES_OUTPUT_TOKENS,
          MAX_MESSAGES_OUTPUT_TOKENS
        ),
      };
    case 'responses':
      return {
        api,
        languageModel: createOpenAI({ baseURL, headers, apiKey: authToken }).responses(model),
        maxOutputTokens: undefined,
      };
    case 'chat_completions':
      return {
        api,
        languageModel: createOpenAICompatible({
          name: 'kilo',
          baseURL,
          headers,
          apiKey: authToken,
        }).chatModel(model),
        maxOutputTokens: undefined,
      };
  }
}
