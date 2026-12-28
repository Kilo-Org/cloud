import {
  ByokPrivateBedrockEndpointSchema,
  ByokPrivateVertexEndpointSchema,
  ByokPrivateProviderConnectionSchemas,
  CustomLlmApiKindSchema,
  ByokPrivateProviderTypeSchema,
  type ByokPrivateBedrockEndpoint,
  type ByokPrivateProviderCredentialsType,
  type ByokPrivateProviderType,
  type ByokPrivateVertexEndpoint,
  type CustomLlmApiKind,
} from '@kilocode/db/schema-types';
import type { PrivateModelRow, PrivateProviderForm } from '@/lib/byok/private-provider-form-types';
import { selectBedrockEndpoint, selectVertexEndpoint } from './private-provider-endpoint';

export const PRIVATE_PROVIDER_TYPES = ByokPrivateProviderTypeSchema.options;

type PrivateProviderTypeSpec = {
  label: string;
  /** The credentials types the type takes; the first is the default. */
  credentialsTypes: readonly ByokPrivateProviderCredentialsType[];
};

function credentialsTypes(type: ByokPrivateProviderType) {
  return ByokPrivateProviderConnectionSchemas[type].shape.credentials_type.options;
}

export const PRIVATE_PROVIDER_TYPE_SPECS = {
  standard: {
    label: 'Standard (OpenAI, Anthropic, Gemini)',
    credentialsTypes: credentialsTypes('standard'),
  },
  bedrock: { label: 'Amazon Bedrock', credentialsTypes: credentialsTypes('bedrock') },
  vertex: { label: 'Google Vertex AI', credentialsTypes: credentialsTypes('vertex') },
} as const satisfies Record<ByokPrivateProviderType, PrivateProviderTypeSpec>;

export const PRIVATE_PROVIDER_ENDPOINT_LABELS = {
  'runtime-messages': 'Runtime · Messages',
  'runtime-chat': 'Runtime · Chat Completions',
  'runtime-responses': 'Runtime · Responses',
  'mantle-chat': 'Mantle · Chat Completions',
  'mantle-responses': 'Mantle · Responses',
  'openapi-chat-and-generate-content': 'OpenAPI Chat + native generateContent',
  'openapi-chat': 'OpenAPI · Chat Completions',
  'openapi-responses': 'OpenAPI · Responses',
  'raw-predict-messages': 'rawPredict · Messages',
  'raw-predict-chat': 'rawPredict · Chat Completions',
} as const satisfies Record<ByokPrivateBedrockEndpoint | ByokPrivateVertexEndpoint, string>;

export const PRIVATE_PROVIDER_ENDPOINTS = {
  standard: [],
  bedrock: ByokPrivateBedrockEndpointSchema.options,
  vertex: ByokPrivateVertexEndpointSchema.options,
} as const;

/** The Bedrock endpoint a model with this id most likely needs; see `selectBedrockEndpoint`. */
export function suggestBedrockEndpoint(internalId: string): ByokPrivateBedrockEndpoint {
  return selectBedrockEndpoint({ id: internalId });
}

/** The Vertex AI endpoint a model with this id most likely needs; see `selectVertexEndpoint`. */
export function suggestVertexEndpoint(internalId: string): ByokPrivateVertexEndpoint {
  return selectVertexEndpoint({ id: internalId }) ?? 'openapi-chat';
}

/** A draft may still hold the endpoint of a previously selected provider type. */
export function getModelEndpoint(row: PrivateModelRow, type: ByokPrivateProviderType) {
  if (type === 'standard') return null;
  const selected = PRIVATE_PROVIDER_ENDPOINTS[type].find(endpoint => endpoint === row.endpoint);
  if (selected) return selected;
  const id = row.internal_id.trim() || row.id.trim();
  return type === 'bedrock' ? suggestBedrockEndpoint(id) : suggestVertexEndpoint(id);
}

/** Vertex AI does not serve Mistral in `global`; shown while a Mistral model would fail there. */
export const VERTEX_MISTRAL_GLOBAL_LOCATION_HINT =
  'Vertex AI does not serve Mistral models in the global location. Choose a region that serves them, such as us-central1 or europe-west4, or use another private provider for them.';

/** Whether a Vertex AI provider has Mistral models in the `global` location, where they fail. */
export function hasVertexMistralInGlobalLocation(form: PrivateProviderForm): boolean {
  return (
    form.type === 'vertex' &&
    form.location.trim() === 'global' &&
    form.models.some(row => getModelEndpoint(row, 'vertex') === 'raw-predict-chat')
  );
}

/** The credentials type of a type's form: the current one when the type takes it, else its default. */
export function credentialsTypeForType(
  type: ByokPrivateProviderType,
  current: ByokPrivateProviderCredentialsType
): ByokPrivateProviderCredentialsType {
  const types: readonly ByokPrivateProviderCredentialsType[] =
    PRIVATE_PROVIDER_TYPE_SPECS[type].credentialsTypes;
  return types.includes(current) ? current : types[0];
}

/**
 * Whether the provider can list its models, as `getByokPrivateProviderModelsUrl` decides for a
 * complete connection: Vertex AI has no such list, and a full request URL is no API root.
 */
export function canImportPrivateProviderModels(
  form: Pick<PrivateProviderForm, 'type' | 'disable_url_suffix'>
): boolean {
  switch (form.type) {
    case 'standard':
      return !form.disable_url_suffix;
    case 'bedrock':
      return true;
    case 'vertex':
      return false;
  }
}

export type ProviderFieldVisibility = {
  baseUrl: boolean;
  region: boolean;
  /** The Google Cloud project and Vertex AI location. */
  vertexLocation: boolean;
  /** The APIs to choose the supported ones from, when the type lets the user choose. */
  apiKinds: readonly CustomLlmApiKind[] | null;
  /** The credentials types to choose from, when there is a choice. */
  credentialsTypes: readonly ByokPrivateProviderCredentialsType[] | null;
  reasoningFormat: boolean;
  promptCacheKey: boolean;
  maxCompletionTokens: boolean;
  fullRequestUrl: boolean;
  importModels: boolean;
  reasoningEffortMap: boolean;
};

type ModelProviderContext = Pick<PrivateProviderForm, 'type' | 'api_kinds'>;

type ModelVisibilityContext = ModelProviderContext &
  Partial<Pick<PrivateProviderForm, 'reasoning_effort_map'>>;

function standardSettings(form: ModelProviderContext, apiKinds = form.api_kinds) {
  const standard = form.type === 'standard';
  const chatCompletions = standard && apiKinds.includes('chat_completions');
  return {
    reasoningFormat: chatCompletions,
    promptCacheKey: standard && sendsPromptCacheKeyOver(apiKinds),
    maxCompletionTokens: chatCompletions,
  };
}

/**
 * Which private provider settings apply to the form's type and settings; the others are hidden,
 * and `buildPrivateProviderDefinition` saves them as their defaults.
 */
export function getProviderFieldVisibility(form: PrivateProviderForm): ProviderFieldVisibility {
  const spec = PRIVATE_PROVIDER_TYPE_SPECS[form.type];
  const standard = form.type === 'standard';
  return {
    baseUrl: standard,
    region: form.type === 'bedrock',
    vertexLocation: form.type === 'vertex',
    apiKinds: standard ? CustomLlmApiKindSchema.options : null,
    credentialsTypes: spec.credentialsTypes.length > 1 ? spec.credentialsTypes : null,
    ...standardSettings(form),
    fullRequestUrl: standard,
    importModels: canImportPrivateProviderModels(form),
    reasoningEffortMap:
      form.reasoning_effort_map.length > 0 ||
      form.models.some(row => row.flags.includes('reasoning')),
  };
}

/** Only Chat Completions and Responses requests carry a `prompt_cache_key`. */
export function sendsPromptCacheKeyOver(apiKinds: readonly CustomLlmApiKind[]): boolean {
  return apiKinds.some(apiKind => apiKind === 'chat_completions' || apiKind === 'responses');
}

/** The reasoning format a new provider starts with, and the one saved where none applies. */
export const DEFAULT_PRIVATE_PROVIDER_REASONING_FORMAT = 'reasoning-content';

/** How many of the advanced private provider settings that apply differ from their defaults. */
export function countAdvancedProviderSettings(form: PrivateProviderForm): number {
  const visible = getProviderFieldVisibility(form);
  return [
    visible.reasoningFormat && form.reasoning_format !== DEFAULT_PRIVATE_PROVIDER_REASONING_FORMAT,
    visible.promptCacheKey && form.send_prompt_cache_key,
    visible.maxCompletionTokens && form.send_max_completion_tokens,
    visible.fullRequestUrl && form.disable_url_suffix,
    form.extra_headers.length > 0,
    form.extra_body.trim() !== '',
    form.remove_from_body.trim() !== '',
    form.reasoning_effort_map.length > 0,
  ].filter(Boolean).length;
}

export type ModelFieldVisibility = ReturnType<typeof standardSettings> & {
  apiKinds: CustomLlmApiKind[] | null;
  reasoningOptions: boolean;
  reasoningEffortMap: boolean;
};

/** Which model settings apply to the current provider and its supported APIs. */
export function getModelFieldVisibility(
  row: PrivateModelRow,
  form: ModelVisibilityContext
): ModelFieldVisibility {
  const reasoning = row.flags.includes('reasoning');
  const apiKinds =
    form.type === 'standard'
      ? (row.api_kinds?.filter(kind => form.api_kinds.includes(kind)) ?? null)
      : null;
  return {
    ...standardSettings(form, apiKinds ?? form.api_kinds),
    apiKinds,
    reasoningOptions: reasoning,
    reasoningEffortMap:
      reasoning ||
      row.reasoning_effort_map !== null ||
      (form.reasoning_effort_map?.length ?? 0) > 0,
  };
}

function overridesFromVisibility(row: PrivateModelRow, visible: ModelFieldVisibility) {
  return {
    ...(visible.apiKinds && { api_kinds: visible.apiKinds }),
    ...(visible.reasoningFormat &&
      row.reasoning_format && { reasoning_format: row.reasoning_format }),
    ...(visible.promptCacheKey &&
      row.send_prompt_cache_key !== null && { send_prompt_cache_key: row.send_prompt_cache_key }),
    ...(visible.maxCompletionTokens &&
      row.send_max_completion_tokens !== null && {
        send_max_completion_tokens: row.send_max_completion_tokens,
      }),
  };
}

/** Keep an empty API override invalid rather than silently enabling all provider APIs. */
export function standardModelOverrides(row: PrivateModelRow, form: ModelProviderContext) {
  return overridesFromVisibility(row, getModelFieldVisibility(row, form));
}

/** Without a form, count every draft value, including those hidden by a change of provider. */
export function countModelOverrides(
  row: PrivateModelRow,
  form?: ModelProviderContext,
  visible?: ModelFieldVisibility
): number {
  const standard = form
    ? overridesFromVisibility(row, visible ?? getModelFieldVisibility(row, form))
    : row;
  return [
    row.serve_catalog_models !== null,
    standard.api_kinds != null,
    standard.reasoning_format != null,
    standard.send_prompt_cache_key != null,
    standard.send_max_completion_tokens != null,
    row.extra_headers !== null,
    row.extra_body !== null,
    row.remove_from_body !== null,
    row.reasoning_effort_map !== null,
  ].filter(Boolean).length;
}

/** A token count as the model list shows it, to 3 digits: 128000 is 128K, 202752 is 203K. */
export function formatTokenCount(value: string): string | null {
  const count = Number(value);
  if (value.trim() === '' || !Number.isFinite(count) || count <= 0) return null;
  const format = (n: number, unit: string) => `${Number(n.toPrecision(3))}${unit}`;
  if (count >= 1_000_000) return format(count / 1_000_000, 'M');
  if (count >= 1_000) return format(count / 1_000, 'K');
  return String(count);
}
