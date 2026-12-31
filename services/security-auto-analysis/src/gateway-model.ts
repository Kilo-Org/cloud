import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { DEFAULT_SECURITY_MODEL } from '@kilocode/worker-utils/security-auto-analysis-policy';
import type { LanguageModel } from 'ai';
import { z } from 'zod';
import { logger } from './logger.js';

const CATALOG_TIMEOUT_MS = 10_000;
const CATALOG_ATTEMPTS = 2;
const MAX_MESSAGES_OUTPUT_TOKENS = 16_000;

export { DEFAULT_SECURITY_MODEL };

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

const CatalogEntrySchema = CatalogModelSchema.extend({ id: z.string() });

type CatalogEntry = z.infer<typeof CatalogEntrySchema>;

export type GatewayCatalog = readonly CatalogEntry[];

export type GatewayApi = 'chat_completions' | 'messages' | 'responses';

export type GatewayConnection = {
  backendBaseUrl: string;
  authToken: string;
  /** Sent with the catalog and the model request, so both resolve the same payer. */
  headers: Record<string, string>;
};

export type GatewayModel = {
  api: GatewayApi;
  model: string;
  languageModel: LanguageModel;
  maxOutputTokens: number | undefined;
  catalog: GatewayCatalog | null;
};

class CatalogStatusError extends Error {
  constructor(readonly status: number) {
    super(`Model catalog returned ${status}`);
  }
}

async function fetchCatalog(connection: GatewayConnection): Promise<CatalogEntry[]> {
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
  return catalog.data.flatMap(candidate => {
    const parsed = CatalogEntrySchema.safeParse(candidate);
    return parsed.success ? [parsed.data] : [];
  });
}

/** The caller's catalog entries, or null when the catalog cannot be read. */
async function readCatalog(
  model: string,
  connection: GatewayConnection
): Promise<CatalogEntry[] | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetchCatalog(connection);
    } catch (error) {
      const isRefusal =
        error instanceof CatalogStatusError && error.status < 500 && error.status !== 429;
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

type ResolvedCatalogModel = {
  model: string;
  entry: CatalogEntry | null;
  catalog: GatewayCatalog | null;
};

async function resolveCatalogModel(
  model: string,
  connection: GatewayConnection,
  prefetchedCatalog?: GatewayCatalog | null
): Promise<ResolvedCatalogModel> {
  const catalog =
    prefetchedCatalog !== undefined ? prefetchedCatalog : await readCatalog(model, connection);
  if (catalog === null) return { model, entry: null, catalog: null };
  const entry = catalog.find(candidate => candidate.id === model) ?? null;
  if (entry) return { model, entry, catalog };
  if (model === DEFAULT_SECURITY_MODEL) {
    logger.warn('Model is not in the catalog, using Chat Completions', { model });
    return { model, entry: null, catalog };
  }
  const fallbackEntry = catalog.find(candidate => candidate.id === DEFAULT_SECURITY_MODEL) ?? null;
  logger.warn('Configured model is not in the catalog, using the default model', {
    configured_model: model,
    fallback_model: DEFAULT_SECURITY_MODEL,
    fallback_listed: fallbackEntry !== null,
  });
  return { model: DEFAULT_SECURITY_MODEL, entry: fallbackEntry, catalog };
}

/** Resolves a configured slug and returns the live catalog snapshot used for resolution. */
export async function resolveGatewayModelWithCatalog(
  model: string,
  connection: GatewayConnection,
  prefetchedCatalog?: GatewayCatalog | null
): Promise<{ model: string; catalog: GatewayCatalog | null }> {
  const resolved = await resolveCatalogModel(model, connection, prefetchedCatalog);
  return { model: resolved.model, catalog: resolved.catalog };
}

/** Resolves a configured slug to a model the live catalog lists, falling back to the default. */
export async function resolveGatewayModelSlug(
  model: string,
  connection: GatewayConnection,
  prefetchedCatalog?: GatewayCatalog | null
): Promise<string> {
  return (await resolveCatalogModel(model, connection, prefetchedCatalog)).model;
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
  connection: GatewayConnection,
  prefetchedCatalog?: GatewayCatalog | null
): Promise<GatewayModel> {
  const resolved = await resolveCatalogModel(model, connection, prefetchedCatalog);
  const api = getApi(resolved.entry?.opencode?.ai_sdk_provider);
  const { authToken, headers } = connection;
  const baseURL = `${connection.backendBaseUrl}/api/openrouter`;
  switch (api) {
    case 'messages':
      return {
        api,
        model: resolved.model,
        languageModel: createAnthropic({ baseURL, headers, authToken })(resolved.model),
        // The Messages API requires a limit, and the SDK's 4096 for models it does not know can be
        // used up by reasoning alone.
        maxOutputTokens: Math.min(
          resolved.entry?.top_provider?.max_completion_tokens ?? MAX_MESSAGES_OUTPUT_TOKENS,
          MAX_MESSAGES_OUTPUT_TOKENS
        ),
        catalog: resolved.catalog,
      };
    case 'responses':
      return {
        api,
        model: resolved.model,
        languageModel: createOpenAI({ baseURL, headers, apiKey: authToken }).responses(
          resolved.model
        ),
        maxOutputTokens: undefined,
        catalog: resolved.catalog,
      };
    case 'chat_completions':
      return {
        api,
        model: resolved.model,
        languageModel: createOpenAICompatible({
          name: 'kilo',
          baseURL,
          headers,
          apiKey: authToken,
        }).chatModel(resolved.model),
        maxOutputTokens: undefined,
        catalog: resolved.catalog,
      };
  }
}
