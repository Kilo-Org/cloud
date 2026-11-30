import {
  isAllowedByokPrivateProviderHeaderName,
  type ByokPrivateProviderCredentials,
  type ByokPrivateProviderDefinition,
  type ByokPrivateModel,
  type ByokPrivateProviderId,
} from '@kilocode/db/schema-types';
import {
  appendByokPrivateProviderApiPath,
  getByokPrivateModelApiKinds,
  getByokPrivateModelBaseUrl,
  getByokPrivateModelClientApiKind,
  getByokPrivateModelDisablesUrlSuffix,
  getByokPrivateModelRequestOptions,
  getByokPrivateModelResponseTransform,
  getByokPrivateModelSendsPromptCacheKey,
  parseByokPrivateProviderCredentials,
} from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider';
import { applyReasoningEffortMap } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/reasoning-effort-map';
import { appendAnthropicBetaHeader } from '@kilocode/web-shared/lib/ai-gateway/providers/anthropic/beta-header';
import { CHAT_API_PATHS } from '@kilocode/web-shared/lib/ai-gateway/providers/chat-api-paths';
import { deleteAtPath } from '@kilocode/web-shared/lib/ai-gateway/providers/delete-at-path';
import { getGoogleServiceAccountAccessToken } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/google-service-account';
import {
  credentialHeaders,
  type DirectByokModel,
  type DirectByokProvider,
  type DirectByokUpstream,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';
import { getFallbackReasoningOptions } from '@kilocode/web-shared/lib/ai-gateway/providers/reasoning-options';

const ANTHROPIC_VERSION = '2023-06-01';

/** The stored private provider credentials do not parse, so no request can authenticate. */
export class InvalidByokPrivateProviderCredentialsError extends Error {
  constructor(providerId: ByokPrivateProviderId) {
    super(`Private provider ${providerId} has invalid credentials`);
    this.name = 'InvalidByokPrivateProviderCredentialsError';
  }
}

/** The user and session ids `applyTrackingIds` sets; `prompt_cache_key` is decided separately. */
function removeTrackingIds(body: Record<string, unknown>) {
  delete body.user;
  delete body.safety_identifier;
  delete body.session_id;
  const metadata = body.metadata;
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) return;
  const { user_id: _userId, ...rest } = metadata as Record<string, unknown>;
  if (Object.keys(rest).length === 0) delete body.metadata;
  else body.metadata = rest;
}

function parseCredentials(
  providerId: ByokPrivateProviderId,
  credential: string
): ByokPrivateProviderCredentials {
  const credentials = parseByokPrivateProviderCredentials(credential);
  if (!credentials) throw new InvalidByokPrivateProviderCredentialsError(providerId);
  return credentials;
}

/** A listed model of the private provider: its id is the one clients use after the provider id. */
function toDirectByokModel(model: ByokPrivateModel): DirectByokModel {
  return {
    id: model.id,
    name: model.name ?? model.id,
    flags: model.flags,
    context_length: model.context_length,
    max_completion_tokens: model.max_completion_tokens,
    // In catalog mode the private provider serves each model under the catalog id it is named after.
    catalog_model_id: model.id,
    reasoning_options: model.flags?.includes('reasoning')
      ? (model.reasoning_options ??
        getFallbackReasoningOptions(model.id) ??
        getFallbackReasoningOptions(model.internal_id))
      : undefined,
  };
}

/**
 * Where requests for `model` go. A base URL with a query gets each API path inserted before the
 * query. In both of those cases the gateway merges the client's query into the URL, as it does for
 * custom LLMs. Every URL keeps the base URL's origin.
 */
function getByokPrivateModelUpstreamUrls(
  definition: ByokPrivateProviderDefinition,
  model: ByokPrivateModel
): Pick<DirectByokUpstream, 'apiUrl' | 'apiUrlOverrides' | 'disableUrlSuffix'> {
  const baseUrl = getByokPrivateModelBaseUrl(definition, model);
  if (getByokPrivateModelDisablesUrlSuffix(definition, model)) {
    return { apiUrl: baseUrl, apiUrlOverrides: {}, disableUrlSuffix: true };
  }
  if (!baseUrl.includes('?')) {
    return { apiUrl: baseUrl, apiUrlOverrides: {}, disableUrlSuffix: false };
  }
  return {
    apiUrl: baseUrl,
    apiUrlOverrides: {
      chat_completions: appendByokPrivateProviderApiPath(baseUrl, CHAT_API_PATHS.chat_completions),
      messages: appendByokPrivateProviderApiPath(baseUrl, CHAT_API_PATHS.messages),
      responses: appendByokPrivateProviderApiPath(baseUrl, CHAT_API_PATHS.responses),
    },
    disableUrlSuffix: true,
  };
}

/**
 * Sets the configured headers, replacing any the gateway set under the same name in another case,
 * except that `anthropic-beta` flags are added to the gateway's. The schema allows only
 * non-secret headers; they are checked again here, so they can never replace the auth headers.
 */
function applyExtraHeaders(
  extraHeaders: Record<string, string>,
  configured: Record<string, string> | undefined
) {
  for (const [name, value] of Object.entries(configured ?? {})) {
    if (!isAllowedByokPrivateProviderHeaderName(name)) continue;
    const lower = name.toLowerCase();
    if (lower === 'anthropic-beta') {
      appendAnthropicBetaHeader(extraHeaders, value);
      continue;
    }
    for (const existing of Object.keys(extraHeaders)) {
      if (existing.toLowerCase() === lower) delete extraHeaders[existing];
    }
    extraHeaders[lower] = value;
  }
}

/** The upstream authentication for private provider credentials. */
export async function resolveByokPrivateProviderUpstreamAuth(
  credentials: ByokPrivateProviderCredentials
): Promise<Pick<DirectByokUpstream, 'apiKey' | 'apiKeyHeader' | 'awsBedrock'>> {
  switch (credentials.type) {
    case 'api_key':
      return { apiKey: credentials.api_key, apiKeyHeader: null };
    case 'x-api-key':
      return { apiKey: credentials.api_key, apiKeyHeader: 'x-api-key' };
    case 'service_account':
      return {
        apiKey: await getGoogleServiceAccountAccessToken(credentials),
        apiKeyHeader: null,
      };
    case 'aws_bedrock':
      return { apiKey: '', apiKeyHeader: null, awsBedrock: credentials };
  }
}

function createProvider(
  providerId: ByokPrivateProviderId,
  definition: ByokPrivateProviderDefinition
): DirectByokProvider {
  const privateModels = new Map(definition.models.map(model => [model.id, model]));
  const models = definition.models.map(toDirectByokModel);
  const privateModel = ({ id }: Pick<DirectByokModel, 'id'>) => {
    const model = privateModels.get(id);
    if (!model) throw new Error(`Private provider ${providerId} has no model ${id}`);
    return model;
  };
  return {
    id: providerId,
    private_provider: { name: definition.name },
    models: async () => models,
    upstreamModelId: model => privateModel(model).internal_id,
    getModelChatApi: model => getByokPrivateModelClientApiKind(definition, privateModel(model)),
    getModelChatApis: model => getByokPrivateModelApiKinds(definition, privateModel(model)),
    catalogModeOverride: model => privateModels.get(model.id)?.serve_catalog_models,
    chatCompletionsHeaders: credentialHeaders,
    async resolveUpstream({ credential, model }) {
      const served = privateModel(model);
      return {
        ...getByokPrivateModelUpstreamUrls(definition, served),
        ...(await resolveByokPrivateProviderUpstreamAuth(parseCredentials(providerId, credential))),
        supportedChatApis: getByokPrivateModelApiKinds(definition, served),
        responseTransforms: getByokPrivateModelResponseTransform(definition, served),
      };
    },
    transformRequest({ request, extraHeaders, directByokModel }) {
      const served = privateModel(directByokModel);
      const options = getByokPrivateModelRequestOptions(definition, served);
      const body = request.body as Record<string, unknown>;
      applyReasoningEffortMap(request, options.reasoning_effort_map);
      for (const path of options.remove_from_body ?? []) deleteAtPath(body, path);
      // A copy, so later request transforms never change the loaded definition.
      if (options.extra_body) Object.assign(body, structuredClone(options.extra_body));
      // An organization's upstream has no use for the user and session ids Kilo adds. This runs
      // after `extra_body`, so the fields it removes always stay removed.
      removeTrackingIds(body);
      if (!getByokPrivateModelSendsPromptCacheKey(definition, served)) {
        delete body.prompt_cache_key;
      }
      // Anthropic's own API rejects Messages requests without it; compatible upstreams ignore it.
      if (request.kind === 'messages') extraHeaders['anthropic-version'] ??= ANTHROPIC_VERSION;
      applyExtraHeaders(extraHeaders, options.extra_headers);
    },
  };
}

const providersByDefinition = new WeakMap<ByokPrivateProviderDefinition, DirectByokProvider>();

/**
 * The direct BYOK provider of an organization's private provider key. Its models keep their listed ids,
 * and requests reach the upstream under each model's `internal_id`. It is built once per loaded
 * definition, so catalog lookups that cache per model list keep working.
 */
export function createByokPrivateProviderDirectProvider(
  providerId: ByokPrivateProviderId,
  definition: ByokPrivateProviderDefinition
): DirectByokProvider {
  let provider = providersByDefinition.get(definition);
  if (!provider) {
    provider = createProvider(providerId, definition);
    providersByDefinition.set(definition, provider);
  }
  return provider;
}
