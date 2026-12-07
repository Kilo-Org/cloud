import {
  BYOK_PRIVATE_PROVIDER_EXTRA_HEADER_NAMES,
  BYOK_PRIVATE_PROVIDER_MAX_MODELS,
  BYOK_PRIVATE_PROVIDER_REQUEST_FORMAT_API_KINDS,
  CustomLlmApiKindSchema,
  getCustomLlmClientApiKind,
  ByokPrivateProviderCredentialsSchema,
  ByokPrivateProviderDefinitionSchema,
  ReasoningEffortSchema,
  type ByokPrivateProviderCredentials,
  type ByokPrivateProviderDefinition,
  type ByokPrivateModel,
  type ByokPrivateProviderReasoningFormat,
  type ByokPrivateProviderRequestFormat,
  type CustomLlmApiKind,
  type CustomLlmProvider,
  type DirectByokModelFlag,
  type ReasoningEffort,
  type ReasoningEffortMap,
  type ReasoningOption,
} from '@kilocode/db/schema-types';
import type * as z from 'zod';
import { formatZodIssues } from '@/lib/zod/format-zod-error';
import { API_KIND_LABELS } from '@/lib/api-kind-labels';
import type {
  ImportedByokPrivateModel,
  ProposedByokPrivateProviderDefinition,
} from '@/lib/byok/types';
import { uniqueModelId } from '@/lib/byok/private-provider-model-id';

export type ByokPrivateProviderCredentialsType = ByokPrivateProviderCredentials['type'];

export const PRIVATE_PROVIDER_API_KINDS = CustomLlmApiKindSchema.options;

/** The AI SDK providers clients may use, in the order of the APIs they call. */
export const PRIVATE_PROVIDER_CLIENT_PROVIDERS = [
  'openrouter',
  'anthropic',
  'openai',
] as const satisfies readonly CustomLlmProvider[];

/** A client provider is named after the API it calls. */
export function privateProviderClientProviderLabel(provider: CustomLlmProvider): string {
  return API_KIND_LABELS[getCustomLlmClientApiKind(provider)];
}

export const PRIVATE_PROVIDER_EXTRA_HEADER_NAMES = BYOK_PRIVATE_PROVIDER_EXTRA_HEADER_NAMES;

export const PRIVATE_PROVIDER_REASONING_EFFORTS = ReasoningEffortSchema.options;

export const PRIVATE_PROVIDER_REASONING_FORMAT_LABELS = {
  'reasoning-details': 'OpenRouter reasoning_details',
  'reasoning-content': 'reasoning_content',
  reasoning: 'reasoning',
  'gemini-thought': 'Gemini thought signatures',
  'mistral-thinking': 'Mistral thinking chunks',
} as const satisfies Record<ByokPrivateProviderReasoningFormat, string>;

export const PRIVATE_PROVIDER_REQUEST_FORMAT_LABELS = {
  standard: 'Standard (base URL + API path)',
  'vertex-anthropic': 'Vertex AI Claude (rawPredict)',
  'vertex-mistral': 'Vertex AI Mistral (rawPredict)',
} as const satisfies Record<ByokPrivateProviderRequestFormat, string>;

/** The client provider that calls each API; the inverse of `getCustomLlmClientApiKind`. */
export const CLIENT_PROVIDER_OF_API_KIND = {
  chat_completions: 'openrouter',
  messages: 'anthropic',
  responses: 'openai',
} as const satisfies Record<CustomLlmApiKind, CustomLlmProvider>;

/**
 * The supported APIs and preferred client API a request format decides. `standard` leaves them to
 * the user.
 */
export function settingsForRequestFormat(
  format: ByokPrivateProviderRequestFormat
): { api_kinds: CustomLlmApiKind[]; client_provider: CustomLlmProvider } | null {
  if (format === 'standard') return null;
  const apiKind = BYOK_PRIVATE_PROVIDER_REQUEST_FORMAT_API_KINDS[format];
  return { api_kinds: [apiKind], client_provider: CLIENT_PROVIDER_OF_API_KIND[apiKind] };
}

export const PRIVATE_PROVIDER_CREDENTIALS_TYPE_LABELS = {
  api_key: 'API key (Bearer)',
  'x-api-key': 'API key (x-api-key header)',
  aws_bedrock: 'AWS access keys',
  service_account: 'Google service account JSON',
} as const satisfies Record<ByokPrivateProviderCredentialsType, string>;

export type HeaderRow = { name: string; value: string };

/** An effort the upstream rejects and the effort sent instead; empty until chosen. */
export type EffortMapRow = { from: ReasoningEffort | ''; to: ReasoningEffort | '' };

export type PrivateModelRow = {
  /** A stable React key; not saved. */
  rowKey: string;
  id: string;
  internal_id: string;
  name: string;
  context_length: string;
  max_completion_tokens: string;
  /** Kept as stored, so flags the form does not edit, such as `recommended`, survive. */
  flags: DirectByokModelFlag[];
  /** Empty uses the private provider base URL. */
  base_url: string;
  /** Null uses the private provider setting. */
  request_format: ByokPrivateProviderRequestFormat | null;
  api_kinds: CustomLlmApiKind[] | null;
  client_provider: CustomLlmProvider | null;
  reasoning_format: ByokPrivateProviderReasoningFormat | null;
  send_prompt_cache_key: boolean | null;
  /** Null follows the key's catalog mode. */
  serve_catalog_models: boolean | null;
  /** The request option overrides below replace the private provider's entirely; null follows it. */
  disable_url_suffix: boolean | null;
  extra_headers: HeaderRow[] | null;
  /** JSON text; an empty override sends no extra body fields. */
  extra_body: string | null;
  /** One path per line. */
  remove_from_body: string | null;
  reasoning_effort_map: EffortMapRow[] | null;
  /** Null guesses the options from the model ID. */
  reasoning_options: ReasoningOption[] | null;
};

export type PrivateProviderForm = {
  name: string;
  base_url: string;
  request_format: ByokPrivateProviderRequestFormat;
  api_kinds: CustomLlmApiKind[];
  client_provider: CustomLlmProvider;
  reasoning_format: ByokPrivateProviderReasoningFormat;
  send_prompt_cache_key: boolean;
  disable_url_suffix: boolean;
  extra_headers: HeaderRow[];
  /** JSON text; empty sets none. */
  extra_body: string;
  /** One path per line. */
  remove_from_body: string;
  reasoning_effort_map: EffortMapRow[];
  models: PrivateModelRow[];
};

/** Only Chat Completions and Responses requests carry a `prompt_cache_key`. */
export function sendsPromptCacheKeyOver(apiKinds: readonly CustomLlmApiKind[]): boolean {
  return apiKinds.some(apiKind => apiKind === 'chat_completions' || apiKind === 'responses');
}

/** The private provider settings that only apply to models on the `standard` request format. */
export type StandardFormatSetting =
  | 'reasoning_format'
  | 'send_prompt_cache_key'
  | 'disable_url_suffix';

/**
 * The APIs of each route that uses a private provider's own value of a `standard`-format setting:
 * the provider default, when it is on `standard`, and every model on `standard` that does not
 * override the setting.
 */
export function getRoutesInheriting(
  form: Pick<PrivateProviderForm, 'request_format' | 'api_kinds' | 'models'>,
  setting: StandardFormatSetting
): CustomLlmApiKind[][] {
  const routes = form.request_format === 'standard' ? [form.api_kinds] : [];
  for (const row of form.models) {
    if ((row.request_format ?? form.request_format) !== 'standard') continue;
    if (row[setting] !== null) continue;
    routes.push(row.api_kinds ?? form.api_kinds);
  }
  return routes;
}

export type PrivateProviderCredentialsForm = {
  type: ByokPrivateProviderCredentialsType;
  api_key: string;
  region: string;
  access_key_id: string;
  secret_access_key: string;
  service_account_json: string;
};

export const EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM: PrivateProviderCredentialsForm = {
  type: 'api_key',
  api_key: '',
  region: '',
  access_key_id: '',
  secret_access_key: '',
  service_account_json: '',
};

let nextRowKey = 0;

function toHeaderRows(headers: Record<string, string>): HeaderRow[] {
  return Object.entries(headers).map(([name, value]) => ({ name, value }));
}

function toEffortMapRows(map: ReasoningEffortMap): EffortMapRow[] {
  return PRIVATE_PROVIDER_REASONING_EFFORTS.flatMap(from => {
    const to = map[from];
    return to ? [{ from, to }] : [];
  });
}

function toExtraBodyText(body: Record<string, unknown>): string {
  return JSON.stringify(body, null, 2);
}

/** One path per line, trimmed; blank lines are skipped. */
function parseRemoveFromBody(text: string): string[] {
  return text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '');
}

function optional<T, U>(value: T | undefined, convert: (value: T) => U): U | null {
  return value === undefined ? null : convert(value);
}

export function toPrivateModelRow(model?: ByokPrivateModel): PrivateModelRow {
  nextRowKey += 1;
  return {
    rowKey: `model-${nextRowKey}`,
    id: model?.id ?? '',
    internal_id: model?.internal_id ?? '',
    name: model?.name ?? '',
    context_length: model ? String(model.context_length) : '',
    max_completion_tokens: model ? String(model.max_completion_tokens) : '',
    flags: [...(model?.flags ?? [])],
    base_url: model?.base_url ?? '',
    request_format: model?.request_format ?? null,
    api_kinds: model?.api_kinds ?? null,
    client_provider: model?.client_provider ?? null,
    reasoning_format: model?.reasoning_format ?? null,
    send_prompt_cache_key: model?.send_prompt_cache_key ?? null,
    serve_catalog_models: model?.serve_catalog_models ?? null,
    disable_url_suffix: model?.disable_url_suffix ?? null,
    extra_headers: optional(model?.extra_headers, toHeaderRows),
    extra_body: optional(model?.extra_body, toExtraBodyText),
    remove_from_body: optional(model?.remove_from_body, paths => paths.join('\n')),
    reasoning_effort_map: optional(model?.reasoning_effort_map, toEffortMapRows),
    reasoning_options: model?.reasoning_options ?? null,
  };
}

export function toPrivateProviderForm(
  definition: ByokPrivateProviderDefinition | null
): PrivateProviderForm {
  if (!definition) {
    return {
      name: '',
      base_url: '',
      request_format: 'standard',
      api_kinds: ['chat_completions'],
      client_provider: 'openrouter',
      // Most OpenAI-compatible upstreams speak `reasoning_content` and reject OpenRouter's
      // `reasoning` object, which `reasoning-details` sends as is.
      reasoning_format: 'reasoning-content',
      send_prompt_cache_key: false,
      disable_url_suffix: false,
      extra_headers: [],
      extra_body: '',
      remove_from_body: '',
      reasoning_effort_map: [],
      models: [toPrivateModelRow()],
    };
  }
  return {
    name: definition.name,
    base_url: definition.base_url,
    request_format: definition.request_format ?? 'standard',
    api_kinds: definition.api_kinds,
    client_provider: definition.client_provider,
    reasoning_format: definition.reasoning_format,
    send_prompt_cache_key: definition.send_prompt_cache_key ?? false,
    disable_url_suffix: definition.disable_url_suffix ?? false,
    extra_headers: toHeaderRows(definition.extra_headers ?? {}),
    extra_body: definition.extra_body ? toExtraBodyText(definition.extra_body) : '',
    remove_from_body: (definition.remove_from_body ?? []).join('\n'),
    reasoning_effort_map: toEffortMapRows(definition.reasoning_effort_map ?? {}),
    models: definition.models.map(toPrivateModelRow),
  };
}

export function setPrivateModelFlag(
  flags: readonly DirectByokModelFlag[],
  flag: DirectByokModelFlag,
  enabled: boolean
): DirectByokModelFlag[] {
  const others = flags.filter(candidate => candidate !== flag);
  return enabled ? [...others, flag] : others;
}

export const DEFAULT_REASONING_OPTIONS: ReasoningOption[] = [
  { type: 'effort', values: ['low', 'medium', 'high'] },
];

type ReasoningOptionValue = Extract<ReasoningOption, { type: 'effort' }>['values'][number];

function isEffort(value: ReasoningOptionValue): value is ReasoningEffort {
  return ReasoningEffortSchema.safeParse(value).success;
}

function joinReasoningOptions(values: ReasoningOptionValue[], toggle: boolean): ReasoningOption[] {
  return [
    ...(values.length > 0 ? [{ type: 'effort' as const, values }] : []),
    ...(toggle ? [{ type: 'toggle' as const }] : []),
  ];
}

function getEffortOptionValues(options: readonly ReasoningOption[]): ReasoningOptionValue[] {
  return options.flatMap(option => (option.type === 'effort' ? option.values : []));
}

/** The reasoning efforts an explicit option list offers; `default` and null values are not shown. */
export function getReasoningOptionEfforts(options: readonly ReasoningOption[]): ReasoningEffort[] {
  return getEffortOptionValues(options).filter(isEffort);
}

export function hasReasoningToggleOption(options: readonly ReasoningOption[]): boolean {
  return options.some(option => option.type === 'toggle');
}

/** Whether the list offers anything; an effort option without values offers nothing. */
export function hasReasoningOptionChoice(options: readonly ReasoningOption[]): boolean {
  return hasReasoningToggleOption(options) || getEffortOptionValues(options).length > 0;
}

export function setReasoningOptionEffort(
  options: readonly ReasoningOption[],
  effort: ReasoningEffort,
  enabled: boolean
): ReasoningOption[] {
  const values = getEffortOptionValues(options);
  const efforts = new Set(values.filter(isEffort));
  if (enabled) efforts.add(effort);
  else efforts.delete(effort);
  return joinReasoningOptions(
    [
      ...values.filter(value => !isEffort(value)),
      ...PRIVATE_PROVIDER_REASONING_EFFORTS.filter(candidate => efforts.has(candidate)),
    ],
    hasReasoningToggleOption(options)
  );
}

export function setReasoningToggleOption(
  options: readonly ReasoningOption[],
  enabled: boolean
): ReasoningOption[] {
  return joinReasoningOptions(getEffortOptionValues(options), enabled);
}

function toNumber(value: string): number {
  return value.trim() === '' ? Number.NaN : Number(value);
}

type ProviderSettings = Pick<
  PrivateProviderForm,
  'request_format' | 'api_kinds' | 'client_provider'
>;

type Fail = (field: string, message: string) => void;

function buildHeaders(rows: readonly HeaderRow[], fail: Fail): Record<string, string> | undefined {
  const headers: Record<string, string> = {};
  const seen = new Set<string>();
  let valid = true;
  for (const row of rows) {
    const name = row.name.trim();
    const value = row.value.trim();
    if (name === '' && value === '') continue;
    const problem =
      name === ''
        ? 'choose a header name for each value'
        : value === ''
          ? `enter a value for ${name}`
          : seen.has(name.toLowerCase())
            ? `${name} is set more than once`
            : null;
    if (problem) {
      fail('extra_headers', problem);
      valid = false;
      continue;
    }
    seen.add(name.toLowerCase());
    headers[name] = value;
  }
  return valid ? headers : undefined;
}

function buildExtraBody(text: string, fail: Fail): Record<string, unknown> | undefined {
  if (text.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    fail(
      'extra_body',
      `not valid JSON (${error instanceof Error ? error.message : 'syntax error'})`
    );
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    fail('extra_body', 'must be a JSON object, such as {"top_k": 40}');
    return undefined;
  }
  return parsed as Record<string, unknown>;
}

function buildEffortMap(rows: readonly EffortMapRow[], fail: Fail): ReasoningEffortMap | undefined {
  const map: ReasoningEffortMap = {};
  let valid = true;
  for (const row of rows) {
    if (row.from === '' && row.to === '') continue;
    const problem =
      row.from === '' || row.to === ''
        ? 'choose both efforts of each row'
        : map[row.from]
          ? `${row.from} is mapped more than once`
          : null;
    if (problem) {
      fail('reasoning_effort_map', problem);
      valid = false;
      continue;
    }
    if (row.from !== '' && row.to !== '') map[row.from] = row.to;
  }
  return valid ? map : undefined;
}

/**
 * A model as saved. A model on a Vertex AI request format saves only the API settings that differ
 * from what it inherits, and none of the settings the format does not use.
 */
function toPrivateModel(
  row: PrivateModelRow,
  provider: ProviderSettings,
  fail: Fail
): Record<string, unknown> {
  const extraHeaders = row.extra_headers && buildHeaders(row.extra_headers, fail);
  const extraBody = row.extra_body === null ? undefined : buildExtraBody(row.extra_body, fail);
  const effortMap = row.reasoning_effort_map && buildEffortMap(row.reasoning_effort_map, fail);
  let reasoningOptions: ReasoningOption[] | undefined;
  if (row.reasoning_options && row.flags.includes('reasoning')) {
    if (hasReasoningOptionChoice(row.reasoning_options)) reasoningOptions = row.reasoning_options;
    else {
      fail(
        'reasoning_options',
        'select an effort or the on/off option, or follow the guess from the model ID'
      );
    }
  }
  const decided = settingsForRequestFormat(row.request_format ?? provider.request_format);
  const apiSettings = decided
    ? {
        ...(!sameApiKinds(decided.api_kinds, provider.api_kinds) && {
          api_kinds: decided.api_kinds,
        }),
        ...(decided.client_provider !== provider.client_provider && {
          client_provider: decided.client_provider,
        }),
      }
    : {
        ...(row.api_kinds && { api_kinds: row.api_kinds }),
        ...(row.client_provider && { client_provider: row.client_provider }),
        ...(row.reasoning_format && { reasoning_format: row.reasoning_format }),
        ...(row.send_prompt_cache_key !== null && {
          send_prompt_cache_key: row.send_prompt_cache_key,
        }),
        ...(row.disable_url_suffix !== null && { disable_url_suffix: row.disable_url_suffix }),
      };
  return {
    id: row.id.trim(),
    internal_id: row.internal_id.trim(),
    ...(row.name.trim() && { name: row.name.trim() }),
    context_length: toNumber(row.context_length),
    max_completion_tokens: toNumber(row.max_completion_tokens),
    ...(row.flags.length > 0 && { flags: row.flags }),
    ...(row.serve_catalog_models !== null && { serve_catalog_models: row.serve_catalog_models }),
    ...(row.base_url.trim() && { base_url: row.base_url.trim() }),
    ...(row.request_format && { request_format: row.request_format }),
    ...apiSettings,
    ...(extraHeaders && { extra_headers: extraHeaders }),
    ...(extraBody && { extra_body: extraBody }),
    ...(row.remove_from_body !== null && {
      remove_from_body: parseRemoveFromBody(row.remove_from_body),
    }),
    ...(effortMap && { reasoning_effort_map: effortMap }),
    ...(reasoningOptions && { reasoning_options: reasoningOptions }),
  };
}

const FIELD_LABELS: Record<string, string> = {
  name: 'Name',
  base_url: 'Base URL',
  request_format: 'Request format',
  api_kinds: 'Supported APIs',
  client_provider: 'Preferred client API',
  reasoning_format: 'Reasoning format',
  send_prompt_cache_key: 'Send prompt cache key',
  disable_url_suffix: 'Use the base URL as the full request URL',
  extra_headers: 'Extra headers',
  extra_body: 'Extra body fields',
  remove_from_body: 'Remove from body',
  reasoning_effort_map: 'Reasoning effort map',
  reasoning_options: 'Reasoning options',
  models: 'Models',
  id: 'Model ID',
  internal_id: 'Upstream model ID',
  context_length: 'Context window',
  max_completion_tokens: 'Max output tokens',
  serve_catalog_models: 'Kilo catalog model ID',
};

function describeModel(form: PrivateProviderForm, index: number): string {
  const modelId = form.models[index]?.id.trim();
  return `Model ${index + 1}${modelId ? ` (${modelId})` : ''}`;
}

/** The label of a field, with the entry that a nested issue is about when its message lacks it. */
function describeField(
  field: string,
  rest: readonly PropertyKey[],
  message: string,
  removeFromBody: string
): string {
  const label = FIELD_LABELS[field] ?? field;
  const [entry] = rest;
  if (field === 'remove_from_body' && typeof entry === 'number') {
    const path = parseRemoveFromBody(removeFromBody)[entry];
    return path === undefined ? label : `${label}, ${path}`;
  }
  if (
    (field === 'extra_headers' || field === 'extra_body') &&
    typeof entry === 'string' &&
    !message.includes(entry)
  ) {
    return `${label}, ${entry}`;
  }
  return label;
}

function describeIssue(issue: z.core.$ZodIssue, form: PrivateProviderForm): string {
  const [first, index, field, ...rest] = issue.path;
  if (first === 'models' && typeof index === 'number') {
    const model = describeModel(form, index);
    if (typeof field !== 'string') return `${model}: ${issue.message}`;
    const removeFromBody = form.models[index]?.remove_from_body ?? '';
    return `${model}, ${describeField(field, rest, issue.message, removeFromBody)}: ${issue.message}`;
  }
  if (typeof first === 'string') {
    const rest = issue.path.slice(1);
    const label = describeField(first, rest, issue.message, form.remove_from_body);
    return `${label}: ${issue.message}`;
  }
  return formatZodIssues([issue]).join('\n');
}

export type BuildResult<T> = { success: true; data: T } | { success: false; errors: string[] };

export function buildPrivateProviderDefinition(
  form: PrivateProviderForm
): BuildResult<ByokPrivateProviderDefinition> {
  // A Vertex AI request format decides the APIs. Its models do not use the reasoning format,
  // prompt cache key or full request URL, but models it serves on `standard` may.
  const decided = settingsForRequestFormat(form.request_format);
  const provider: ProviderSettings = {
    request_format: form.request_format,
    api_kinds: decided?.api_kinds ?? form.api_kinds,
    client_provider: decided?.client_provider ?? form.client_provider,
  };
  const localErrors: string[] = [];
  const failProvider: Fail = (field, message) =>
    localErrors.push(`${FIELD_LABELS[field]}: ${message}`);
  const extraHeaders = buildHeaders(form.extra_headers, failProvider);
  const extraBody = buildExtraBody(form.extra_body, failProvider);
  const effortMap = buildEffortMap(form.reasoning_effort_map, failProvider);
  const removeFromBody = parseRemoveFromBody(form.remove_from_body);
  const models = form.models.map((row, index) =>
    toPrivateModel(row, provider, (field, message) =>
      localErrors.push(`${describeModel(form, index)}, ${FIELD_LABELS[field]}: ${message}`)
    )
  );
  const result = ByokPrivateProviderDefinitionSchema.safeParse({
    name: form.name,
    base_url: form.base_url.trim(),
    ...(form.request_format !== 'standard' && { request_format: form.request_format }),
    api_kinds: provider.api_kinds,
    client_provider: provider.client_provider,
    // Settings no route can use are saved as their defaults, so nothing hidden persists.
    reasoning_format: getRoutesInheriting(form, 'reasoning_format').some(apiKinds =>
      apiKinds.includes('chat_completions')
    )
      ? form.reasoning_format
      : 'reasoning-details',
    ...(form.send_prompt_cache_key &&
      getRoutesInheriting(form, 'send_prompt_cache_key').some(sendsPromptCacheKeyOver) && {
        send_prompt_cache_key: true,
      }),
    ...(form.disable_url_suffix &&
      getRoutesInheriting(form, 'disable_url_suffix').length > 0 && { disable_url_suffix: true }),
    ...(extraHeaders && Object.keys(extraHeaders).length > 0 && { extra_headers: extraHeaders }),
    ...(extraBody && Object.keys(extraBody).length > 0 && { extra_body: extraBody }),
    ...(removeFromBody.length > 0 && { remove_from_body: removeFromBody }),
    ...(effortMap && Object.keys(effortMap).length > 0 && { reasoning_effort_map: effortMap }),
    models,
  });
  if (result.success && localErrors.length === 0) return result;
  const schemaErrors = result.success
    ? []
    : result.error.issues.map(issue => describeIssue(issue, form));
  return { success: false, errors: [...new Set([...localErrors, ...schemaErrors])] };
}

function hasCredentialsInput(form: PrivateProviderCredentialsForm): boolean {
  switch (form.type) {
    case 'api_key':
    case 'x-api-key':
      return form.api_key.trim() !== '';
    case 'aws_bedrock':
      return [form.region, form.access_key_id, form.secret_access_key].some(v => v.trim() !== '');
    case 'service_account':
      return form.service_account_json.trim() !== '';
  }
}

/**
 * The credentials the form describes. Only with `keepSaved`, the user's explicit choice to keep
 * the stored credentials, does it yield null without reading the form; otherwise they are required.
 */
export function buildPrivateProviderCredentials(
  form: PrivateProviderCredentialsForm,
  { keepSaved }: { keepSaved: boolean }
): BuildResult<ByokPrivateProviderCredentials | null> {
  if (keepSaved) return { success: true, data: null };
  if (!hasCredentialsInput(form)) {
    return { success: false, errors: ['Enter the private provider credentials.'] };
  }
  let input: unknown;
  switch (form.type) {
    case 'api_key':
    case 'x-api-key':
      input = { type: form.type, api_key: form.api_key.trim() };
      break;
    case 'aws_bedrock':
      input = {
        type: form.type,
        region: form.region.trim(),
        access_key_id: form.access_key_id.trim(),
        secret_access_key: form.secret_access_key.trim(),
      };
      break;
    case 'service_account':
      try {
        input = JSON.parse(form.service_account_json);
      } catch {
        return { success: false, errors: ['The service account key is not valid JSON.'] };
      }
      break;
  }
  const result = ByokPrivateProviderCredentialsSchema.safeParse(input);
  if (result.success) return result;
  return {
    success: false,
    errors: formatZodIssues(result.error.issues).map(message => `Credentials: ${message}`),
  };
}

/** A row still as `toPrivateModelRow()` creates it: nothing the user would lose by dropping it. */
function isUntouchedRow(row: PrivateModelRow): boolean {
  return (
    [row.id, row.internal_id, row.name, row.context_length, row.max_completion_tokens].every(
      value => value.trim() === ''
    ) &&
    row.flags.length === 0 &&
    row.request_format === null &&
    row.api_kinds === null &&
    row.client_provider === null &&
    row.base_url.trim() === '' &&
    row.reasoning_format === null &&
    row.send_prompt_cache_key === null &&
    row.serve_catalog_models === null &&
    row.disable_url_suffix === null &&
    row.extra_headers === null &&
    row.extra_body === null &&
    row.remove_from_body === null &&
    row.reasoning_effort_map === null &&
    row.reasoning_options === null
  );
}

/** How many more models the private provider can take, as `mergeImportedModels` counts the rows. */
export function getImportCapacity(rows: PrivateModelRow[]): number {
  return Math.max(
    0,
    BYOK_PRIVATE_PROVIDER_MAX_MODELS - rows.filter(row => !isUntouchedRow(row)).length
  );
}

/** How many selected upstream ids are not in the form yet; only those take a model slot. */
export function countNewModels(
  selected: ReadonlySet<string>,
  listedInternalIds: ReadonlySet<string>
): number {
  let count = 0;
  for (const internalId of selected) if (!listedInternalIds.has(internalId)) count++;
  return count;
}

/**
 * Adds upstream ids to a selection, in order, without exceeding `capacity` new models selected.
 * Ids in `listedInternalIds` update an existing model and take no slot.
 */
export function addToImportSelection(
  selected: ReadonlySet<string>,
  internalIds: readonly string[],
  capacity: number,
  listedInternalIds: ReadonlySet<string> = new Set()
): Set<string> {
  const next = new Set(selected);
  let newCount = countNewModels(next, listedInternalIds);
  for (const internalId of internalIds) {
    if (next.has(internalId)) continue;
    if (!listedInternalIds.has(internalId)) {
      if (newCount >= capacity) continue;
      newCount++;
    }
    next.add(internalId);
  }
  return next;
}

/** The rows with content whose upstream id the source does not list. */
export function findUnlistedRows(
  rows: readonly PrivateModelRow[],
  sourceInternalIds: ReadonlySet<string>
): PrivateModelRow[] {
  return rows.filter(row => !isUntouchedRow(row) && !sourceInternalIds.has(row.internal_id.trim()));
}

/** Whether removing `unlisted` rows would leave the form without a model, given `newCount` additions. */
export function removalLeavesNoModel(
  rows: readonly PrivateModelRow[],
  unlisted: readonly PrivateModelRow[],
  newCount: number
): boolean {
  return (
    newCount === 0 &&
    unlisted.length > 0 &&
    unlisted.length === rows.filter(row => !isUntouchedRow(row)).length
  );
}

/** What an import does, for its confirm button: "Add 3 and update 12 models". */
export function describeImportAction({
  added,
  updated,
  removed,
}: {
  added: number;
  updated: number;
  removed: number;
}): string {
  const parts = [
    ['Add', added],
    ['update', updated],
    ['remove', removed],
  ].filter((part): part is [string, number] => (part[1] as number) > 0);
  if (parts.length === 0) return 'Import models';
  const last = parts[parts.length - 1][1];
  const text = parts.map(([verb, count]) => `${verb} ${count}`);
  const list = text.length > 1 ? `${text.slice(0, -1).join(', ')} and ${text.at(-1)}` : text[0];
  const first = list.charAt(0).toUpperCase() + list.slice(1);
  return `${first} model${last === 1 ? '' : 's'}`;
}

export type ImportMergeOptions = {
  /**
   * The upstream ids the source lists in full. Rows that are not among them are removed, unless
   * that would leave no model.
   */
  removeUnlistedFrom?: ReadonlySet<string>;
  /**
   * Selected existing rows also take the import's per-model route settings, as models.dev proposes
   * them. Otherwise their own stay.
   */
  updateRouteSettings?: boolean;
};

/**
 * The import's values for an existing row; the id, catalog mode and prompt cache key stay, and so
 * does every value the import guessed rather than read from its source.
 */
function updateImportedRow(
  row: PrivateModelRow,
  model: ImportedByokPrivateModel,
  updateRouteSettings: boolean
): PrivateModelRow {
  const guessed = new Set(model.guessed);
  let flags = row.flags;
  for (const flag of ['vision', 'reasoning'] as const) {
    if (guessed.has(flag)) continue;
    const enabled = model.flags?.includes(flag) ?? false;
    if (flags.includes(flag) !== enabled) flags = setPrivateModelFlag(flags, flag, enabled);
  }
  return {
    ...row,
    name: guessed.has('name') ? row.name : (model.name ?? row.name),
    context_length: guessed.has('context_length')
      ? row.context_length
      : String(model.context_length),
    max_completion_tokens: guessed.has('max_completion_tokens')
      ? row.max_completion_tokens
      : String(model.max_completion_tokens),
    flags,
    // Reasoning options are only imported where the source states them.
    ...(model.reasoning_options && { reasoning_options: model.reasoning_options }),
    ...(updateRouteSettings && {
      base_url: model.base_url ?? '',
      request_format: model.request_format ?? null,
      api_kinds: model.api_kinds ?? null,
      client_provider: model.client_provider ?? null,
      reasoning_format: model.reasoning_format ?? null,
      disable_url_suffix: null,
    }),
  };
}

/**
 * Merges imported models into the rows: a model whose upstream id is already listed updates that
 * row, the others are added after the existing rows with a renamed public id where it is taken.
 * Empty rows are dropped. With `removeUnlistedFrom`, rows the source no longer lists are removed.
 */
export function mergeImportedModels(
  rows: PrivateModelRow[],
  imported: ImportedByokPrivateModel[],
  options: ImportMergeOptions = {}
): PrivateModelRow[] {
  const importedByInternalId = new Map<string, ImportedByokPrivateModel>();
  for (const model of imported) {
    if (!importedByInternalId.has(model.internal_id)) {
      importedByInternalId.set(model.internal_id, model);
    }
  }
  const kept = rows
    .filter(row => !isUntouchedRow(row))
    .map(row => {
      const model = importedByInternalId.get(row.internal_id.trim());
      return model ? updateImportedRow(row, model, options.updateRouteSettings === true) : row;
    });
  const internalIds = new Set(kept.map(row => row.internal_id.trim()));
  const ids = new Set(kept.map(row => row.id.trim()));
  const added: PrivateModelRow[] = [];
  for (const model of imported) {
    if (internalIds.has(model.internal_id)) continue;
    const id = uniqueModelId(model.id, ids);
    ids.add(id);
    internalIds.add(model.internal_id);
    added.push(toPrivateModelRow({ ...model, id }));
  }
  const unlisted = options.removeUnlistedFrom
    ? findUnlistedRows(kept, options.removeUnlistedFrom)
    : [];
  if (unlisted.length === 0 || removalLeavesNoModel(kept, unlisted, added.length)) {
    return [...kept, ...added];
  }
  return [...kept.filter(row => !unlisted.includes(row)), ...added];
}

/** Whether a model is served in catalog mode: its own setting, else the key's. */
export function isPrivateModelInCatalogMode(
  model: { serve_catalog_models?: boolean | null },
  keyCatalogMode: boolean
): boolean {
  return model.serve_catalog_models ?? keyCatalogMode;
}

/** The ids of the models that are in catalog mode, whether through their own setting or the key's. */
export function getCatalogModeModelIds(
  models: ReadonlyArray<{ id: string; serve_catalog_models?: boolean | null }>,
  keyCatalogMode: boolean
): string[] {
  return models
    .filter(model => isPrivateModelInCatalogMode(model, keyCatalogMode))
    .map(model => model.id);
}

/** The private provider settings a models.dev proposal sets, once its placeholders are filled in. */
type ModelsDevProposalSettings = Omit<ProposedByokPrivateProviderDefinition, 'models'>;

export function sameApiKinds(
  a: readonly CustomLlmApiKind[],
  b: readonly CustomLlmApiKind[]
): boolean {
  return a.length === b.length && a.every(kind => b.includes(kind));
}

/**
 * Keeps the provider-level settings a row follows in place when the provider's settings change,
 * by setting them on the row as overrides. Rows that override a setting keep their own.
 */
function pinProviderSettings(
  row: PrivateModelRow,
  from: PrivateProviderForm,
  to: Pick<
    PrivateProviderForm,
    | 'base_url'
    | 'request_format'
    | 'api_kinds'
    | 'client_provider'
    | 'reasoning_format'
    | 'disable_url_suffix'
  >
): PrivateModelRow {
  if (isUntouchedRow(row)) return row;
  const oldBaseUrl = from.base_url.trim();
  return {
    ...row,
    base_url:
      row.base_url.trim() === '' && oldBaseUrl !== '' && oldBaseUrl !== to.base_url.trim()
        ? oldBaseUrl
        : row.base_url,
    request_format:
      row.request_format === null && from.request_format !== to.request_format
        ? from.request_format
        : row.request_format,
    api_kinds:
      row.api_kinds === null && !sameApiKinds(from.api_kinds, to.api_kinds)
        ? from.api_kinds
        : row.api_kinds,
    client_provider:
      row.client_provider === null && from.client_provider !== to.client_provider
        ? from.client_provider
        : row.client_provider,
    reasoning_format:
      row.reasoning_format === null && from.reasoning_format !== to.reasoning_format
        ? from.reasoning_format
        : row.reasoning_format,
    disable_url_suffix:
      row.disable_url_suffix === null && from.disable_url_suffix && !to.disable_url_suffix
        ? true
        : row.disable_url_suffix,
  };
}

/**
 * Fills the form from a models.dev proposal once. Keeps a name the user entered and a base URL when
 * the proposal has none; the proposed models are added like imported ones. A selected model the
 * form already has takes the proposal's values and route settings, relative to the new provider
 * settings. The other models already in the form keep the settings they had, as overrides where
 * the provider's settings change. A proposal sets no request options, so the extra headers, body
 * fields, and effort map stay.
 */
export function applyModelsDevProposal(
  form: PrivateProviderForm,
  definition: ModelsDevProposalSettings,
  selectedModels: ImportedByokPrivateModel[],
  options: Pick<ImportMergeOptions, 'removeUnlistedFrom'> = {}
): PrivateProviderForm {
  const baseUrl = definition.base_url.trim();
  const settings = {
    base_url: baseUrl === '' ? form.base_url : baseUrl,
    request_format: definition.request_format ?? 'standard',
    api_kinds: definition.api_kinds,
    client_provider: definition.client_provider,
    reasoning_format: definition.reasoning_format,
    disable_url_suffix: false,
  };
  const updatedInternalIds = new Set(selectedModels.map(model => model.internal_id));
  return {
    ...form,
    ...settings,
    name: form.name.trim() === '' ? definition.name : form.name,
    models: mergeImportedModels(
      form.models.map(row =>
        updatedInternalIds.has(row.internal_id.trim())
          ? row
          : pinProviderSettings(row, form, settings)
      ),
      selectedModels,
      { ...options, updateRouteSettings: true }
    ),
  };
}

/** Switches untouched credentials to the suggested type; credentials the user typed stay as they are. */
export function suggestCredentialsType(
  credentials: PrivateProviderCredentialsForm,
  type: ByokPrivateProviderCredentialsType
): PrivateProviderCredentialsForm {
  return hasCredentialsInput(credentials) ? credentials : { ...credentials, type };
}
