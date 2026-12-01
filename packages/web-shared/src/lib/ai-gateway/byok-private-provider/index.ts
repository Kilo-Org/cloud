import { randomInt } from 'node:crypto';
import {
  BYOK_PRIVATE_PROVIDER_ID_PREFIX,
  ByokPrivateProviderCredentialsSchema,
  getCustomLlmClientApiKind,
  isByokPrivateProviderId,
  type ByokPrivateProviderCredentials,
  type ByokPrivateProviderDefinition,
  type ByokPrivateModel,
  type ByokPrivateProviderId,
  type ByokPrivateProviderRequestFormat,
  type CustomLlmApiKind,
  type ReasoningDetailsTransform,
} from '@kilocode/db/schema-types';

export { isByokPrivateProviderId, type ByokPrivateProviderId };

const PROVIDER_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const PROVIDER_ID_SUFFIX_LENGTH = 10;

export function generateByokPrivateProviderId(): ByokPrivateProviderId {
  let suffix = '';
  for (let i = 0; i < PROVIDER_ID_SUFFIX_LENGTH; i++) {
    suffix += PROVIDER_ID_ALPHABET[randomInt(PROVIDER_ID_ALPHABET.length)];
  }
  return `${BYOK_PRIVATE_PROVIDER_ID_PREFIX}${suffix}`;
}

/** The private provider a model id such as `private-a1b2c3d4e5/my-model` names, if it names one. */
export function getByokPrivateProviderIdOfModel(modelId: string): ByokPrivateProviderId | null {
  const slash = modelId.indexOf('/');
  const providerId = slash === -1 ? null : modelId.slice(0, slash);
  return isByokPrivateProviderId(providerId) ? providerId : null;
}

/** Whether a model id names a private provider, such as `private-a1b2c3d4e5/my-model`. */
export function isByokPrivateModelId(modelId: string): boolean {
  return getByokPrivateProviderIdOfModel(modelId) !== null;
}

/** The API root requests for `model` go to. */
export function getByokPrivateModelBaseUrl(
  definition: ByokPrivateProviderDefinition,
  model: ByokPrivateModel
): string {
  return model.base_url ?? definition.base_url;
}

/** How requests for `model` reach the upstream; `standard` unless set. */
export function getByokPrivateModelRequestFormat(
  definition: ByokPrivateProviderDefinition,
  model: ByokPrivateModel
): ByokPrivateProviderRequestFormat {
  return model.request_format ?? definition.request_format ?? 'standard';
}

/** The gateway APIs the private provider serves `model` over. */
export function getByokPrivateModelApiKinds(
  definition: ByokPrivateProviderDefinition,
  model: ByokPrivateModel
): CustomLlmApiKind[] {
  return model.api_kinds ?? definition.api_kinds;
}

/** The gateway API clients use for `model`. */
export function getByokPrivateModelClientApiKind(
  definition: ByokPrivateProviderDefinition,
  model: ByokPrivateModel
): CustomLlmApiKind {
  return getCustomLlmClientApiKind(model.client_provider ?? definition.client_provider);
}

export function getByokPrivateModelResponseTransform(
  definition: ByokPrivateProviderDefinition,
  model: ByokPrivateModel
): ReasoningDetailsTransform | null {
  const format = model.reasoning_format ?? definition.reasoning_format;
  return format === 'reasoning-details' ? null : format;
}

/** Whether requests for `model` keep the `prompt_cache_key` the gateway sets; off unless set. */
export function getByokPrivateModelSendsPromptCacheKey(
  definition: ByokPrivateProviderDefinition,
  model: ByokPrivateModel
): boolean {
  return model.send_prompt_cache_key ?? definition.send_prompt_cache_key ?? false;
}

/**
 * `baseUrl` with the API path `path` (such as `/chat/completions` or `/models`) appended to its
 * path, before any query, such as Azure OpenAI's `?api-version=…`. Only the path changes, so the
 * URL keeps the base URL's origin.
 */
export function appendByokPrivateProviderApiPath(baseUrl: string, path: string): string {
  const query = baseUrl.indexOf('?');
  return query === -1
    ? `${baseUrl}${path}`
    : `${baseUrl.slice(0, query)}${path}${baseUrl.slice(query)}`;
}

/** Whether requests for `model` go to its base URL itself, without an API path. */
export function getByokPrivateModelDisablesUrlSuffix(
  definition: ByokPrivateProviderDefinition,
  model: ByokPrivateModel
): boolean {
  return model.disable_url_suffix ?? definition.disable_url_suffix ?? false;
}

/** The request customizations for `model`; each one a model sets replaces the private provider's. */
export function getByokPrivateModelRequestOptions(
  definition: ByokPrivateProviderDefinition,
  model: ByokPrivateModel
): Pick<
  ByokPrivateModel,
  'extra_headers' | 'extra_body' | 'remove_from_body' | 'reasoning_effort_map'
> {
  return {
    extra_headers: model.extra_headers ?? definition.extra_headers,
    extra_body: model.extra_body ?? definition.extra_body,
    remove_from_body: model.remove_from_body ?? definition.remove_from_body,
    reasoning_effort_map: model.reasoning_effort_map ?? definition.reasoning_effort_map,
  };
}

export function parseByokPrivateProviderCredentials(
  decrypted: string
): ByokPrivateProviderCredentials | null {
  let json: unknown;
  try {
    json = JSON.parse(decrypted);
  } catch {
    return null;
  }
  return ByokPrivateProviderCredentialsSchema.safeParse(json).data ?? null;
}
