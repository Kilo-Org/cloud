import type {
  ByokPrivateProviderRequestFormat,
  CustomLlmApiKind,
  CustomLlmProvider,
} from '@kilocode/db/schema-types';
import {
  CLIENT_PROVIDER_OF_API_KIND,
  PRIVATE_PROVIDER_API_KINDS,
  PRIVATE_PROVIDER_EXTRA_HEADER_NAMES,
  getRoutesInheriting,
  sendsPromptCacheKeyOver,
  settingsForRequestFormat,
  toPrivateProviderForm,
  type ByokPrivateProviderCredentialsType,
  type PrivateModelRow,
  type PrivateProviderForm,
} from '@/lib/byok/private-provider-form';

/**
 * The kind of upstream a private provider is, as the form presents it. It is not stored: it only
 * decides which settings the form offers, and is inferred again from a saved definition.
 */
export const PRIVATE_PROVIDER_KINDS = [
  'openai',
  'anthropic',
  'azure',
  'bedrock',
  'vertex',
  'custom',
] as const;

export type PrivateProviderKind = (typeof PRIVATE_PROVIDER_KINDS)[number];

type PrivateProviderKindSpec = {
  label: string;
  /** The APIs a `standard` request format may choose from; a single one is fixed. */
  apiKinds: readonly CustomLlmApiKind[];
  /** The first is the default. */
  credentialsTypes: readonly ByokPrivateProviderCredentialsType[];
  /** The first is the default. */
  requestFormats: readonly ByokPrivateProviderRequestFormat[];
  /** Whether the base URL may be a full request URL, such as an Azure deployment URL. */
  fullRequestUrl: boolean;
  /**
   * Whether `GET <base URL>/models` lists the models requests can use. Azure lists its base catalog
   * rather than the resource's deployments, and Vertex AI has no such list.
   */
  listsModels: boolean;
};

export const PRIVATE_PROVIDER_KIND_SPECS: Record<PrivateProviderKind, PrivateProviderKindSpec> = {
  openai: {
    label: 'OpenAI-compatible',
    apiKinds: ['chat_completions', 'responses'],
    credentialsTypes: ['api_key', 'x-api-key'],
    requestFormats: ['standard'],
    fullRequestUrl: true,
    listsModels: true,
  },
  anthropic: {
    label: 'Anthropic-compatible',
    apiKinds: ['messages'],
    credentialsTypes: ['x-api-key', 'api_key'],
    requestFormats: ['standard'],
    fullRequestUrl: false,
    listsModels: true,
  },
  azure: {
    label: 'Azure OpenAI or Foundry',
    apiKinds: PRIVATE_PROVIDER_API_KINDS,
    credentialsTypes: ['api_key', 'x-api-key'],
    requestFormats: ['standard'],
    fullRequestUrl: true,
    listsModels: false,
  },
  bedrock: {
    label: 'Amazon Bedrock',
    apiKinds: PRIVATE_PROVIDER_API_KINDS,
    credentialsTypes: ['aws_bedrock', 'api_key'],
    requestFormats: ['standard'],
    fullRequestUrl: false,
    listsModels: true,
  },
  vertex: {
    label: 'Google Vertex AI',
    apiKinds: ['chat_completions'],
    credentialsTypes: ['service_account', 'api_key', 'x-api-key'],
    requestFormats: ['vertex-anthropic', 'vertex-mistral', 'standard'],
    fullRequestUrl: false,
    listsModels: false,
  },
  custom: {
    label: 'Custom',
    apiKinds: PRIVATE_PROVIDER_API_KINDS,
    credentialsTypes: ['api_key', 'x-api-key', 'aws_bedrock', 'service_account'],
    requestFormats: ['standard', 'vertex-anthropic', 'vertex-mistral'],
    fullRequestUrl: true,
    listsModels: true,
  },
};

function hostOf(url: string): string | null {
  try {
    return new URL(url.trim()).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Whether the kind can show every setting the form has without hiding a chosen one. */
function fits(kind: PrivateProviderKind, form: PrivateProviderForm): boolean {
  const spec = PRIVATE_PROVIDER_KIND_SPECS[kind];
  if (!spec.requestFormats.includes(form.request_format)) return false;
  if (form.disable_url_suffix && !spec.fullRequestUrl) return false;
  if (form.models.some(row => row.request_format !== null) && spec.requestFormats.length === 1) {
    return false;
  }
  const offered = (apiKinds: readonly CustomLlmApiKind[]) =>
    apiKinds.every(apiKind => spec.apiKinds.includes(apiKind));
  if (form.models.some(row => row.api_kinds !== null && !offered(row.api_kinds))) return false;
  return form.request_format !== 'standard' || offered(form.api_kinds);
}

/**
 * The kind a form's settings describe: by its request format and host first, then by its APIs.
 * Settings no specific kind can show make it `custom`, so nothing set is hidden.
 */
export function inferPrivateProviderKind(
  form: PrivateProviderForm,
  credentialsType?: ByokPrivateProviderCredentialsType
): PrivateProviderKind {
  const host = hostOf(form.base_url) ?? '';
  const candidates: PrivateProviderKind[] = [];
  if (credentialsType === 'aws_bedrock') candidates.push('bedrock');
  if (credentialsType === 'service_account') candidates.push('vertex');
  if (
    form.request_format !== 'standard' ||
    form.models.some(row => row.request_format !== null && row.request_format !== 'standard') ||
    host.endsWith('aiplatform.googleapis.com')
  ) {
    candidates.push('vertex');
  }
  if (/^bedrock-(runtime|mantle)\./.test(host)) candidates.push('bedrock');
  if (/\.(openai\.azure\.com|services\.ai\.azure\.com|cognitiveservices\.azure\.com)$/.test(host)) {
    candidates.push('azure');
  }
  if (credentialsType !== 'aws_bedrock' && credentialsType !== 'service_account') {
    candidates.push('anthropic', 'openai');
  }
  return candidates.find(kind => fits(kind, form)) ?? 'custom';
}

/** The default API of a list: the client provider follows the first API, in the order shown. */
function defaultClientProvider(apiKinds: readonly CustomLlmApiKind[]) {
  const first = PRIVATE_PROVIDER_API_KINDS.find(apiKind => apiKinds.includes(apiKind));
  return first ? CLIENT_PROVIDER_OF_API_KIND[first] : null;
}

function callsOneOf(clientProvider: CustomLlmProvider, apiKinds: readonly CustomLlmApiKind[]) {
  return apiKinds.some(apiKind => CLIENT_PROVIDER_OF_API_KIND[apiKind] === clientProvider);
}

/**
 * Sets the supported APIs, keeping the preferred client API one of them. Settings that depend on
 * the APIs, such as the prompt cache key, stay: models may still use them, and saving drops the
 * ones no route can use.
 */
export function withApiKinds(
  form: PrivateProviderForm,
  apiKinds: CustomLlmApiKind[]
): PrivateProviderForm {
  return {
    ...form,
    api_kinds: apiKinds,
    client_provider: callsOneOf(form.client_provider, apiKinds)
      ? form.client_provider
      : (defaultClientProvider(apiKinds) ?? form.client_provider),
  };
}

/**
 * Sets a model's own supported APIs, or clears them with null. When the client API the model would
 * use is not among them, the model gets its own client API for the first of them.
 */
export function withModelApiKinds(
  row: PrivateModelRow,
  form: PrivateProviderForm,
  apiKinds: CustomLlmApiKind[] | null
): PrivateModelRow {
  if (apiKinds === null || callsOneOf(row.client_provider ?? form.client_provider, apiKinds)) {
    return { ...row, api_kinds: apiKinds };
  }
  return {
    ...row,
    api_kinds: apiKinds,
    client_provider: defaultClientProvider(apiKinds) ?? row.client_provider,
  };
}

/**
 * Switches the form to a kind: the given request format, else a Vertex AI format the kind also
 * offers, else the kind's default format; APIs the kind offers; and no full request URL where it
 * has none. Settings the kind still offers stay as they are.
 */
export function applyPrivateProviderKind(
  form: PrivateProviderForm,
  kind: PrivateProviderKind,
  requestFormat?: ByokPrivateProviderRequestFormat
): PrivateProviderForm {
  const spec = PRIVATE_PROVIDER_KIND_SPECS[kind];
  const keepsFormat =
    form.request_format !== 'standard' && spec.requestFormats.includes(form.request_format);
  const format =
    requestFormat && spec.requestFormats.includes(requestFormat)
      ? requestFormat
      : keepsFormat
        ? form.request_format
        : spec.requestFormats[0];
  const next: PrivateProviderForm = {
    ...form,
    request_format: format,
    disable_url_suffix: spec.fullRequestUrl && form.disable_url_suffix,
  };
  const decided = settingsForRequestFormat(format);
  if (decided) return { ...next, ...decided };
  const kept = form.api_kinds.filter(apiKind => spec.apiKinds.includes(apiKind));
  return withApiKinds(next, kept.length > 0 ? kept : [spec.apiKinds[0]]);
}

/** The credentials type a kind starts with, unless the current one is among its types. */
export function credentialsTypeForKind(
  kind: PrivateProviderKind,
  current: ByokPrivateProviderCredentialsType
): ByokPrivateProviderCredentialsType {
  const types = PRIVATE_PROVIDER_KIND_SPECS[kind].credentialsTypes;
  return types.includes(current) ? current : types[0];
}

/** The extra headers that mean something to these APIs. */
export function getExtraHeaderNames(
  kind: PrivateProviderKind,
  apiKinds: readonly CustomLlmApiKind[]
): string[] {
  return PRIVATE_PROVIDER_EXTRA_HEADER_NAMES.filter(name => {
    if (name.startsWith('openai-')) return apiKinds.some(apiKind => apiKind !== 'messages');
    if (name.startsWith('anthropic-')) return apiKinds.includes('messages');
    if (name === 'x-goog-user-project') return kind === 'vertex' || kind === 'custom';
    return true;
  });
}

export type ProviderFieldVisibility = {
  /** The request formats to choose from, when there is a choice. */
  requestFormats: readonly ByokPrivateProviderRequestFormat[] | null;
  /** The APIs to choose from, when there is a choice. */
  apiKinds: readonly CustomLlmApiKind[] | null;
  /** The credentials types to choose from, when there is a choice. */
  credentialsTypes: readonly ByokPrivateProviderCredentialsType[] | null;
  /** Whether the credentials type is an advanced setting rather than a basic one. */
  credentialsTypeIsAdvanced: boolean;
  clientProvider: boolean;
  reasoningFormat: boolean;
  promptCacheKey: boolean;
  fullRequestUrl: boolean;
  importFromModels: boolean;
  reasoningEffortMap: boolean;
  extraHeaderNames: string[];
};

/** Which private provider settings apply, given the kind and the other settings. */
export function getProviderFieldVisibility(
  form: PrivateProviderForm,
  kind: PrivateProviderKind
): ProviderFieldVisibility {
  const spec = PRIVATE_PROVIDER_KIND_SPECS[kind];
  const standard = form.request_format === 'standard';
  const fullUrlRoutes = getRoutesInheriting(form, 'disable_url_suffix');
  return {
    requestFormats: spec.requestFormats.length > 1 ? spec.requestFormats : null,
    apiKinds: standard && spec.apiKinds.length > 1 ? spec.apiKinds : null,
    credentialsTypes: spec.credentialsTypes.length > 1 ? spec.credentialsTypes : null,
    credentialsTypeIsAdvanced: kind !== 'custom',
    clientProvider: standard && form.api_kinds.length > 1,
    // These show while the provider default or any model that inherits them can use them.
    reasoningFormat: getRoutesInheriting(form, 'reasoning_format').some(apiKinds =>
      apiKinds.includes('chat_completions')
    ),
    promptCacheKey: getRoutesInheriting(form, 'send_prompt_cache_key').some(
      sendsPromptCacheKeyOver
    ),
    fullRequestUrl:
      fullUrlRoutes.length > 0 &&
      ((spec.fullRequestUrl && fullUrlRoutes.some(apiKinds => apiKinds.length === 1)) ||
        form.disable_url_suffix),
    importFromModels: spec.listsModels && standard && !form.disable_url_suffix,
    reasoningEffortMap:
      form.reasoning_effort_map.length > 0 ||
      form.models.some(row => row.flags.includes('reasoning')),
    extraHeaderNames: getExtraHeaderNames(kind, form.api_kinds),
  };
}

const DEFAULT_REASONING_FORMAT = toPrivateProviderForm(null).reasoning_format;

/** How many of the advanced private provider settings that apply differ from their defaults. */
export function countAdvancedProviderSettings(
  form: PrivateProviderForm,
  kind: PrivateProviderKind
): number {
  const visible = getProviderFieldVisibility(form, kind);
  return [
    visible.clientProvider && form.client_provider !== defaultClientProvider(form.api_kinds),
    visible.reasoningFormat && form.reasoning_format !== DEFAULT_REASONING_FORMAT,
    visible.promptCacheKey && form.send_prompt_cache_key,
    visible.fullRequestUrl && form.disable_url_suffix,
    form.extra_headers.length > 0,
    form.extra_body.trim() !== '',
    form.remove_from_body.trim() !== '',
    form.reasoning_effort_map.length > 0,
  ].filter(Boolean).length;
}

export type ModelFieldVisibility = {
  requestFormats: readonly ByokPrivateProviderRequestFormat[] | null;
  apiKinds: readonly CustomLlmApiKind[] | null;
  clientProvider: boolean;
  reasoningFormat: boolean;
  promptCacheKey: boolean;
  fullRequestUrl: boolean;
  reasoningOptions: boolean;
  reasoningEffortMap: boolean;
  extraHeaderNames: string[];
};

/** The APIs a model is served over: its request format's, else its own, else the provider's. */
export function getModelApiKinds(
  row: PrivateModelRow,
  form: PrivateProviderForm
): CustomLlmApiKind[] {
  const format = row.request_format ?? form.request_format;
  return settingsForRequestFormat(format)?.api_kinds ?? row.api_kinds ?? form.api_kinds;
}

/**
 * Which model overrides apply, given the kind, the provider settings and the model's own. An
 * override that is set always shows, so it can be seen and cleared.
 */
export function getModelFieldVisibility(
  row: PrivateModelRow,
  form: PrivateProviderForm,
  kind: PrivateProviderKind
): ModelFieldVisibility {
  const spec = PRIVATE_PROVIDER_KIND_SPECS[kind];
  const standard = (row.request_format ?? form.request_format) === 'standard';
  const apiKinds = getModelApiKinds(row, form);
  const reasoning = row.flags.includes('reasoning');
  // The kind's choices, and every API the model saved, so none is kept out of sight.
  const offered = spec.apiKinds.length > 1 ? spec.apiKinds : PRIVATE_PROVIDER_API_KINDS;
  const apiChoices = PRIVATE_PROVIDER_API_KINDS.filter(
    apiKind => offered.includes(apiKind) || !!row.api_kinds?.includes(apiKind)
  );
  return {
    requestFormats:
      spec.requestFormats.length > 1
        ? spec.requestFormats
        : row.request_format !== null
          ? PRIVATE_PROVIDER_KIND_SPECS.custom.requestFormats
          : null,
    apiKinds: standard && (spec.apiKinds.length > 1 || row.api_kinds !== null) ? apiChoices : null,
    clientProvider:
      standard &&
      (apiKinds.length > 1 ||
        row.client_provider !== null ||
        !callsOneOf(form.client_provider, apiKinds)),
    reasoningFormat:
      standard && (apiKinds.includes('chat_completions') || row.reasoning_format !== null),
    promptCacheKey:
      standard && (sendsPromptCacheKeyOver(apiKinds) || row.send_prompt_cache_key !== null),
    fullRequestUrl:
      standard &&
      ((spec.fullRequestUrl && (apiKinds.length === 1 || form.disable_url_suffix)) ||
        row.disable_url_suffix !== null),
    reasoningOptions: reasoning,
    reasoningEffortMap: reasoning || row.reasoning_effort_map !== null,
    extraHeaderNames: getExtraHeaderNames(kind, apiKinds),
  };
}

/** The overrides a model sets; the model editor's advanced section opens when there are any. */
export function countModelOverrides(row: PrivateModelRow): number {
  return [
    row.base_url.trim() !== '',
    row.serve_catalog_models !== null,
    row.request_format !== null,
    row.api_kinds !== null,
    row.client_provider !== null,
    row.reasoning_format !== null,
    row.send_prompt_cache_key !== null,
    row.disable_url_suffix !== null,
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
