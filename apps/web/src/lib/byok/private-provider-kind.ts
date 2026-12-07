import {
  BYOK_PRIVATE_PROVIDER_EXTRA_HEADER_NAMES,
  ByokPrivateProviderConnectionSchemas,
  ByokPrivateProviderTypeSchema,
  type ByokPrivateBedrockEndpoint,
  type ByokPrivateProviderCredentialsType,
  type ByokPrivateProviderType,
  type ByokPrivateVertexModelFamily,
  type CustomLlmApiKind,
} from '@kilocode/db/schema-types';
import { isClaudeModel } from '@kilocode/web-shared/lib/ai-gateway/providers/anthropic/claude-model';
import { isGeminiModel } from '@kilocode/web-shared/lib/ai-gateway/providers/google';
import type { PrivateModelRow, PrivateProviderForm } from '@/lib/byok/private-provider-form';

export const PRIVATE_PROVIDER_TYPES = ByokPrivateProviderTypeSchema.options;

type PrivateProviderTypeSpec = {
  label: string;
  /** The credentials types the type takes; the first is the default. */
  credentialsTypes: readonly ByokPrivateProviderCredentialsType[];
  /** The APIs the user chooses the supported ones from; empty when the type decides them. */
  apiKinds: readonly CustomLlmApiKind[];
  /** The base URL a new provider of the type starts with, where there is one obvious one. */
  defaultBaseUrl: string | null;
};

function credentialsTypes(type: ByokPrivateProviderType) {
  return ByokPrivateProviderConnectionSchemas[type].shape.credentials_type.options;
}

export const PRIVATE_PROVIDER_TYPE_SPECS = {
  'openai-compatible': {
    label: 'OpenAI-compatible',
    credentialsTypes: credentialsTypes('openai-compatible'),
    apiKinds: ['chat_completions', 'responses'],
    defaultBaseUrl: null,
  },
  'anthropic-compatible': {
    label: 'Anthropic-compatible',
    credentialsTypes: credentialsTypes('anthropic-compatible'),
    apiKinds: [],
    defaultBaseUrl: null,
  },
  mistral: {
    label: 'Mistral',
    credentialsTypes: credentialsTypes('mistral'),
    apiKinds: [],
    defaultBaseUrl: 'https://api.mistral.ai/v1',
  },
  azure: {
    label: 'Azure OpenAI or Foundry',
    credentialsTypes: credentialsTypes('azure'),
    apiKinds: ['chat_completions', 'responses'],
    defaultBaseUrl: null,
  },
  bedrock: {
    label: 'Amazon Bedrock',
    credentialsTypes: credentialsTypes('bedrock'),
    apiKinds: [],
    defaultBaseUrl: null,
  },
  vertex: {
    label: 'Google Vertex AI',
    credentialsTypes: credentialsTypes('vertex'),
    apiKinds: [],
    defaultBaseUrl: null,
  },
  custom: {
    label: 'Custom',
    credentialsTypes: credentialsTypes('custom'),
    apiKinds: ['chat_completions', 'messages', 'responses'],
    defaultBaseUrl: null,
  },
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

/** The API each Bedrock endpoint serves, as `AWS_BEDROCK_ENDPOINTS` has it. */
const BEDROCK_ENDPOINT_API_KINDS = {
  'runtime-anthropic': 'messages',
  'mantle-chat': 'chat_completions',
  'mantle-openai': 'responses',
  'runtime-openai': 'chat_completions',
  'runtime-responses': 'responses',
} as const satisfies Record<ByokPrivateBedrockEndpoint, CustomLlmApiKind>;

const VERTEX_FAMILY_API_KINDS = {
  gemini: 'chat_completions',
  claude: 'messages',
  mistral: 'chat_completions',
  other: 'chat_completions',
  'other-responses': 'responses',
} as const satisfies Record<ByokPrivateVertexModelFamily, CustomLlmApiKind>;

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

/** The types whose connection is a base URL with a chosen set of OpenAI-style APIs. */
function hasStandardFormat(type: ByokPrivateProviderType): boolean {
  return type === 'openai-compatible' || type === 'azure' || type === 'custom';
}

/**
 * Switches the form to a type. Every connection setting stays, so switching back keeps it; the
 * supported APIs are narrowed to the ones the type offers, and an empty base URL takes the type's
 * default.
 */
export function applyPrivateProviderType(
  form: PrivateProviderForm,
  type: ByokPrivateProviderType
): PrivateProviderForm {
  const spec = PRIVATE_PROVIDER_TYPE_SPECS[type];
  const next: PrivateProviderForm = {
    ...form,
    type,
    base_url: form.base_url.trim() === '' ? (spec.defaultBaseUrl ?? '') : form.base_url,
  };
  if (spec.apiKinds.length === 0) return next;
  const offered: readonly CustomLlmApiKind[] = spec.apiKinds;
  const kept = form.api_kinds.filter(apiKind => offered.includes(apiKind));
  return withApiKinds(next, kept.length > 0 ? kept : [offered[0]]);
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

/** Sets the supported APIs, keeping the client API one of them. */
export function withApiKinds(
  form: PrivateProviderForm,
  apiKinds: CustomLlmApiKind[]
): PrivateProviderForm {
  const clientApi = apiKinds.includes(form.client_api) ? form.client_api : apiKinds[0];
  return { ...form, api_kinds: apiKinds, client_api: clientApi ?? form.client_api };
}

/** The APIs a model is served over, which its type and its endpoint or family decide. */
export function getModelApiKinds(
  row: PrivateModelRow,
  form: Pick<PrivateProviderForm, 'type' | 'api_kinds'>
): CustomLlmApiKind[] {
  switch (form.type) {
    case 'openai-compatible':
    case 'azure':
    case 'custom':
      return form.api_kinds;
    case 'anthropic-compatible':
      return ['messages'];
    case 'mistral':
      return ['chat_completions'];
    case 'bedrock':
      return [BEDROCK_ENDPOINT_API_KINDS[getModelBedrockEndpoint(row)]];
    case 'vertex':
      return [VERTEX_FAMILY_API_KINDS[getModelVertexFamily(row)]];
  }
}

/** The extra headers that mean something to these APIs. */
export function getExtraHeaderNames(
  type: ByokPrivateProviderType,
  apiKinds: readonly CustomLlmApiKind[]
): string[] {
  return BYOK_PRIVATE_PROVIDER_EXTRA_HEADER_NAMES.filter(name => {
    if (name.startsWith('openai-')) return apiKinds.some(apiKind => apiKind !== 'messages');
    if (name.startsWith('anthropic-')) return apiKinds.includes('messages');
    if (name === 'x-goog-user-project') return type === 'vertex' || type === 'custom';
    return true;
  });
}

/**
 * Whether the provider can list its models (`getByokPrivateProviderModelsUrl`): Azure lists its
 * base catalog rather than the resource's deployments, Vertex AI has no such list, and a full
 * request URL is no API root.
 */
export function canImportPrivateProviderModels(
  form: Pick<PrivateProviderForm, 'type' | 'disable_url_suffix'>
): boolean {
  switch (form.type) {
    case 'azure':
    case 'vertex':
      return false;
    case 'custom':
      return !form.disable_url_suffix;
    default:
      return true;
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
  fullRequestUrl: boolean;
  importModels: boolean;
  /** Each model's Bedrock endpoint. */
  modelEndpoint: boolean;
  /** Each model's Vertex AI family. */
  modelFamily: boolean;
  reasoningEffortMap: boolean;
  extraHeaderNames: string[];
};

/** Which private provider settings apply to the form's type and settings; the others are hidden. */
export function getProviderFieldVisibility(form: PrivateProviderForm): ProviderFieldVisibility {
  const spec = PRIVATE_PROVIDER_TYPE_SPECS[form.type];
  const standard = hasStandardFormat(form.type);
  const apiKinds = standard
    ? form.api_kinds
    : [...new Set(form.models.flatMap(row => getModelApiKinds(row, form)))];
  return {
    baseUrl: form.type !== 'bedrock' && form.type !== 'vertex',
    region: form.type === 'bedrock',
    vertexLocation: form.type === 'vertex',
    apiKinds: spec.apiKinds.length > 0 ? spec.apiKinds : null,
    credentialsTypes: spec.credentialsTypes.length > 1 ? spec.credentialsTypes : null,
    clientApi: standard && form.api_kinds.length > 1,
    reasoningFormat: standard && form.api_kinds.includes('chat_completions'),
    promptCacheKey: standard && sendsPromptCacheKeyOver(form.api_kinds),
    fullRequestUrl: form.type === 'custom',
    importModels: canImportPrivateProviderModels(form),
    modelEndpoint: form.type === 'bedrock',
    modelFamily: form.type === 'vertex',
    reasoningEffortMap:
      form.reasoning_effort_map.length > 0 ||
      form.models.some(row => row.flags.includes('reasoning')),
    extraHeaderNames: getExtraHeaderNames(form.type, apiKinds),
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
    visible.clientApi && form.client_api !== form.api_kinds[0],
    visible.reasoningFormat && form.reasoning_format !== DEFAULT_PRIVATE_PROVIDER_REASONING_FORMAT,
    visible.promptCacheKey && form.send_prompt_cache_key,
    visible.fullRequestUrl && form.disable_url_suffix,
    form.extra_headers.length > 0,
    form.extra_body.trim() !== '',
    form.remove_from_body.trim() !== '',
    form.reasoning_effort_map.length > 0,
  ].filter(Boolean).length;
}

export type ModelFieldVisibility = {
  endpoint: boolean;
  family: boolean;
  reasoningOptions: boolean;
  reasoningEffortMap: boolean;
  extraHeaderNames: string[];
};

/** Which model settings apply. An override that is set always shows, so it can be seen and cleared. */
export function getModelFieldVisibility(
  row: PrivateModelRow,
  form: PrivateProviderForm
): ModelFieldVisibility {
  const reasoning = row.flags.includes('reasoning');
  return {
    endpoint: form.type === 'bedrock',
    family: form.type === 'vertex',
    reasoningOptions: reasoning,
    reasoningEffortMap: reasoning || row.reasoning_effort_map !== null,
    extraHeaderNames: getExtraHeaderNames(form.type, getModelApiKinds(row, form)),
  };
}

/** The overrides a model sets; the model editor's advanced section opens when there are any. */
export function countModelOverrides(row: PrivateModelRow): number {
  return [
    row.serve_catalog_models !== null,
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
