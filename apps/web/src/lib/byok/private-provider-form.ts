import {
  BYOK_PRIVATE_PROVIDER_EXTRA_HEADER_NAMES,
  BYOK_PRIVATE_PROVIDER_MAX_MODELS,
  CustomLlmApiKindSchema,
  ByokPrivateProviderConnectionSchema,
  ByokPrivateProviderCredentialsSchema,
  ByokPrivateProviderDefinitionSchema,
  ReasoningEffortSchema,
  type ByokPrivateBedrockEndpoint,
  type ByokPrivateModel,
  type ByokPrivateProviderConnection,
  type ByokPrivateProviderCredentials,
  type ByokPrivateProviderCredentialsType,
  type ByokPrivateProviderDefinition,
  type ByokPrivateProviderReasoningFormat,
  type ByokPrivateProviderType,
  type ByokPrivateVertexModelFamily,
  type CustomLlmApiKind,
  type DirectByokModelFlag,
  type ReasoningEffort,
  type ReasoningEffortMap,
  type ReasoningOption,
} from '@kilocode/db/schema-types';
import type * as z from 'zod';
import { formatZodIssues } from '@/lib/zod/format-zod-error';
import type {
  ImportedByokPrivateModel,
  ProposedByokPrivateProviderDefinition,
} from '@/lib/byok/types';
import { uniqueModelId } from '@/lib/byok/private-provider-model-id';
import {
  DEFAULT_PRIVATE_PROVIDER_REASONING_FORMAT,
  getModelBedrockEndpoint,
  getModelVertexFamily,
  sendsPromptCacheKeyOver,
} from '@/lib/byok/private-provider-kind';

export type { ByokPrivateProviderCredentialsType };

export const PRIVATE_PROVIDER_API_KINDS = CustomLlmApiKindSchema.options;

export const PRIVATE_PROVIDER_EXTRA_HEADER_NAMES = BYOK_PRIVATE_PROVIDER_EXTRA_HEADER_NAMES;

export const PRIVATE_PROVIDER_REASONING_EFFORTS = ReasoningEffortSchema.options;

export const PRIVATE_PROVIDER_REASONING_FORMAT_LABELS = {
  'reasoning-details': 'OpenRouter reasoning_details',
  'reasoning-content': 'reasoning_content',
  reasoning: 'reasoning',
  'gemini-thought': 'Gemini thought signatures',
  'mistral-thinking': 'Mistral thinking chunks',
} as const satisfies Record<ByokPrivateProviderReasoningFormat, string>;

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
  /** Amazon Bedrock only; null takes the one the upstream id suggests (`suggestBedrockEndpoint`). */
  endpoint: ByokPrivateBedrockEndpoint | null;
  /** Google Vertex AI only; null takes the one the upstream id suggests (`suggestVertexFamily`). */
  family: ByokPrivateVertexModelFamily | null;
  /** Null follows the key's catalog mode. */
  serve_catalog_models: boolean | null;
  /** The request option overrides below replace the private provider's entirely; null follows it. */
  extra_headers: HeaderRow[] | null;
  /** JSON text; an empty override sends no extra body fields. */
  extra_body: string | null;
  /** One path per line. */
  remove_from_body: string | null;
  reasoning_effort_map: EffortMapRow[] | null;
  /** Null guesses the options from the model ID. */
  reasoning_options: ReasoningOption[] | null;
};

/**
 * The form holds the connection settings of every type, so switching the type keeps what was
 * entered; `buildPrivateProviderDefinition` saves only the ones the chosen type has.
 */
export type PrivateProviderForm = {
  type: ByokPrivateProviderType;
  name: string;
  base_url: string;
  /** Amazon Bedrock. */
  region: string;
  /** Google Vertex AI. */
  project: string;
  location: string;
  api_kinds: CustomLlmApiKind[];
  client_api: CustomLlmApiKind;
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

export type PrivateProviderCredentialsForm = {
  type: ByokPrivateProviderCredentialsType;
  api_key: string;
  access_key_id: string;
  secret_access_key: string;
  service_account_json: string;
};

export const EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM: PrivateProviderCredentialsForm = {
  type: 'api_key',
  api_key: '',
  access_key_id: '',
  secret_access_key: '',
  service_account_json: '',
};

/** Empty credentials of the type a saved definition stores, so replacing them starts with it. */
export function toPrivateProviderCredentialsForm(
  definition: Pick<ByokPrivateProviderDefinition, 'credentials_type'> | null
): PrivateProviderCredentialsForm {
  return {
    ...EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM,
    type: definition?.credentials_type ?? EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM.type,
  };
}

/**
 * The credentials type a definition is saved with: the type of the entered credentials, or, when
 * the saved credentials are kept, the type the saved definition stores.
 */
export function getPrivateProviderCredentialsType({
  credentials,
  keepSaved,
  stored,
}: {
  credentials: Pick<PrivateProviderCredentialsForm, 'type'>;
  keepSaved: boolean;
  stored: Pick<ByokPrivateProviderDefinition, 'credentials_type'> | null;
}): ByokPrivateProviderCredentialsType {
  return keepSaved && stored ? stored.credentials_type : credentials.type;
}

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

export function toPrivateModelRow(
  model?: ByokPrivateModel | ImportedByokPrivateModel
): PrivateModelRow {
  nextRowKey += 1;
  return {
    rowKey: `model-${nextRowKey}`,
    id: model?.id ?? '',
    internal_id: model?.internal_id ?? '',
    name: model?.name ?? '',
    context_length: model ? String(model.context_length) : '',
    max_completion_tokens: model ? String(model.max_completion_tokens) : '',
    flags: [...(model?.flags ?? [])],
    endpoint: (model && 'endpoint' in model && model.endpoint) || null,
    family: (model && 'family' in model && model.family) || null,
    serve_catalog_models: model?.serve_catalog_models ?? null,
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
  const empty: PrivateProviderForm = {
    type: 'openai-compatible',
    name: '',
    base_url: '',
    region: '',
    project: '',
    location: 'global',
    api_kinds: ['chat_completions'],
    client_api: 'chat_completions',
    // Most OpenAI-compatible upstreams speak `reasoning_content` and reject OpenRouter's
    // `reasoning` object, which `reasoning-details` sends as is.
    reasoning_format: DEFAULT_PRIVATE_PROVIDER_REASONING_FORMAT,
    send_prompt_cache_key: false,
    disable_url_suffix: false,
    extra_headers: [],
    extra_body: '',
    remove_from_body: '',
    reasoning_effort_map: [],
    models: [toPrivateModelRow()],
  };
  if (!definition) return empty;
  return {
    ...empty,
    type: definition.type,
    ...('base_url' in definition && { base_url: definition.base_url }),
    ...('region' in definition && { region: definition.region }),
    ...('project' in definition && { project: definition.project, location: definition.location }),
    ...('api_kinds' in definition && {
      api_kinds: [...definition.api_kinds],
      client_api: definition.client_api,
      reasoning_format: definition.reasoning_format,
      send_prompt_cache_key: definition.send_prompt_cache_key,
    }),
    ...('disable_url_suffix' in definition && {
      disable_url_suffix: definition.disable_url_suffix,
    }),
    name: definition.name,
    extra_headers: toHeaderRows(definition.extra_headers ?? {}),
    extra_body: definition.extra_body ? toExtraBodyText(definition.extra_body) : '',
    remove_from_body: (definition.remove_from_body ?? []).join('\n'),
    reasoning_effort_map: toEffortMapRows(definition.reasoning_effort_map ?? {}),
    models: definition.models.map(model => toPrivateModelRow(model)),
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

/** A model as saved; only Amazon Bedrock and Google Vertex AI models have an endpoint or family. */
function toPrivateModel(
  row: PrivateModelRow,
  type: ByokPrivateProviderType,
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
  return {
    id: row.id.trim(),
    internal_id: row.internal_id.trim(),
    ...(row.name.trim() && { name: row.name.trim() }),
    context_length: toNumber(row.context_length),
    max_completion_tokens: toNumber(row.max_completion_tokens),
    ...(row.flags.length > 0 && { flags: row.flags }),
    ...(type === 'bedrock' && { endpoint: getModelBedrockEndpoint(row) }),
    ...(type === 'vertex' && { family: getModelVertexFamily(row) }),
    ...(row.serve_catalog_models !== null && { serve_catalog_models: row.serve_catalog_models }),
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
  type: 'Provider type',
  credentials_type: 'Credentials type',
  name: 'Name',
  base_url: 'Base URL',
  region: 'AWS region',
  project: 'Google Cloud project',
  location: 'Vertex AI location',
  api_kinds: 'Supported APIs',
  client_api: 'Preferred client API',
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
  endpoint: 'Bedrock endpoint',
  family: 'Model family',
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

/**
 * The connection settings of the form's type, and none of the others. Settings that do not apply
 * to the chosen APIs are saved as their defaults, so nothing hidden changes requests.
 */
function toConnection(
  form: PrivateProviderForm,
  credentialsType: ByokPrivateProviderCredentialsType
): Record<string, unknown> {
  const common = { type: form.type, credentials_type: credentialsType };
  const apiKinds = form.api_kinds;
  const standard = {
    base_url: form.base_url.trim(),
    api_kinds: apiKinds,
    // The client API only shows when there is a choice.
    client_api: apiKinds.length === 1 ? apiKinds[0] : form.client_api,
    reasoning_format: apiKinds.includes('chat_completions')
      ? form.reasoning_format
      : 'reasoning-details',
    send_prompt_cache_key: sendsPromptCacheKeyOver(apiKinds) && form.send_prompt_cache_key,
  };
  switch (form.type) {
    case 'openai-compatible':
    case 'azure':
      return { ...common, ...standard };
    case 'custom':
      return { ...common, ...standard, disable_url_suffix: form.disable_url_suffix };
    case 'anthropic-compatible':
    case 'mistral':
      return { ...common, base_url: form.base_url.trim() };
    case 'bedrock':
      return { ...common, region: form.region.trim() };
    case 'vertex':
      return { ...common, project: form.project.trim(), location: form.location.trim() };
  }
}

function describeIssues(issues: readonly z.core.$ZodIssue[], form: PrivateProviderForm): string[] {
  return issues.map(issue => describeIssue(issue, form));
}

/**
 * The connection the form describes, for listing the upstream's models before the definition is
 * complete.
 */
export function buildPrivateProviderConnection(
  form: PrivateProviderForm,
  credentialsType: ByokPrivateProviderCredentialsType
): BuildResult<ByokPrivateProviderConnection> {
  const result = ByokPrivateProviderConnectionSchema.safeParse(toConnection(form, credentialsType));
  if (result.success) return result;
  return { success: false, errors: [...new Set(describeIssues(result.error.issues, form))] };
}

/**
 * The definition the form describes, saved with `credentialsType`; see
 * `getPrivateProviderCredentialsType`.
 */
export function buildPrivateProviderDefinition(
  form: PrivateProviderForm,
  credentialsType: ByokPrivateProviderCredentialsType
): BuildResult<ByokPrivateProviderDefinition> {
  const localErrors: string[] = [];
  const failProvider: Fail = (field, message) =>
    localErrors.push(`${FIELD_LABELS[field]}: ${message}`);
  const extraHeaders = buildHeaders(form.extra_headers, failProvider);
  const extraBody = buildExtraBody(form.extra_body, failProvider);
  const effortMap = buildEffortMap(form.reasoning_effort_map, failProvider);
  const removeFromBody = parseRemoveFromBody(form.remove_from_body);
  const models = form.models.map((row, index) =>
    toPrivateModel(row, form.type, (field, message) =>
      localErrors.push(`${describeModel(form, index)}, ${FIELD_LABELS[field]}: ${message}`)
    )
  );
  const result = ByokPrivateProviderDefinitionSchema.safeParse({
    ...toConnection(form, credentialsType),
    name: form.name,
    ...(extraHeaders && Object.keys(extraHeaders).length > 0 && { extra_headers: extraHeaders }),
    ...(extraBody && Object.keys(extraBody).length > 0 && { extra_body: extraBody }),
    ...(removeFromBody.length > 0 && { remove_from_body: removeFromBody }),
    ...(effortMap && Object.keys(effortMap).length > 0 && { reasoning_effort_map: effortMap }),
    models,
  });
  if (result.success && localErrors.length === 0) return result;
  const schemaErrors = result.success ? [] : describeIssues(result.error.issues, form);
  return { success: false, errors: [...new Set([...localErrors, ...schemaErrors])] };
}

function hasCredentialsInput(form: PrivateProviderCredentialsForm): boolean {
  switch (form.type) {
    case 'api_key':
    case 'x-api-key':
      return form.api_key.trim() !== '';
    case 'aws_bedrock':
      return [form.access_key_id, form.secret_access_key].some(v => v.trim() !== '');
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
    row.endpoint === null &&
    row.family === null &&
    row.serve_catalog_models === null &&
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
   * Selected existing rows also take the import's Bedrock endpoint or Vertex AI family, as
   * models.dev proposes them. Otherwise their own stay.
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
      endpoint: model.endpoint ?? row.endpoint,
      family: model.family ?? row.family,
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

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** The private provider settings a models.dev proposal sets, once its placeholders are filled in. */
type ModelsDevProposalSettings = DistributiveOmit<ProposedByokPrivateProviderDefinition, 'models'>;

/**
 * Fills the form from a models.dev proposal once: its type and the connection settings it states.
 * A name the user entered stays, and so does a location value the proposal leaves empty, such as
 * the Bedrock region. The proposed models are added like imported ones; a selected model the form
 * already has takes the proposal's values, including its endpoint or family. A proposal sets no
 * request options, so the extra headers, body fields, and effort map stay.
 */
export function applyModelsDevProposal(
  form: PrivateProviderForm,
  definition: ModelsDevProposalSettings,
  selectedModels: ImportedByokPrivateModel[],
  options: Pick<ImportMergeOptions, 'removeUnlistedFrom'> = {}
): PrivateProviderForm {
  const filled = (value: string, current: string) => (value.trim() === '' ? current : value.trim());
  const next: PrivateProviderForm = {
    ...form,
    type: definition.type,
    name: form.name.trim() === '' ? definition.name : form.name,
    models: mergeImportedModels(form.models, selectedModels, {
      ...options,
      updateRouteSettings: true,
    }),
  };
  if ('base_url' in definition) next.base_url = filled(definition.base_url, form.base_url);
  if ('region' in definition) next.region = filled(definition.region, form.region);
  if ('project' in definition) {
    next.project = filled(definition.project, form.project);
    next.location = filled(definition.location, form.location);
  }
  if ('api_kinds' in definition) {
    next.api_kinds = [...definition.api_kinds];
    next.client_api = definition.client_api;
    next.reasoning_format = definition.reasoning_format;
  }
  return next;
}

/** Switches untouched credentials to the suggested type; credentials the user typed stay as they are. */
export function suggestCredentialsType(
  credentials: PrivateProviderCredentialsForm,
  type: ByokPrivateProviderCredentialsType
): PrivateProviderCredentialsForm {
  return hasCredentialsInput(credentials) ? credentials : { ...credentials, type };
}
