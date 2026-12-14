import {
  ByokPrivateProviderConnectionSchemas,
  CustomLlmApiKindSchema,
  ByokPrivateProviderTypeSchema,
  type ByokPrivateBedrockEndpoint,
  type ByokPrivateProviderCredentialsType,
  type ByokPrivateProviderType,
  type ByokPrivateVertexModelFamily,
  type CustomLlmApiKind,
} from '@kilocode/db/schema-types';
import { isClaudeModel } from '@kilocode/web-shared/lib/ai-gateway/providers/anthropic/claude-model';
import { isGeminiModel } from '@kilocode/web-shared/lib/ai-gateway/providers/google';
import type { PrivateModelRow, PrivateProviderForm } from '@/lib/byok/private-provider-form-types';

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
    label: 'OpenAI- or Anthropic-compatible API',
    credentialsTypes: credentialsTypes('standard'),
  },
  bedrock: { label: 'Amazon Bedrock', credentialsTypes: credentialsTypes('bedrock') },
  vertex: { label: 'Google Vertex AI', credentialsTypes: credentialsTypes('vertex') },
} as const satisfies Record<ByokPrivateProviderType, PrivateProviderTypeSpec>;

export const PRIVATE_PROVIDER_BEDROCK_ENDPOINT_LABELS = {
  'runtime-anthropic': 'Claude (Messages, runtime)',
  'mantle-chat': 'Other (Chat Completions, mantle)',
  'mantle-openai': 'Responses (mantle: GPT, Gemma)',
  'runtime-openai': 'Chat Completions (runtime inference profile)',
  'runtime-responses': 'Responses (runtime inference profile: Grok)',
} as const satisfies Record<ByokPrivateBedrockEndpoint, string>;

export const PRIVATE_PROVIDER_VERTEX_FAMILY_LABELS = {
  gemini: 'Gemini',
  claude: 'Claude',
  mistral: 'Mistral',
  other: 'Other (Chat Completions)',
  'other-responses': 'Other (Responses: Grok)',
} as const satisfies Record<ByokPrivateVertexModelFamily, string>;

/** The Bedrock endpoint a new model most likely needs: Claude over Messages, others on mantle. */
export function suggestBedrockEndpoint(internalId: string): ByokPrivateBedrockEndpoint {
  return isClaudeModel(internalId.toLowerCase()) ? 'runtime-anthropic' : 'mantle-chat';
}

/** The Vertex AI family a new model most likely is, from its upstream id. */
export function suggestVertexFamily(internalId: string): ByokPrivateVertexModelFamily {
  const id = internalId.toLowerCase();
  if (isClaudeModel(id)) return 'claude';
  if (isGeminiModel(id)) return 'gemini';
  if (id.includes('mistral') || id.includes('codestral')) return 'mistral';
  return 'other';
}

/** A Bedrock model's endpoint: its own, else the one its upstream id suggests. */
export function getModelBedrockEndpoint(row: PrivateModelRow): ByokPrivateBedrockEndpoint {
  return row.endpoint ?? suggestBedrockEndpoint(row.internal_id.trim());
}

/** A Vertex AI model's family: its own, else the one its upstream id suggests. */
export function getModelVertexFamily(row: PrivateModelRow): ByokPrivateVertexModelFamily {
  return row.family ?? suggestVertexFamily(row.internal_id.trim());
}

/** Vertex AI does not serve Mistral in `global`; shown while a Mistral model would fail there. */
export const VERTEX_MISTRAL_GLOBAL_LOCATION_HINT =
  'Vertex AI does not serve Mistral models in the global location. Choose a region that serves them, such as us-central1 or europe-west4, or use another private provider for them.';

/** Whether a Vertex AI provider has Mistral models in the `global` location, where they fail. */
export function hasVertexMistralInGlobalLocation(form: PrivateProviderForm): boolean {
  return (
    form.type === 'vertex' &&
    form.location.trim() === 'global' &&
    form.models.some(row => getModelVertexFamily(row) === 'mistral')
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

/** The supported APIs Kilo clients can call; they do not call Gemini `generateContent`. */
export function getClientApiKinds(apiKinds: readonly CustomLlmApiKind[]): CustomLlmApiKind[] {
  return apiKinds.filter(apiKind => apiKind !== 'generate_content');
}

/** Sets the supported APIs, keeping the client API one of them. */
export function withApiKinds(
  form: PrivateProviderForm,
  apiKinds: CustomLlmApiKind[]
): PrivateProviderForm {
  const clientApiKinds = getClientApiKinds(apiKinds);
  const clientApi = clientApiKinds.includes(form.client_api) ? form.client_api : clientApiKinds[0];
  return { ...form, api_kinds: apiKinds, client_api: clientApi ?? form.client_api };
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
  clientApi: boolean;
  reasoningFormat: boolean;
  promptCacheKey: boolean;
  maxCompletionTokens: boolean;
  fullRequestUrl: boolean;
  importModels: boolean;
  reasoningEffortMap: boolean;
};

function standardSettings(form: PrivateProviderForm) {
  const standard = form.type === 'standard';
  const chatCompletions = standard && form.api_kinds.includes('chat_completions');
  return {
    clientApi: standard && getClientApiKinds(form.api_kinds).length > 1,
    reasoningFormat: chatCompletions,
    promptCacheKey: standard && sendsPromptCacheKeyOver(form.api_kinds),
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
    visible.clientApi && form.client_api !== getClientApiKinds(form.api_kinds)[0],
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
  endpoint: boolean;
  family: boolean;
  reasoningOptions: boolean;
  reasoningEffortMap: boolean;
};

/** Which model settings apply to the current provider and its supported APIs. */
export function getModelFieldVisibility(
  row: PrivateModelRow,
  form: PrivateProviderForm
): ModelFieldVisibility {
  const reasoning = row.flags.includes('reasoning');
  return {
    ...standardSettings(form),
    endpoint: form.type === 'bedrock',
    family: form.type === 'vertex',
    reasoningOptions: reasoning,
    reasoningEffortMap:
      reasoning || row.reasoning_effort_map !== null || form.reasoning_effort_map.length > 0,
  };
}

/** Keep inactive options in the draft when switching APIs, but don't save or count them. */
export function standardModelOverrides(row: PrivateModelRow, form: PrivateProviderForm) {
  const visible = standardSettings(form);
  return {
    ...(visible.clientApi &&
      row.client_api &&
      getClientApiKinds(form.api_kinds).includes(row.client_api) && { client_api: row.client_api }),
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

/** Without a form, count every draft value, including those hidden by a change of provider. */
export function countModelOverrides(row: PrivateModelRow, form?: PrivateProviderForm): number {
  const standard = form ? standardModelOverrides(row, form) : row;
  return [
    row.serve_catalog_models !== null,
    standard.client_api != null,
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
